import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ApplicationCommandType, ApplicationIntegrationType, ChannelType, Collection, InteractionContextType,
  InteractionType, MessageFlags,
  type Channel, type ChatInputCommandInteraction, type Client,
  type Message, type PartialMessageReaction, type PartialUser } from "discord.js";
import { Access } from "../src/access.ts";
import { Commands } from "../src/commands.ts";
import { policySchema } from "../src/config.ts";
import { splitMessage } from "../src/discord-data.ts";
import { registerDiscordTools } from "../src/discord-tools.ts";
import { Events } from "../src/events.ts";
import { commandDefinition } from "../src/event-schema.ts";
import { Gateway } from "../src/gateway.ts";
import { Interactions } from "../src/interactions.ts";
import { mcpApp } from "../src/mcp.ts";
import { Tools } from "../src/tools.ts";
import { application, bot, channelId, commandId, dmAccess, guildId, human, log, messageId, now, other, owner, secret, store,
  threadId, url } from "./fixtures.ts";

const subscription = (name: string) => ({ name, delivery: { mode: "webhook", url, secret } });
const rawMessage = (extra: object = {}) => ({
  id: messageId, channelId, guildId: null, createdTimestamp: now, editedTimestamp: null, createdAt: new Date(now),
  editedAt: null, author: { id: human, username: "tester", bot: false }, content: "Hello",
  mentions: { users: new Map(), roles: new Map(), everyone: false }, attachments: new Collection(),
  flags: { has: () => false }, url: `https://discord.com/channels/@me/${channelId}/${messageId}`, ...extra,
}) as unknown as Message;
const subscribeAndCapture = (db: ReturnType<typeof store>, access: Access) => {
  const payloads: Array<{ name: string; data: Record<string, unknown> }> = [];
  const events = new Events(db, access, [], log, async (_, _headers, body, verification) => {
    const m = JSON.parse(body);
    if (verification) return { status: 200, body: JSON.stringify({ challenge: m.challenge }) };
    payloads.push(m);
    return { status: 204 };
  });
  return { events, payloads };
};
const userInstallInteraction = (overrides: object = {}) => ({
  id: messageId, channelId, guildId, commandGuildId: null, commandName: "ask", commandId,
  user: { id: human, username: "tester" }, applicationId: application, token: "private-token",
  context: InteractionContextType.Guild,
  authorizingIntegrationOwners: { [ApplicationIntegrationType.UserInstall]: human },
  createdTimestamp: now, options: { data: [{ name: "prompt", value: "Hello" }] },
  deferReply: async () => {}, reply: async () => {}, editReply: async () => {},
  ...overrides,
}) as unknown as ChatInputCommandInteraction;
const rawInteractionChannel = (id = channelId, type = ChannelType.GuildText, parent_id?: string) => ({
  id, type, ...(parent_id ? { parent_id } : {}),
});

test("Discord gateway converts create, edit, partial deletion and partial reactions; ignores bot loops", async () => {
  const db = store();
  const access = dmAccess(db);
  const { events, payloads } = subscribeAndCapture(db, access);
  const commands = new Commands(db, true, async () => {});
  const gateway = new Gateway(access, db, events, new Interactions(db, access.client, access, commands, events), log);
  for (const type of ["message.created", "message.updated", "message.deleted", "reaction.added", "reaction.removed"]) {
    await events.subscribe(owner, subscription(`discord.${type}`));
  }
  await gateway.message(rawMessage(), false);
  await gateway.message(rawMessage({ author: { id: bot, bot: true } }), false);
  await gateway.message(rawMessage({ author: { id: other, bot: false } }), false);
  await gateway.message(rawMessage({ editedTimestamp: now + 1, editedAt: new Date(now + 1), content: "edited" }), true);
  const reaction = { message: { channelId, partial: true, fetch: async () => rawMessage() },
    emoji: { id: other, name: "thumbsup", animated: true } } as unknown as PartialMessageReaction;
  const user = { id: human, username: "tester", bot: false } as unknown as PartialUser;
  await gateway.reaction(reaction, user, false, true);
  await gateway.reaction({ ...reaction, emoji: { id: null, name: "👍" } } as PartialMessageReaction, user, true, false);
  await gateway.reaction(reaction, { ...user, id: bot } as PartialUser, false, true);
  await gateway.deleted(rawMessage({ partial: true, author: null }));
  await gateway.deleted(rawMessage({ id: other, partial: true, author: null }));
  await events.tick();
  expect(payloads.map((p) => p.name).sort()).toEqual([
    "discord.message.created", "discord.message.deleted", "discord.message.updated", "discord.reaction.added", "discord.reaction.removed",
  ]);
  expect(payloads.find((p) => p.name === "discord.message.updated")?.data.message).toMatchObject({ content: "edited", id: messageId });
  expect(payloads.find((p) => p.name === "discord.message.deleted")?.data).toMatchObject({ user: { id: human, username: null } });
  expect(payloads.find((p) => p.name === "discord.reaction.added")?.data).toMatchObject({ emoji: { id: other, name: "thumbsup", animated: true } });
  expect(payloads.find((p) => p.name === "discord.reaction.removed")?.data).toMatchObject({ emoji: { id: null, name: "👍" }, burst: true });
  db.db.close();
});

