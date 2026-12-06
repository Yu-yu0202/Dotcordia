import {
  ApplicationIntegrationType, InteractionContextType, MessageFlags, PermissionFlagsBits, Routes,
  type ChatInputCommandInteraction, type Client,
} from "discord.js";
import { Access, locate } from "./access.ts";
import { Commands, ask } from "./commands.ts";
import { id, mode } from "./config.ts";
import { allowedMentions, splitMessage } from "./discord-data.ts";
import type { Location, Route } from "./event-schema.ts";
import { Events } from "./events.ts";
import { Store } from "./store.ts";
import { Denied, ToolError } from "./util.ts";

type Pending = { route: string; application: string; token: string; expires: number };
const lifetime = 15 * 60_000;
type InteractionChannel = { id: string; type: number; parent_id?: string | null };
type UserInstallLocation = { location: Location; channelType: number };
export class Interactions {
  constructor(private store: Store, private client: Client, private access: Access,
    private commands: Commands, private events: Events, private now = Date.now) {}
  private installation(i: ChatInputCommandInteraction) {
    if (i.applicationId !== this.client.application?.id || !i.channelId) return null;
    const context = i.context;
    const contextName: "guild" | "bot_dm" | "private_channel" | null = context === InteractionContextType.Guild ? "guild" :
      context === InteractionContextType.BotDM ? "bot_dm" :
        context === InteractionContextType.PrivateChannel ? "private_channel" : null;
    if (!contextName || (context === InteractionContextType.Guild) !== (i.guildId !== null)) return null;
    const owners = i.authorizingIntegrationOwners;
    const userInstallOwner = owners[ApplicationIntegrationType.UserInstall];
    const guildInstallOwner = owners[ApplicationIntegrationType.GuildInstall];
    const expectedGuildOwner = contextName === "guild" ? i.guildId :
      contextName === "bot_dm" ? "0" : undefined;
    if (userInstallOwner !== undefined && userInstallOwner !== i.user.id) return null;
    if (guildInstallOwner !== undefined && guildInstallOwner !== expectedGuildOwner) return null;
    if (userInstallOwner !== undefined) {
      return { kind: "user" as const, context: contextName, guildInstallOwner };
    }
    if (guildInstallOwner !== undefined) return { kind: "guild" as const };
    return null;
  }
  private userInstallLocation(i: ChatInputCommandInteraction, value: unknown): UserInstallLocation | null {
    if (!value || typeof value !== "object") return null;
    const channel = value as InteractionChannel;
    if (!id.safeParse(channel.id).success || channel.id !== i.channelId ||
        !Number.isSafeInteger(channel.type) || (channel.parent_id != null && !id.safeParse(channel.parent_id).success)) return null;
    const isThread = [10, 11, 12].includes(channel.type);
    const parentId = channel.parent_id ?? null;
    if (i.guildId !== null) {
      if (!id.safeParse(i.guildId).success || channel.type === 1 || channel.type === 3 ||
          (isThread && !id.safeParse(parentId).success)) return null;
      return {
        location: {
          guildId: i.guildId, channelId: channel.id,
          threadId: isThread ? channel.id : null, parentId,
        },
        channelType: channel.type,
      };
    }
    if (channel.type !== 1 && channel.type !== 3) return null;
    if (i.context === InteractionContextType.BotDM && channel.type !== 1) return null;
    return {
      location: { guildId: null, channelId: channel.id, threadId: null, parentId: null },
      channelType: channel.type,
    };
  }
  async accept(i: ChatInputCommandInteraction, rawChannel?: unknown) {
    const installation = this.installation(i);
    if (i.user.bot || !this.access.user(i.user.id) || !installation ||
        (installation.kind === "guild" && (i.guildId ? !this.access.cfg.guilds[i.guildId] : !this.access.cfg.dm))) {
      await i.reply({ content: "This interaction is not allowed.", flags: MessageFlags.Ephemeral, allowedMentions: allowedMentions() });
      return;
    }
    // Acknowledge first; a channel or membership REST lookup can exceed Discord's 3s deadline.
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const edit = (content: string) => i.editReply({ content, allowedMentions: allowedMentions() });
    try {
      if (installation.kind === "user" &&
          (i.commandName === "status" || i.commandName === "help" || i.commandName === "channel" || i.commandGuildId !== null)) {
        throw new Denied();
      }
      let location: Location;
      let userInstall: NonNullable<Route["userInstall"]> | undefined;
      let c: Awaited<ReturnType<Access["channel"]>> | undefined;
      if (installation.kind === "user") {
        const rawLocation = this.userInstallLocation(i, rawChannel);
        if (!rawLocation) throw new Denied();
        location = rawLocation.location;
        userInstall = {
          applicationId: i.applicationId, context: installation.context, channelType: rawLocation.channelType,
          ...(installation.guildInstallOwner === undefined ? {} : { guildInstallOwner: installation.guildInstallOwner }),
        };
        const route: Route = { ...location, userId: i.user.id, addressed: true, userInstall };
        if (!await this.access.eligible(this.access.principal, route, "discord.command.invoked")) throw new Denied();
      } else {
        c = await this.access.channel(i.channelId, i.user.id, true);
        if (i.guildId !== locate(c).guildId) throw new Denied();
        location = locate(c);
      }
      if (i.commandName === "help") {
        await edit("Use /ask to ask Dots, /status for delivery counts, and /channel for event routing. Enable the relevant subscriptions in ChatGPT Work or Dots.");
        return;
      }
      if (i.commandName === "status") {
        const s = this.events.status();
        await edit(`Discord connected · active subscriptions: ${s.subscriptions} · queued: ${s.queued} · failed (24h): ${s.failed24h}`);
        return;
      }
      if (i.commandName === "channel") {
        if (installation.kind !== "guild" || !c) throw new Denied();
        const requested = i.options.getString("mode");
        if (requested) this.access.setMode(c, i.user.id,
          i.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ?? false, mode.parse(requested));
        await edit(`Event routing: **${this.access.mode(c)}**`);
        return;
      }
      if (installation.kind === "guild" && c && this.access.mode(c) === "off") throw new Denied();
      let command;
      if (i.commandName === "ask") command = ask(i.commandGuildId);
      else {
        this.access.commandManage(i.commandGuildId);
        if (i.commandGuildId !== null && i.commandGuildId !== i.guildId) throw new Denied();
        command = this.commands.get(i.commandGuildId, i.commandName);
      }
      if (!command || !this.commands.status(i.commandGuildId)) { await edit("Command is not registered or still syncing."); return; }
      const values: [string, string | number | boolean][] = [];
      for (const o of i.options.data) {
        const spec = command.options.find((option) => option.name === o.name);
        const v = o.value;
        if (!spec || v === undefined ||
            (spec.type === "integer" ? !Number.isSafeInteger(v) : typeof v !== spec.type) ||
            (typeof v === "string" && v.length > 4000)) {
          await edit("Command options changed. Refresh the Discord command and try again."); return;
        }
        values.push([o.name, v]);
      }
      if (command.options.some((o) => o.required && !values.some(([key]) => key === o.name))) {
        await edit("A required option is missing."); return;
      }
      const route: Route = { ...location, userId: i.user.id, addressed: true,
        ...(userInstall ? { userInstall } : {}),
        ...(i.commandName === "ask" ? {} : { commandScope: i.commandGuildId }) };
      const expires = i.createdTimestamp + lifetime;
      const enqueued = this.store.db.transaction(() => {
        this.store.db.run("INSERT OR IGNORE INTO interactions VALUES (?,?,?,?,?,?)", [
          i.id, this.access.principal, JSON.stringify(route), this.store.seal(`interaction:${i.id}`, i.token), i.applicationId, expires,
        ]);
        const count = this.events.emit("discord.command.invoked", route, {
          ...location, user: { id: i.user.id, username: i.user.username }, interactionId: i.id, commandId: i.commandId,
          responseExpiresAt: new Date(expires).toISOString(), visibility: "private", command, options: Object.fromEntries(values),
        }, i.createdTimestamp, i.id, expires);
        if (!count) this.store.db.run("DELETE FROM interactions WHERE id=?", [i.id]);
        return count;
      })();
      if (!enqueued) await edit("No matching active Dots subscription, or delivery is busy. Subscribe to discord.command.invoked and try again.");
    } catch (e) {
      await edit(e instanceof Denied ? "This interaction is not allowed in this channel." : "Dotcordia could not process this command.");
      if (!(e instanceof Denied)) throw e;
    }
  }
  async respond(owner: string, id: string, text: string) {
    const pending = this.store.db.query<Pending, [string, string, number]>(
      "SELECT route,application,token,expires FROM interactions WHERE id=? AND owner=? AND expires>?")
      .get(id, owner, this.now());
    if (!pending) throw new ToolError("Interaction is unknown or expired. Ask the user to rerun the command; do not post a channel reply.");
    const route: Route = JSON.parse(pending.route);
    if (route.userInstall && route.userInstall.applicationId !== pending.application) throw new Denied();
    if (!await this.access.eligible(owner, route, "discord.command.invoked")) throw new Denied();
    const chunks = splitMessage(text);
    if (chunks.length > 5) throw new ToolError("Private reply needs more than 5 messages. Shorten the response and try again.");
    const token = this.store.open(`interaction:${id}`, pending.token);
    return this.store.once(owner, "respond", id, { text }, async () => {
      if (!await this.access.eligible(owner, route, "discord.command.invoked")) throw new Denied();
      const messages = [];
      for (const [index, content] of chunks.entries()) {
        const remaining = pending.expires - this.now();
        if (remaining <= 0) throw new ToolError("Interaction expired while responding. No channel fallback was sent.");
        const base = { auth: false, signal: AbortSignal.timeout(Math.min(remaining, 10_000)), body: {
          content, allowed_mentions: { parse: [], replied_user: false },
          ...(index ? { flags: MessageFlags.Ephemeral } : {}),
        } };
        const result = (index
          ? await this.client.rest.post(Routes.webhook(pending.application, token), base)
          : await this.client.rest.patch(Routes.webhookMessage(pending.application, token, "@original"), base)) as { id: string };
        messages.push(result.id);
      }
      return { interactionId: id, messageIds: messages, visibility: "private" as const };
    });
  }
}
