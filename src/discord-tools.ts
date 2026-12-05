import {
  ChannelType, MessageFlags, PermissionFlagsBits, ReactionType,
  type Channel, type Message, type MessageCreateOptions,
} from "discord.js";
import { z } from "zod";
import { Access } from "./access.ts";
import { Commands, reserved } from "./commands.ts";
import { id } from "./config.ts";
import { allowedMentions, attachmentInfo, channelInfo, messageInfo, splitMessage } from "./discord-data.ts";
import { actor, attachment, commandDefinition, emojiShape, location, messageData, messageSummary } from "./event-schema.ts";
import { Interactions } from "./interactions.ts";
import { Store } from "./store.ts";
import { Tools } from "./tools.ts";
import { Denied, hash, ToolError } from "./util.ts";

const input = z.strictObject;
const channel = { channelId: id };
const message = { ...channel, messageId: id };
const key = {
  idempotencyKey: z.string().min(1).max(180)
    .describe("Stable key for this action, derived from eventId or task occurrence. Reuse for retries only."),
};
const paging = { limit: z.number().int().min(1).max(50).default(20), cursor: z.string().max(512).optional() };
const bound = { cursor: z.string().nullable() };
const text = z.string().min(1).max(24_000).refine((s) => !!s.trim(), "Text must not be blank");
const label = z.string().trim().min(1).max(100);
const short = z.string().trim().min(1).max(2000);
const objectChannel = location.extend({
  type: z.string(), name: z.string().nullable(), topic: z.string().nullable(), url: z.url(), archived: z.boolean().nullable(),
});
const ok = input({ ok: z.literal(true) });
const guildScope = id.nullable().describe("Guild ID for guild commands; null for global commands.");
const managedCommandDefinition = z.strictObject({
  name: commandDefinition.shape.name,
  description: commandDefinition.shape.description,
  purpose: commandDefinition.shape.purpose,
  guildId: id.nullable().default(null).describe("Guild ID for guild-only commands; omit or use null for global commands."),
  options: commandDefinition.shape.options,
}).refine((d) => new Set(d.options.map((o) => o.name)).size === d.options.length, "Duplicate option names");
const receipt = input({ name: z.string(), guildId: guildScope, synced: z.boolean() });
const outgoing = input({ messages: z.array(messageSummary) });
const write = { write: true, idempotent: true };
const fileCap = 1024 * 1024;
const emojiInput = z.string().min(1).max(100).describe("Unicode emoji, or custom emoji in name:id form.");

function emojiId(value: string) {
  return /^(?:<a?:)?[a-zA-Z0-9_]+:([1-9][0-9]{16,19})>?$/.exec(value)?.[1] ?? (id.safeParse(value).success ? value : undefined);
}
function emojiName(value: string) {
  return /^<a?:([^>]+)>$/.exec(value)?.[1] ?? value;
}