test("Discord ACL requires both static scope and Discord access; threads inherit narrowly and DMs are allowlisted", async () => {
  const db = store();
  let canView = true;
  const base = { isDMBased: () => false, isThread: () => false, type: ChannelType.GuildText,
    guildId, id: channelId, parentId: null, permissionsFor: () => ({ has: () => canView }) };
  const thread = { ...base, id: threadId, type: ChannelType.PublicThread, parentId: channelId, parent: base, isThread: () => true };
  const privateThread = { ...thread, id: other, type: ChannelType.PrivateThread };
  const client = { isReady: () => true, user: { id: bot }, application: { id: application }, channels: {
    cache: new Map<string, object>([[channelId, base], [threadId, thread], [other, privateThread]]), fetch: async () => null,
  }, guilds: { cache: new Map([[guildId, { available: true, members: { fetch: async () => ({}) } }]]) } } as unknown as Client;
  const access = new Access(policySchema.parse({ owner: human, guilds: { [guildId]: { channels: { [channelId]: "mentions" } } } }),
    db, client, owner);
  const allowed = await access.channel(threadId);
  expect(access.mode(allowed)).toBe("mentions");
  expect(access.eligibleMode(allowed, false)).toBe(false);
  expect(access.eligibleMode(allowed, true)).toBe(true);
  await expect(access.channel(other)).rejects.toThrow();
  await expect(access.channel(channelId, other)).rejects.toThrow();
  await expect(access.filter("unrelated-owner", { channelId })).rejects.toThrow();
  canView = false;
  await expect(access.channel(channelId)).rejects.toThrow();
  expect(dmAccess(db).scope({ id: channelId, type: ChannelType.DM, recipientIds: [other] } as Channel)).toBe(false);
  db.db.close();
});

test("global ask accepts an allowlisted user in their Bot DM when DMs are enabled", async () => {
  const db = store();
  const dm = { type: ChannelType.DM, id: channelId, recipientIds: [other],
    isDMBased: () => true, isThread: () => false };
  const client = { isReady: () => true, user: { id: bot }, application: { id: application }, channels: {
    cache: new Map([[channelId, dm]]), fetch: async (id: string) => id === channelId ? dm : null,
  } } as unknown as Client;
  const access = new Access(policySchema.parse({ owner: human, users: [other], dm: true }), db, client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, true, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, client, access, commands, events);
  const interaction = {
    id: messageId, channelId, guildId: null, commandGuildId: null, commandName: "ask", commandId,
    user: { id: other, username: "authorized" }, applicationId: application, token: "private-token",
    context: InteractionContextType.BotDM,
    authorizingIntegrationOwners: { [ApplicationIntegrationType.GuildInstall]: "0" },
    createdTimestamp: now, options: { data: [{ name: "prompt", value: "Hello" }] },
    deferReply: async () => {}, editReply: async () => {},
  } as unknown as ChatInputCommandInteraction;

  await interactions.accept(interaction);
  await events.tick();
  expect(payloads[0]?.data).toMatchObject({
    user: { id: other, username: "authorized" }, options: { prompt: "Hello" }, visibility: "private",
  });
  db.db.close();
});

test("User Install /ask works in a guild without bot access and replies privately", async () => {
  const db = store();
  const replies: object[] = [];
  const base = dmAccess(db, {
    patch: async (_: string, request: { body: object }) => {
      replies.push(request.body);
      return { id: commandId };
    },
  });
  const access = new Access(policySchema.parse({
    owner: human, guilds: { [guildId]: { channels: { [channelId]: "all" } } },
  }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    authorizingIntegrationOwners: {
      [ApplicationIntegrationType.GuildInstall]: guildId,
      [ApplicationIntegrationType.UserInstall]: human,
    },
  }), rawInteractionChannel());
  await events.tick();
  expect(payloads[0]?.data).toMatchObject({
    guildId, channelId, interactionId: messageId, user: { id: human }, visibility: "private",
  });
  expect(await interactions.respond(owner, messageId, "Private answer")).toMatchObject({
    interactionId: messageId, messageIds: [commandId], visibility: "private",
  });
  expect(replies[0]).toMatchObject({ content: "Private answer", allowed_mentions: { parse: [] } });
  db.db.close();
});

test("Gateway forwards raw channel metadata for a botless guild User Install", async () => {
  const db = store();
  const client = Object.assign(new EventEmitter(), {
    user: { id: bot }, application: { id: application }, channels: { cache: new Map() },
  }) as unknown as Client;
  const access = new Access(policySchema.parse({
    owner: human, guilds: { [guildId]: { channels: { [channelId]: "all" } } },
  }), db, client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, client, access, commands, events);
  const gateway = new Gateway(access, db, events, interactions, log);
  gateway.bind();
  const interaction = userInstallInteraction({
    isChatInputCommand: () => true,
  });
  client.emit("raw", {
    t: "INTERACTION_CREATE",
    d: {
      id: messageId, type: InteractionType.ApplicationCommand,
      data: { type: ApplicationCommandType.ChatInput },
      channel: rawInteractionChannel(),
    },
  });
  client.emit("interactionCreate", interaction);
  await gateway.stop();
  await events.tick();
  expect(payloads[0]?.data).toMatchObject({
    guildId, channelId, interactionId: messageId, user: { id: human }, visibility: "private",
  });
  expect(client.channels.cache.size).toBe(0);
  db.db.close();
});

test("User Install guild routes require configured channels and public-thread inheritance rules", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, inheritThreads: false,
    guilds: { [guildId]: { channels: { [channelId]: "all" } } },
  }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    id: messageId, channelId: other,
  }), rawInteractionChannel(other));
  await interactions.accept(userInstallInteraction({
    id: "121212121212121212", channelId: threadId,
  }), rawInteractionChannel(threadId, ChannelType.PublicThread, channelId));
  access.cfg.guilds[guildId]!.channels[threadId] = "all";
  await interactions.accept(userInstallInteraction({
    id: "131313131313131313", channelId: threadId,
  }), rawInteractionChannel(threadId, ChannelType.PublicThread, channelId));
  await interactions.accept(userInstallInteraction({
    id: "141414141414141414", channelId: threadId,
  }), rawInteractionChannel(threadId, ChannelType.PrivateThread, channelId));
  await events.tick();
  expect(payloads).toHaveLength(1);
  expect(payloads[0]?.data).toMatchObject({ channelId: threadId, threadId, parentId: channelId });
  db.db.close();
});

test("global dynamic User Install commands honor management revocation at delivery and response", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, manageGlobalCommands: true,
    guilds: { [guildId]: { channels: { [channelId]: "all" } } },
  }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.mutate(null, "create", "workflow", commandDefinition.parse({
    name: "workflow", description: "Run a workflow", purpose: "Handle a request", guildId: null,
  }));
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    commandName: "workflow",
    options: { data: [] },
  }), rawInteractionChannel());
  await events.tick();
  expect(payloads[0]?.data).toMatchObject({ command: { name: "workflow" } });

  const pendingId = "121212121212121212";
  await interactions.accept(userInstallInteraction({
    id: pendingId, commandName: "workflow", options: { data: [] },
  }), rawInteractionChannel());
  access.cfg.manageGlobalCommands = false;
  await events.tick();
  expect(payloads).toHaveLength(1);
  await expect(interactions.respond(owner, pendingId, "No longer authorized")).rejects.toThrow();
  db.db.close();
});

test("User Install /ask accepts PrivateChannel without enabling Bot DMs", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({ owner: human, dm: false }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, {
    ...subscription("discord.command.invoked"), arguments: { guildId: null },
  });
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    guildId: null,
    context: InteractionContextType.PrivateChannel,
  }), rawInteractionChannel(channelId, ChannelType.GroupDM));
  await events.tick();
  expect(payloads[0]?.data).toMatchObject({ guildId: null, channelId, user: { id: human } });
  db.db.close();
});