export function registerDiscordTools(tools: Tools, access: Access, store: Store, commands: Commands, interactions: Interactions) {
  const client = access.client;
  const get = (channelId: string) => access.channel(channelId, access.cfg.owner, true);
  const requireOwnerPermission = (c: Channel, permission: bigint) => {
    if (c.isDMBased()) return;
    const member = client.guilds.cache.get(c.guildId)?.members.cache.get(access.cfg.owner);
    if (!member || member.isCommunicationDisabled() || !c.permissionsFor(member)?.has(permission)) throw new Denied();
  };
  async function sendable(channelId: string) {
    const c = await get(channelId);
    if (!c.isSendable()) throw new ToolError("Choose a text channel, DM, or public thread that accepts messages.");
    requireOwnerPermission(c, c.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages);
    return c;
  }
  function visible(m: Message) {
    return !m.flags.has(MessageFlags.Ephemeral) && access.messageAuthor(m.author.id, m.author.bot, !!m.webhookId);
  }
  async function fetchMessage(channelId: string, messageId: string) {
    const c = await get(channelId);
    if (!c.isTextBased()) throw new Denied();
    const m = await c.messages.fetch({ message: messageId, force: true });
    if (!visible(m)) throw new Denied();
    return m;
  }
  function cursor(label: string, value?: string) {
    if (!value) return undefined;
    try { return store.open(`cursor:${label}`, value); }
    catch { throw new ToolError("This cursor is invalid for the requested page."); }
  }
  function next(label: string, value?: string) { return value ? store.seal(`cursor:${label}`, value) : null; }
  const nonce = (owner: string, tool: string, keyValue: string, index: number) =>
    hash(JSON.stringify([owner, tool, keyValue, index])).slice(0, 24);
  const summary = (m: Message) => ({ id: m.id, url: m.url });
  async function send(a: { channelId: string; text: string; idempotencyKey: string; messageId?: string }, owner: string) {
    const c = await sendable(a.channelId);
    if (a.messageId) await fetchMessage(a.channelId, a.messageId);
    const tool = a.messageId ? "reply" : "send";
    return store.once(owner, tool, a.idempotencyKey, a, async () => {
      const messages = [];
      for (const [index, content] of splitMessage(a.text).entries()) {
        const options: MessageCreateOptions = {
          content, allowedMentions: allowedMentions(), nonce: nonce(owner, tool, a.idempotencyKey, index), enforceNonce: true,
          ...(index === 0 && a.messageId ? { reply: { messageReference: a.messageId, failIfNotExists: true } } : {}),
        };
        messages.push(summary(await c.send(options)));
      }
      return { messages };
    });
  }
  const manageChannel = (c: Channel) => {
    if (c.isDMBased() || !access.guild(c.guildId).manageChannels) throw new Denied();
    requireOwnerPermission(c, PermissionFlagsBits.ManageChannels);
  };
  const commandScope = async (guildId: string | null) => {
    access.commandManage(guildId);
    if (!client.isReady()) throw new ToolError("Discord is not ready.");
    if (guildId !== null) {
      const [owner] = await access.guildOwner(guildId);
      if (owner.isCommunicationDisabled() || !owner.permissions.has(PermissionFlagsBits.ManageGuild)) throw new Denied();
    }
  };

  tools.add("discord_profile", "Dotcordia profile", "Identify the authenticated Dotcordia owner connection.",
    input({}), input({ id: z.string().min(1), name: z.string() }), async (_, owner) => ({ id: owner, name: "Dotcordia owner" }), { profile: true });
  tools.add("discord_send_message", "Send Discord message", "Post in an authorized channel/thread. Text is split as needed; no mentions ping.",
    input({ ...channel, text, ...key }), outgoing, send, write);
  tools.add("discord_reply", "Reply on Discord", "Reply to an existing Discord message in its own channel/thread. Does not ping the author.",
    input({ ...message, text, ...key }), outgoing, send, write);
  tools.add("discord_edit_message", "Edit Discord message", "Edit one existing message authored by this bot; use the ID of the part you want to replace.",
    input({ ...message, text: short, ...key }), messageSummary, async (a, owner) => {
      const m = await fetchMessage(a.channelId, a.messageId);
      if (m.author.id !== client.user?.id) throw new Denied();
      requireOwnerPermission(m.channel, m.channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages);
      return store.once(owner, "edit", a.idempotencyKey, a, async () =>
        summary(await m.edit({ content: a.text, allowedMentions: allowedMentions() })));
    }, { ...write, destructive: true });
  tools.add("discord_get_message", "Read Discord message", "Read one permitted message and its attachment metadata.",
    input(message), messageData, async (a) => messageInfo(await fetchMessage(a.channelId, a.messageId)));
  tools.add("discord_get_messages", "Read Discord history", "Read recent permitted messages newest first. Some pages may be empty; use cursor to continue.",
    input({ ...channel, ...paging }), input({ messages: z.array(messageData), ...bound }), async (a) => {
      const c = await get(a.channelId);
      if (!c.isTextBased()) throw new Denied();
      const label = `messages:${a.channelId}`;
      const page = await c.messages.fetch({ limit: a.limit, before: cursor(label, a.cursor), cache: false });
      const sorted = [...page.values()].sort((x, y) => BigInt(x.id) > BigInt(y.id) ? -1 : 1);
      return { messages: sorted.filter(visible).map(messageInfo), cursor: next(label, page.size === a.limit ? sorted.at(-1)?.id : undefined) };
    });
  tools.add("discord_typing", "Show Discord typing", "Show a short, transient typing indicator while preparing a message.",
    input(channel), ok, async (a) => { await (await sendable(a.channelId)).sendTyping(); return { ok: true as const }; }, { write: true });

  const reaction = { ...message, emoji: emojiInput };
  tools.add("discord_get_reactions", "List Discord reactions", "Get emoji and aggregate counts on an allowed message.",
    input(message), input({ reactions: z.array(emojiShape.extend({ count: z.number().int() })) }), async (a) => {
      const m = await fetchMessage(a.channelId, a.messageId);
      return { reactions: m.reactions.cache.map((r) => ({ id: r.emoji.id, name: r.emoji.name,
        animated: r.emoji.animated ?? false, count: r.count })) };
    });
  tools.add("discord_get_reaction_users", "List Discord reaction users", "List permitted human users (and this bot) behind a reaction. Supports normal or super reactions.",
    input({ ...reaction, ...paging, burst: z.boolean().default(false) }), input({ users: z.array(actor), ...bound }), async (a) => {
      const m = await fetchMessage(a.channelId, a.messageId);
      const r = m.reactions.cache.get(emojiId(a.emoji) ?? a.emoji);
      if (!r) return { users: [], cursor: null };
      const label = `react:${m.channelId}:${m.id}:${r.emoji.id ?? r.emoji.name}:${a.burst}`;
      const page = await r.users.fetch({ limit: a.limit, after: cursor(label, a.cursor), type: a.burst ? ReactionType.Burst : ReactionType.Normal });
      const sorted = [...page.values()].sort((x, y) => BigInt(x.id) < BigInt(y.id) ? -1 : 1);
      return { users: sorted.filter((u) => access.messageAuthor(u.id, u.bot, false))
        .map((u) => ({ id: u.id, username: u.username })), cursor: next(label, page.size === a.limit ? sorted.at(-1)?.id : undefined) };
    });
  tools.add("discord_add_reaction", "React on Discord", "Add the bot's normal Unicode or custom emoji reaction.",
    input({ ...reaction, ...key }), ok, async (a, owner) => {
      const m = await fetchMessage(a.channelId, a.messageId);
      requireOwnerPermission(m.channel, PermissionFlagsBits.AddReactions);
      return store.once(owner, "react", a.idempotencyKey, a, async () => {
        await m.react(emojiName(a.emoji)); return { ok: true as const };
      });
    }, write);
  tools.add("discord_remove_reaction", "Remove own Discord reaction", "Remove only the bot's own reaction, never another user's.",
    input({ ...reaction, ...key }), ok, async (a, owner) => {
      const m = await fetchMessage(a.channelId, a.messageId);
      return store.once(owner, "unreact", a.idempotencyKey, a, async () => {
        const r = m.reactions.cache.get(emojiId(a.emoji) ?? a.emoji);
        if (r?.me && client.user) await r.users.remove(client.user.id);
        return { ok: true as const };
      });
    }, write);

  tools.add("discord_list_guilds", "List Discord servers", "List configured servers where the bot and owner are members.",
    input({}), input({ guilds: z.array(input({ id, name: z.string() })) }), async () => {
      const guilds = [];
      for (const guild of client.guilds.cache.values()) {
        if (!Object.hasOwn(access.cfg.guilds, guild.id) || !guild.available) continue;
        if (!await guild.members.fetch({ user: access.cfg.owner, force: true }).catch(() => null)) continue;
        guilds.push({ id: guild.id, name: guild.name });
      }
      return { guilds };
    });
  tools.add("discord_list_channels", "List Discord channels", "List authorized text, announcement, forum and category channels in a configured server.",
    input({ guildId: id, ...paging }), input({ channels: z.array(objectChannel), ...bound }), async (a) => {
      access.guild(a.guildId);
      const guild = client.guilds.cache.get(a.guildId);
      if (!guild?.available) throw new Denied();
      const [channels, members] = await Promise.all([guild.channels.fetch(), access.guildOwner(a.guildId)]);
      const label = `channels:${a.guildId}`;
      const after = BigInt(cursor(label, a.cursor) ?? 0);
      const visibleChannels = [...channels.values()].filter((c) => c && access.scope(c) && BigInt(c.id) > after &&
        members.every((member) => c.permissionsFor(member)?.has(c.type === ChannelType.GuildCategory ? PermissionFlagsBits.ViewChannel :
          [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])));
      const page = visibleChannels.sort((x, y) => BigInt(x!.id) < BigInt(y!.id) ? -1 : 1).slice(0, a.limit);
      return { channels: page.map((c) => channelInfo(c!)), cursor: next(label, visibleChannels.length > a.limit ? page.at(-1)?.id : undefined) };
    });
  tools.add("discord_get_channel", "Read Discord channel", "Get type, parent, topic, URL and current event delivery mode of an authorized channel.",
    input(channel), objectChannel.extend({ eventMode: z.enum(["all", "mentions", "off"]) }), async (a) => {
      const c = await get(a.channelId);
      return { ...channelInfo(c), eventMode: access.mode(c) };
    });
  tools.add("discord_create_channel", "Create Discord text channel", "Create an allowed text channel under an approved category. It starts in mentions mode and inherits the category's audience.",
    input({ guildId: id, categoryId: id, name: label, topic: z.string().max(1024).optional(), ...key }), objectChannel, async (a, owner) => {
      const category = await get(a.categoryId);
      if (category.type !== ChannelType.GuildCategory || category.guildId !== a.guildId) throw new Denied();
      manageChannel(category);
      return store.once(owner, "create_channel", a.idempotencyKey, a, async () => {
        const c = await category.guild.channels.create({ type: ChannelType.GuildText, name: a.name, topic: a.topic, parent: category.id,
          permissionOverwrites: category.permissionOverwrites.cache.map((overwrite) => ({
            id: overwrite.id, type: overwrite.type, allow: overwrite.allow, deny: overwrite.deny,
          })),
        });
        store.db.run("INSERT INTO created_channels VALUES (?,?,?)", [c.id, c.guildId, category.id]);
        return channelInfo(c);
      });
    }, write);
  tools.add("discord_update_channel", "Update Discord channel", "Rename an allowed text channel or change its topic. Does not change permission overwrites, category or access policy.",
    input({ ...channel, name: label.optional(), topic: z.string().max(1024).nullable().optional(), ...key }), objectChannel, async (a, owner) => {
      const c = await get(a.channelId);
      if (c.type !== ChannelType.GuildText && c.type !== ChannelType.GuildAnnouncement) throw new Denied();
      manageChannel(c);
      if (a.name === undefined && a.topic === undefined) throw new ToolError("Provide a name or topic.");
      return store.once(owner, "update_channel", a.idempotencyKey, a, async () => channelInfo(await c.edit({
        ...(a.name !== undefined ? { name: a.name } : {}), ...(a.topic !== undefined ? { topic: a.topic } : {}),
      })));
    }, { ...write, destructive: true });
  tools.add("discord_create_thread", "Create Discord thread", "Create a public thread anchored to a permitted message, or a forum post with an initial message.",
    input({ ...channel, name: label, messageId: id.optional(), initialText: short.optional(), ...key }), objectChannel, async (a, owner) => {
      const c = await get(a.channelId);
      if (c.type !== ChannelType.GuildText && c.type !== ChannelType.GuildAnnouncement && c.type !== ChannelType.GuildForum) throw new Denied();
      if (!access.cfg.inheritThreads || !access.guild(c.guildId).manageChannels) throw new Denied();
      requireOwnerPermission(c, c.type === ChannelType.GuildForum ? PermissionFlagsBits.SendMessages : PermissionFlagsBits.CreatePublicThreads);
      if (c.type === ChannelType.GuildForum ? !a.initialText || !!a.messageId : !a.messageId || !!a.initialText) {
        throw new ToolError("For forum posts provide initialText only; for other channels provide messageId only.");
      }
      if (a.messageId) await fetchMessage(c.id, a.messageId);
      return store.once(owner, "create_thread", a.idempotencyKey, a, async () => channelInfo(c.type === ChannelType.GuildForum
        ? await c.threads.create({ name: a.name, message: { content: a.initialText!, allowedMentions: allowedMentions() } })
        : await c.threads.create({ name: a.name, startMessage: a.messageId! })));
    }, write);
  tools.add("discord_list_threads", "List Discord threads", "List authorized public threads on a parent text/forum channel. Request archived to paginate older ones.",
    input({ ...channel, ...paging, archived: z.boolean().default(false) }), input({ threads: z.array(objectChannel), ...bound }), async (a) => {
      const c = await get(a.channelId);
      if (c.type !== ChannelType.GuildText && c.type !== ChannelType.GuildAnnouncement && c.type !== ChannelType.GuildForum) throw new Denied();
      const label = `threads:${a.channelId}:${a.archived}`;
      const before = cursor(label, a.cursor);
      if (a.archived) {
        const page = await c.threads.fetchArchived({ limit: a.limit, type: "public", before: before ? new Date(before) : undefined });
        const values = [...page.threads.values()];
        const last = values.at(-1)?.archivedAt?.toISOString();
        return { threads: values.filter((t) => access.scope(t)).map(channelInfo), cursor: next(label, page.hasMore ? last : undefined) };
      }
      const after = BigInt(before ?? 0);
      const page = await c.threads.fetchActive();
      const visible = [...page.threads.values()].filter((t) => access.scope(t) && BigInt(t.id) > after)
        .sort((x, y) => BigInt(x.id) < BigInt(y.id) ? -1 : 1);
      return { threads: visible.slice(0, a.limit).map(channelInfo), cursor: next(label, visible.length > a.limit ? visible[a.limit - 1]?.id : undefined) };
    });

  tools.add("discord_list_commands", "List Discord commands", "List managed slash command definitions and the last synchronization state for a scope.",
    input({ guildId: guildScope }), input({ commands: z.array(commandDefinition), reserved: z.array(z.string()), synced: z.boolean() }),
    async (a) => {
      if (a.guildId !== null) await access.guildOwner(a.guildId);
      return { commands: commands.list(a.guildId), reserved, synced: commands.status(a.guildId) };
    });
  tools.add("discord_create_command", "Register Discord slash command", "Register a global command by default; set a guildId only when the user requests guild-only availability. Invocations become events, not executable bridge code. Responses are private.",
    input({ definition: managedCommandDefinition, ...key }), receipt, async (a, owner) => {
      const d = a.definition; await commandScope(d.guildId);
      return store.once(owner, "create_command", a.idempotencyKey, a, () => commands.mutate(d.guildId, "create", d.name, d));
    }, write);
  tools.add("discord_update_command", "Update Discord slash command", "Replace a dynamic command definition, optionally rename it. Scope does not change; omit guildId for a global command.",
    input({ currentName: label, definition: managedCommandDefinition, ...key }), receipt, async (a, owner) => {
      const d = a.definition; await commandScope(d.guildId);
      return store.once(owner, "update_command", a.idempotencyKey, a, () => commands.mutate(d.guildId, "update", a.currentName, d));
    }, { ...write, destructive: true });
  tools.add("discord_delete_command", "Delete Discord slash command", "Remove the dynamic command from its Discord scope.",
    input({ guildId: guildScope, name: label, ...key }), receipt, async (a, owner) => {
      await commandScope(a.guildId);
      return store.once(owner, "delete_command", a.idempotencyKey, a, () => commands.mutate(a.guildId, "delete", a.name));
    }, { ...write, destructive: true });
  tools.add("discord_sync_commands", "Sync Discord commands", "Reconcile the dedicated bot's registered commands with the bridge's desired definitions in this scope.",
    input({ guildId: guildScope, ...key }), input({ synced: z.boolean() }), async (a, owner) => {
      await commandScope(a.guildId);
      return store.once(owner, "sync_commands", a.idempotencyKey, a, async () => {
        await commands.sync(a.guildId, true); return { synced: true };
      });
    }, { ...write, destructive: true });
  tools.add("discord_respond_to_interaction", "Respond privately to Discord command", "Respond to a slash invocation by interactionId once within 15 minutes. No public fallback. Same text retries deduplicate.",
    input({ interactionId: id, text: text.max(7500) }), input({ interactionId: id, messageIds: z.array(id), visibility: z.literal("private") }),
    (a, owner) => interactions.respond(owner, a.interactionId, a.text), write);

  tools.add("discord_send_file", "Upload file to Discord", "Upload inline base64 bytes (≤1 MiB) to a permitted channel or thread. Does not fetch URLs.",
    input({ ...channel, ...key, filename: z.string().min(1).max(100).refine((s) => /^[\p{L}\p{N} ._-]+$/u.test(s)),
      base64: z.string().max(Math.ceil(fileCap / 3) * 4), caption: short.optional() }), messageSummary, async (a, owner) => {
      const c = await sendable(a.channelId);
      const data = Buffer.from(a.base64, "base64");
      if (!data.length || data.length > fileCap || data.toString("base64") !== a.base64) throw new ToolError("Provide canonical base64 of 1 MiB or less.");
      return store.once(owner, "send_file", a.idempotencyKey, { ...a, base64: hash(a.base64) }, async () => summary(await c.send({
        content: a.caption, files: [{ attachment: data, name: a.filename }],
        allowedMentions: allowedMentions(), nonce: nonce(owner, "file", a.idempotencyKey, 0), enforceNonce: true,
      })));
    }, write);
  tools.add("discord_get_attachment", "Read Discord attachment", "Retrieve attachment metadata and optionally inline image (PNG/JPEG/GIF/WebP) or base64 bytes (≤1 MiB) from an authorized message.",
    input({ ...message, attachmentId: id, format: z.enum(["metadata", "image", "base64"]).default("metadata") }),
    input({ attachment, base64: z.string().optional(), image: input({ data: z.string(), mimeType: z.string() }).optional() }),
    async (a) => {
      const m = await fetchMessage(a.channelId, a.messageId);
      const file = m.attachments.get(a.attachmentId);
      if (!file) throw new ToolError("Attachment does not exist on this message.");
      const info = attachmentInfo(file);
      if (a.format === "metadata") return { attachment: info };
      const data = await download(info.url, m.channelId, file.id, file.size);
      if (a.format === "base64") return { attachment: info, base64: data.toString("base64") };
      const mimeType = imageType(data);
      if (!mimeType) throw new ToolError("This is not a supported image format.");
      return { attachment: info, image: { data: data.toString("base64"), mimeType } };
    }, { content: (result) => [
      { type: "text", text: JSON.stringify({ attachment: result.attachment, ...(result.base64 ? { base64: result.base64 } : {}) }) },
      ...(result.image ? [{ type: "image" as const, ...result.image }] : []),
    ] });
}

async function download(url: string, channelId: string, attachmentId: string, size: number) {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.port || u.username || u.password ||
      !["cdn.discordapp.com", "media.discordapp.net"].includes(u.hostname) ||
      !u.pathname.startsWith(`/attachments/${channelId}/${attachmentId}/`) || size > fileCap) {
    throw new ToolError("Attachment exceeds the limit or is not served by the approved Discord CDN.");
  }
  const r = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(8000), proxy: "" });
  if (!r.ok || !r.body) throw new ToolError("Discord attachment link is unavailable.");
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.length;
    if (total > fileCap) { await reader.cancel(); throw new ToolError("Attachment exceeds 1 MiB."); }
    chunks.push(part.value);
  }
  if (total !== size) throw new ToolError("Attachment size did not match Discord metadata.");
  return Buffer.concat(chunks);
}
function imageType(data: Buffer) {
  if (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (data.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}