test("Guild Install controls remain available while channel routing is off", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, guilds: { [guildId]: { channels: { [channelId]: "all" } } },
  }), db, base.client, owner);
  const channel = {
    type: ChannelType.GuildText, id: channelId, guildId, parentId: null,
    isDMBased: () => false, isThread: () => false,
  } as unknown as Channel;
  access.channel = async () => channel;
  const routing = { value: "off" as "all" | "mentions" | "off" };
  access.mode = () => routing.value;
  access.setMode = (_channel, _user, _canManage, nextMode) => { routing.value = nextMode; };
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, new Events(db, access, [], log));
  const results: string[] = [];
  const guildInstall = (name: string, extra: object = {}) => userInstallInteraction({
    commandName: name,
    authorizingIntegrationOwners: { [ApplicationIntegrationType.GuildInstall]: guildId },
    deferReply: async () => {},
    editReply: async (payload: { content: string }) => { results.push(payload.content); },
    options: { data: [], getString: () => "all" },
    memberPermissions: { has: () => true },
    ...extra,
  });
  await interactions.accept(guildInstall("status"));
  await interactions.accept(guildInstall("help"));
  await interactions.accept(guildInstall("channel"));
  expect(results[0]).toContain("Discord connected");
  expect(results[1]).toContain("Use /ask");
  expect(results[2]).toContain("Event routing: **all**");
  expect(routing.value).toBe("all");
  db.db.close();
});

test("User Install threads preserve raw parent location and honor the parent's off mode", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, guilds: { [guildId]: { channels: { [channelId]: "off" } } },
  }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    channelId: threadId,
  }), rawInteractionChannel(threadId, ChannelType.PublicThread, channelId));
  await events.tick();
  expect(payloads).toEqual([]);
  expect(db.db.query("SELECT id FROM interactions").all()).toEqual([]);
  db.db.close();
});

test("User Install thread overrides take precedence over inherited parent mode", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, guilds: { [guildId]: { channels: { [channelId]: "off" } } },
  }), db, base.client, owner);
  db.db.run("INSERT INTO channel_modes VALUES (?,?)", [threadId, "all"]);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    channelId: threadId,
  }), rawInteractionChannel(threadId, ChannelType.PublicThread, channelId));
  await events.tick();
  expect(payloads).toHaveLength(1);
  expect(payloads[0]?.data).toMatchObject({ channelId: threadId, threadId, parentId: channelId });
  db.db.close();
});

test("Guild User Install interaction without channel metadata is rejected", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, guilds: { [guildId]: { channels: { [channelId]: "off" } } },
  }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  const replies: object[] = [];
  await interactions.accept(userInstallInteraction({
    deferReply: async () => {},
    editReply: async (payload: object) => { replies.push(payload); },
  }));
  await interactions.accept(userInstallInteraction({
    id: "121212121212121212", channelId: threadId,
    deferReply: async () => {},
    editReply: async (payload: object) => { replies.push(payload); },
  }), rawInteractionChannel(threadId, ChannelType.PublicThread));
  await events.tick();
  expect(payloads).toEqual([]);
  expect(replies).toHaveLength(2);
  expect(db.db.query("SELECT id FROM interactions").all()).toEqual([]);
  db.db.close();
});

test("User Install interactions reject unallowlisted actors and mismatched installation owners", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({ owner: human }), db, base.client, owner);
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const events = new Events(db, access, [], log);
  await expect(events.subscribe(owner, subscription("discord.message.created"))).rejects.toThrow();
  const interactions = new Interactions(db, access.client, access, commands, events);
  const denied: object[] = [];
  await interactions.accept(userInstallInteraction({
    user: { id: other, username: "unlisted" },
    authorizingIntegrationOwners: { [ApplicationIntegrationType.UserInstall]: other },
    reply: async (payload: object) => { denied.push(payload); },
  }));
  await interactions.accept(userInstallInteraction({
    authorizingIntegrationOwners: {
      [ApplicationIntegrationType.GuildInstall]: other,
      [ApplicationIntegrationType.UserInstall]: human,
    },
    reply: async (payload: object) => { denied.push(payload); },
  }));
  await interactions.accept(userInstallInteraction({
    authorizingIntegrationOwners: { [ApplicationIntegrationType.UserInstall]: other },
    reply: async (payload: object) => { denied.push(payload); },
  }));
  await interactions.accept(userInstallInteraction({
    applicationId: other,
    reply: async (payload: object) => { denied.push(payload); },
  }));
  expect(denied).toHaveLength(4);
  expect(denied.every((r) => (r as { flags?: number }).flags === MessageFlags.Ephemeral)).toBe(true);
  db.db.close();
});

test("User Install authorization revocation stops queued delivery and private response", async () => {
  const db = store();
  const base = dmAccess(db);
  const access = new Access(policySchema.parse({
    owner: human, users: [other], guilds: { [guildId]: { channels: { [channelId]: "all" } } },
  }), db, base.client, owner);
  const { events, payloads } = subscribeAndCapture(db, access);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  const commands = new Commands(db, false, async () => {});
  await commands.sync(null, false);
  const interactions = new Interactions(db, access.client, access, commands, events);
  await interactions.accept(userInstallInteraction({
    user: { id: other, username: "authorized" },
    authorizingIntegrationOwners: { [ApplicationIntegrationType.UserInstall]: other },
  }), rawInteractionChannel());
  db.db.run("INSERT INTO channel_modes VALUES (?,?)", [channelId, "off"]);
  await events.tick();
  expect(payloads).toEqual([]);
  db.db.run("DELETE FROM channel_modes WHERE id=?", [channelId]);
  access.cfg.users.splice(0);
  await expect(interactions.respond(owner, messageId, "No longer authorized")).rejects.toThrow();
  db.db.close();
});

test("MCP channel tools can reply in an allowlisted user's Bot DM", async () => {
  const db = store();
  const sent: object[] = [];
  const dm = { type: ChannelType.DM, id: channelId, recipientIds: [other],
    isDMBased: () => true, isThread: () => false, isSendable: () => true, isTextBased: () => true,
    messages: { fetch: async () => rawMessage() },
    send: async (message: object) => { sent.push(message); return rawMessage(); } };
  const client = { isReady: () => true, user: { id: bot }, channels: {
    cache: new Map([[channelId, dm]]), fetch: async (id: string) => id === channelId ? dm : null,
  } } as unknown as Client;
  const access = new Access(policySchema.parse({ owner: human, users: [other], dm: true }), db, client, owner);
  const commands = new Commands(db, true, async () => {});
  const events = new Events(db, access, [], log);
  const interactions = new Interactions(db, client, access, commands, events);
  const tools = new Tools(log);
  registerDiscordTools(tools, access, db, commands, interactions);

  const result = await tools.call("discord_reply", {
    channelId, messageId, text: "Reply to the authorized user", idempotencyKey: "reply-allowlisted-dm",
  }, owner);
  expect(result).toMatchObject({ isError: false });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    content: "Reply to the authorized user",
    reply: { messageReference: messageId, failIfNotExists: true },
  });
  await expect(access.channel(channelId, other, true)).resolves.toBe(dm as unknown as Channel);
  await expect(access.channel(channelId, application, true)).rejects.toThrow();
  db.db.close();
});

test("fresh thread authorization fetches its parent and grants no access from a stale parent cache", async () => {
  const db = store();
  let canView = true;
  const parent = {
    isDMBased: () => false, isThread: () => false, type: ChannelType.GuildText,
    guildId, id: channelId, parentId: null, permissionsFor: () => ({ has: () => canView }),
  };
  const thread = { ...parent, id: threadId, type: ChannelType.PublicThread, parentId: channelId, isThread: () => true,
    parent };
  const fetches: string[] = [];
  const client = { user: { id: bot }, isReady: () => true,
    channels: { cache: new Map(), fetch: async (id: string) => {
      fetches.push(id);
      if (id === channelId) { canView = false; return parent; }
      return thread;
    } },
    guilds: { fetch: async () => {}, cache: new Map([[guildId, { available: true,
      members: { fetch: async () => ({}) } }]]) },
  } as unknown as Client;
  const access = new Access(policySchema.parse({ owner: human, guilds: { [guildId]: { channels: { [channelId]: "all" } } } }), db, client, owner);
  await expect(access.channel(threadId, human, true)).rejects.toThrow();
  expect(fetches).toEqual([threadId, channelId]);
  db.db.close();
});

test("cold DM cache can be resolved without a recipient getter before the REST fetch", async () => {
  const db = store();
  let forced: boolean | undefined;
  const partial = { type: ChannelType.DM, get recipientId() { throw new Error("No recipientIds yet"); } };
  const full = { type: ChannelType.DM, id: channelId, recipientIds: [human], isDMBased: () => true, isThread: () => false };
  const client = { user: { id: bot }, isReady: () => true, channels: {
    cache: new Map([[channelId, partial]]),
    fetch: async (_id: string, options: { force?: boolean }) => { forced = options.force; return full; },
  } } as unknown as Client;
  const access = new Access(policySchema.parse({ owner: human, dm: true }), db, client, owner);
  expect(await access.channel(channelId)).toBe(full as unknown as Channel);
  expect(forced).toBe(true);
  db.db.close();
});

test("command registry persists desired state and converges after an interrupted Discord sync", async () => {
  const db = store();
  let fail = true;
  const batches: object[][] = [];
  let commands = new Commands(db, true, async (_, body) => { batches.push(body); if (fail) throw new Error("unavailable"); });
  const definition = { name: "news", description: "Read the news", guildId, purpose: "Summarize the news", options: [
    { name: "topic", type: "string" as const, description: "A topic", required: false },
    { name: "where", type: "string" as const, description: "Where", required: true },
  ] };
  expect(await commands.mutate(guildId, "create", "news", definition)).toMatchObject({ synced: false });
  expect(commands.status(guildId)).toBe(false);
  fail = false;
  commands = new Commands(db, true, async (_, body) => { batches.push(body); });
  expect(commands.get(guildId, "news")).toEqual(definition);
  await commands.sync(guildId, true);
  expect(batches.at(-1)?.at(-1)).toMatchObject({ name: "news", options: [{ name: "where", required: true }, { name: "topic" }] });
  expect(commands.status(guildId)).toBe(true);
  await commands.mutate(guildId, "update", "news", { ...definition, name: "headlines" });
  expect(commands.get(guildId, "headlines")?.purpose).toBe("Summarize the news");
  await commands.mutate(guildId, "delete", "headlines");
  expect(commands.list(guildId)).toEqual([]);
  expect(batches.at(-1)).toHaveLength(3);
  await expect(commands.mutate(guildId, "create", "ask", { ...definition, name: "ask" })).rejects.toThrow("reserved");
  db.db.close();
});

test("global ask supports Guild and User installs while retaining the optional Bot DM setting", async () => {
  const db = store();
  const batches = new Map<string | null, object[]>();
  const commands = new Commands(db, false, async (scope, body) => { batches.set(scope, body); });
  await commands.sync(null, false);
  const globalAsk = batches.get(null)?.find((command) => (command as { name?: string }).name === "ask");
  expect(globalAsk).toMatchObject({
    integration_types: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
    contexts: [InteractionContextType.Guild, InteractionContextType.PrivateChannel],
  });
  await commands.sync(guildId, false);
  expect(batches.get(guildId)?.some((command) => (command as { name?: string }).name === "ask")).toBe(false);

  const dmCommands = new Commands(db, true, async (scope, body) => { batches.set(scope, body); });
  await dmCommands.sync(null, false);
  expect(batches.get(null)?.find((command) => (command as { name?: string }).name === "ask")).toMatchObject({
    integration_types: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
    contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
  });
  db.db.close();
});

test("Dots-created slash commands default to the global scope", async () => {
  const db = store();
  const baseAccess = dmAccess(db);
  const access = new Access(policySchema.parse({ owner: human, dm: true, manageGlobalCommands: true }),
    db, baseAccess.client, owner);
  const registered: object[][] = [];
  const commands = new Commands(db, true, async (scope, body) => {
    expect(scope).toBeNull();
    registered.push(body);
  });
  const events = new Events(db, access, [], log);
  const interactions = new Interactions(db, access.client, access, commands, events);
  const tools = new Tools(log);
  registerDiscordTools(tools, access, db, commands, interactions);

  const result = await tools.call("discord_create_command", {
    definition: { name: "workflow", description: "Run a workflow", purpose: "Handle a request" },
    idempotencyKey: "create-global-workflow",
  }, owner);
  expect(result).toMatchObject({ isError: false, structuredContent: { name: "workflow", guildId: null, synced: true } });
  expect(commands.get(null, "workflow")?.guildId).toBeNull();
  expect(registered[0]?.find((command) => (command as { name?: string }).name === "workflow")).toMatchObject({
    integration_types: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
    contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
  });
  db.db.close();
});

test("interactions defer privately, route typed options without exposing tokens, respond once and reject expired replies", async () => {
  const db = store();
  const requests: { method: string; body: object }[] = [];
  const newReplyId = "121212121212121212";
  const rest = {
    patch: async (_: string, request: { body: object }) => { requests.push({ method: "PATCH", body: request.body }); return { id: newReplyId }; },
    post: async (_: string, request: { body: object }) => { requests.push({ method: "POST", body: request.body }); return { id: newReplyId }; },
  };
  const access = dmAccess(db, rest);
  const { events, payloads } = subscribeAndCapture(db, access);
  const commands = new Commands(db, true, async () => {});
  await commands.sync(null, false);
  await events.subscribe(owner, subscription("discord.command.invoked"));
  let clock = Date.now();
  const interactions = new Interactions(db, access.client, access, commands, events, () => clock);
  const deferred: unknown[] = [];
  const interaction = {
    id: messageId, channelId, guildId: null, commandGuildId: null, commandName: "ask", commandId,
    user: { id: human, username: "tester" }, applicationId: application, token: "private-token",
    context: InteractionContextType.BotDM,
    authorizingIntegrationOwners: { [ApplicationIntegrationType.GuildInstall]: "0" },
    createdTimestamp: clock, options: { data: [{ name: "prompt", value: "Summarize this" }] },
    deferReply: async (o: unknown) => { deferred.push(o); }, editReply: async () => { throw new Error("Unexpected edit"); },
  } as unknown as ChatInputCommandInteraction;
  await interactions.accept(interaction);
  expect(deferred).toEqual([{ flags: MessageFlags.Ephemeral }]);
  await events.tick();
  expect(payloads[0]?.data).toMatchObject({ interactionId: messageId, visibility: "private", options: { prompt: "Summarize this" } });
  expect(JSON.stringify(payloads)).not.toContain("private-token");
  const content = "x".repeat(2100);
  const response = await interactions.respond(owner, messageId, content);
  expect(response).toEqual({ interactionId: messageId, messageIds: [newReplyId, newReplyId], visibility: "private" });
  expect(await interactions.respond(owner, messageId, content)).toEqual(response);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ method: "POST", body: { flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } } });
  await expect(interactions.respond(owner, messageId, "different response")).rejects.toThrow("different arguments");
  const rotated = new Interactions(db, access.client, new Access(access.cfg, db, access.client, "new-principal"),
    commands, events, () => clock);
  await expect(rotated.respond("new-principal", messageId, content)).rejects.toThrow("unknown or expired");
  clock += 15 * 60_000 + 10;
  await expect(interactions.respond(owner, messageId, content)).rejects.toThrow("expired");
  db.db.close();
});

test("Discord writes suppress mentions, split text, and claim dedupe keys before an ambiguous write", async () => {
  const db = store();
  const sent: object[] = [];
  const access = dmAccess(db, {}, { isSendable: () => true, send: async (payload: object) => {
    sent.push(payload); return rawMessage();
  } });
  const commands = new Commands(db, true, async () => {});
  const tools = new Tools(log);
  registerDiscordTools(tools, access, db, commands, new Interactions(db, access.client, access, commands,
    new Events(db, access, [], log)));
  const args = { channelId, text: "@everyone " + "あ".repeat(2300), idempotencyKey: "stable" };
  const first = await tools.call("discord_send_message", args, owner);
  expect(first).toMatchObject({ isError: false });
  expect(await tools.call("discord_send_message", args, owner)).toEqual(first);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toMatchObject({ allowedMentions: { parse: [], repliedUser: false }, enforceNonce: true });
  expect(await tools.call("discord_send_message", { ...args, text: "different" }, owner)).toMatchObject({ isError: true });
  expect(await tools.call("discord_send_message", { ...args, channelId: other }, owner)).toMatchObject({ isError: true });
  let writes = 0;
  await expect(db.once(owner, "lost", "stable", {}, async () => { writes++; throw new Error("timed out"); })).rejects.toThrow();
  await expect(db.once(owner, "lost", "stable", {}, async () => { writes++; })).rejects.toThrow("uncertain");
  expect(writes).toBe(1);
  db.db.close();
});

test("public tool and event schemas omit Unicode regexes while runtime accepts Unicode names", async () => {
  const db = store();
  const access = dmAccess(db, {}, { isSendable: () => true, send: async () => rawMessage() });
  const commands = new Commands(db, true, async () => {});
  const events = new Events(db, access, [], log);
  const tools = new Tools(log);
  registerDiscordTools(tools, access, db, commands, new Interactions(db, access.client, access, commands, events));
  const schemas = [
    ...[...tools.entries.values()].flatMap(({ spec }) => [spec.inputSchema, spec.outputSchema]),
    ...events.list().events.flatMap((event) => [event.inputSchema, event.payloadSchema]),
  ];
  const commandNameSchema = (tools.entries.get("discord_create_command")!.spec.inputSchema as {
    properties: { definition: { properties: { name: { maxLength: number } } } };
  }).properties.definition.properties.name;
  const eventCommandNameSchema = (events.list().events.find(({ name }) => name === "discord.command.invoked")!.payloadSchema as unknown as {
    properties: { command: { properties: { name: { maxLength: number } } } };
  }).properties.command.properties.name;
  const patterns = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(patterns);
    if (!value || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([key, child]) =>
      key === "pattern" && typeof child === "string" ? [child] : patterns(child));
  };
  expect(patterns(schemas).some((pattern) => /\\p\{/.test(pattern))).toBe(false);
  expect(commandNameSchema.maxLength).toBe(32);
  expect(eventCommandNameSchema.maxLength).toBe(32);
  for (const name of ["日本語", "कार्य", "ภาษาไทย"]) {
    expect(commandDefinition.safeParse({ name, description: "Valid command", purpose: "Test", guildId: null }).success).toBe(true);
  }
  const supplementaryName = "𠀀".repeat(17);
  const supplementaryDefinition = commandDefinition.parse({
    name: supplementaryName, description: "Valid command", purpose: "Test", guildId: null,
    options: [{ name: supplementaryName, description: "Valid option", type: "string" }],
  });
  expect([...supplementaryDefinition.name]).toHaveLength(17);
  db.db.run("INSERT INTO commands VALUES (?,?,?)", ["global", supplementaryName, JSON.stringify(supplementaryDefinition)]);
  expect(commands.list(null)).toEqual([supplementaryDefinition]);
  expect(commandDefinition.safeParse({
    name: "𠀀".repeat(32), description: "Valid command", purpose: "Test", guildId: null,
  }).success).toBe(true);
  expect(commandDefinition.safeParse({ name: "𠀀".repeat(33), description: "Too long", purpose: "Test", guildId: null }).success).toBe(false);
  expect(commandDefinition.safeParse({ name: "has space", description: "Invalid command", purpose: "Test", guildId: null }).success).toBe(false);
  expect(await tools.call("discord_send_file", {
    channelId, idempotencyKey: "unicode-filename", filename: "résumé_日本.txt", base64: "aGVsbG8=",
  }, owner)).toMatchObject({ isError: false });
  expect(await tools.call("discord_send_file", {
    channelId, idempotencyKey: "invalid-filename", filename: "bad/name.txt", base64: "aGVsbG8=",
  }, owner)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("filename") }] });
  db.db.close();
});

test("an allowed Discord DM leads to an authenticated same-channel MCP reply", async () => {
  const db = store();
  const sends: object[] = [];
  const m = rawMessage();
  const access = dmAccess(db, {}, {
    isSendable: () => true, isTextBased: () => true, messages: { fetch: async () => m },
    send: async (options: object) => { sends.push(options); return rawMessage({ id: commandId }); },
  });
  const { events, payloads } = subscribeAndCapture(db, access);
  const tools = new Tools(log);
  const commands = new Commands(db, true, async () => {});
  const interactions = new Interactions(db, access.client, access, commands, events);
  const gateway = new Gateway(access, db, events, interactions, log);
  registerDiscordTools(tools, access, db, commands, interactions);
  const app = mcpApp({ publicUrl: "https://bridge.example/mcp", events, tools, log, ready: () => true,
    auth: { challenge: "Bearer", metadata: {}, verify: async (h) => h === "Bearer test-oauth" ? owner : null } });
  const rpc = async (method: string, params: object) => {
    const r = await app.request("/mcp", { method: "POST",
      headers: { authorization: "Bearer test-oauth", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return r.json();
  };
  const s = await rpc("events/subscribe", { ...subscription("discord.message.created"), arguments: { channelId } });
  expect(s.result).toHaveProperty("id");
  await gateway.message(m, false);
  await events.tick();
  const event = payloads[0]!;
  const call = { name: "discord_reply", arguments: { channelId: event.data.channelId,
    messageId: (event.data.message as { id: string }).id, text: "Reply in DM", idempotencyKey: "fixture-event:reply" } };
  expect((await rpc("tools/call", call)).result).toMatchObject({ isError: false, structuredContent: { messages: [{ id: commandId }] } });
  expect((await rpc("tools/call", call)).result).toMatchObject({ isError: false });
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ reply: { messageReference: messageId, failIfNotExists: true }, content: "Reply in DM" });
  db.db.close();
});

test("message splitter handles repeated fences, long code lines and UTF-16 emoji", () => {
  const text = `Intro\n\`\`\`ts\n${"🙂".repeat(2100)}\n\`\`\`\nDone`;
  const parts = splitMessage(text);
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.every((p) => p.length <= 2000 && !/[\uD800-\uDBFF]$/.test(p))).toBe(true);
  expect(parts.slice(1, -1).every((p) => p.startsWith("```ts\n") && p.endsWith("```"))).toBe(true);
  expect(parts.join("").match(/🙂/gu)).toHaveLength(2100);
  expect(parts.at(-1)).toEndWith("Done");
});
