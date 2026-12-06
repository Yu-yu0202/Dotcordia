import {
  ApplicationCommandType, Events as DiscordEvents, InteractionType, type Message, type MessageReaction, type PartialMessage,
  type PartialMessageReaction, type PartialUser, type User,
} from "discord.js";
import { Access, locate } from "./access.ts";
import { addressed, messageInfo, messageLink } from "./discord-data.ts";
import { type Route } from "./event-schema.ts";
import { Events } from "./events.ts";
import { Interactions } from "./interactions.ts";
import { DAY, Store } from "./store.ts";
import { Denied, type Log } from "./util.ts";

export class Gateway {
  private active = new Set<Promise<void>>();
  private stopped = false;
  constructor(private access: Access, private store: Store, private events: Events,
    private interactions: Interactions, private log: Log) {}
  bind() {
    const client = this.access.client;
    const interactionChannels = new Map<string, unknown>();
    client.on("raw", (packet: unknown) => {
      if (!packet || typeof packet !== "object") return;
      const { t, d } = packet as { t?: unknown; d?: {
        id?: unknown; type?: unknown; data?: { type?: unknown }; channel?: unknown;
      } };
      if (t !== "INTERACTION_CREATE" || d?.type !== InteractionType.ApplicationCommand ||
          d.data?.type !== ApplicationCommandType.ChatInput || typeof d.id !== "string") return;
      interactionChannels.set(d.id, d.channel);
      if (interactionChannels.size > 256) interactionChannels.delete(interactionChannels.keys().next().value!);
    });
    client.on(DiscordEvents.MessageCreate, (m) => this.run(() => this.message(m, false)));
    client.on(DiscordEvents.MessageUpdate, (old, m) => {
      // Unfurls, pins, and other metadata updates can repeat the same edit timestamp.
      if (!old.partial && old.editedTimestamp === m.editedTimestamp) return;
      this.run(() => this.message(m, true));
    });
    client.on(DiscordEvents.MessageDelete, (m) => this.run(() => this.deleted(m)));
    client.on(DiscordEvents.MessageBulkDelete, (messages) => this.run(async () => {
      for (const m of messages.values()) await this.deleted(m);
    }));
    client.on(DiscordEvents.MessageReactionAdd, (reaction, user, details) =>
      this.run(() => this.reaction(reaction, user, details.burst, true)));
    client.on(DiscordEvents.MessageReactionRemove, (reaction, user, details) =>
      this.run(() => this.reaction(reaction, user, details.burst, false)));
    client.on(DiscordEvents.InteractionCreate, (i) => {
      const rawChannel = interactionChannels.get(i.id);
      interactionChannels.delete(i.id);
      if (i.isChatInputCommand()) this.run(() => this.interactions.accept(i, rawChannel), 96);
    });
  }
  private run(work: () => Promise<void>, limit = 64) {
    if (this.stopped) return;
    if (this.active.size >= limit) { this.log("warn", "discord_intake_busy"); return; }
    const task = Promise.resolve().then(work).catch((e) => {
      if (!(e instanceof Denied)) this.log("warn", "discord_event_failed");
    }).finally(() => this.active.delete(task));
    this.active.add(task);
  }
  async stop() {
    this.stopped = true;
    await Promise.allSettled([...this.active]);
  }
  async message(raw: Message | PartialMessage, update: boolean) {
    if (raw.author && (raw.author.bot || !this.access.user(raw.author.id))) return;
    // Partials are fetched only from locations covered by policy.
    const initial = await this.access.channel(raw.channelId, raw.author?.id);
    if (this.access.mode(initial) === "off") return;
    const m = raw.partial ? await raw.fetch() : raw;
    if (m.author.bot || !this.access.user(m.author.id) || m.webhookId || m.system) return;
    if (update && !m.editedTimestamp) return;
    const c = await this.access.channel(m.channelId, m.author.id);
    const directed = await addressed(m, this.access.client.user?.id);
    if (!this.access.eligibleMode(c, directed)) return;
    const route: Route = { ...locate(c), userId: m.author.id, addressed: directed };
    this.store.db.run("INSERT OR REPLACE INTO observed VALUES (?,?,?)",
      [m.id, JSON.stringify(route), Date.now() + 7 * DAY]);
    const ts = update ? m.editedTimestamp! : m.createdTimestamp;
    this.events.emit(update ? "discord.message.updated" : "discord.message.created", route, {
      ...locate(c), user: { id: m.author.id, username: m.author.username }, message: messageInfo(m),
    }, ts, update ? `${m.id}:${ts}` : m.id);
  }
  async deleted(m: Message | PartialMessage) {
    const saved = this.store.db.query<{ route: string }, [string, number]>(
      "SELECT route FROM observed WHERE id=? AND expires>?").get(m.id, Date.now());
    if (!saved) return; // Discord supplies neither author nor deleter for an uncached deletion.
    const route: Route = JSON.parse(saved.route);
    this.store.db.run("DELETE FROM observed WHERE id=?", [m.id]);
    if (route.channelId !== m.channelId || route.guildId !== m.guildId || !this.access.user(route.userId)) return;
    const c = await this.access.channel(m.channelId, route.userId);
    if (!this.access.eligibleMode(c, route.addressed)) return;
    const link = messageLink(m.channelId, m.id, m.guildId);
    this.events.emit("discord.message.deleted", route, {
      ...locate(c), user: { id: route.userId, username: m.author?.id === route.userId ? m.author.username : null },
      message: { id: m.id, url: link },
    }, Date.now(), m.id);
  }
  async reaction(r: MessageReaction | PartialMessageReaction, u: User | PartialUser, burst: boolean, added: boolean) {
    if (u.id === this.access.client.user?.id || !this.access.user(u.id) || u.bot) return;
    const c = await this.access.channel(r.message.channelId, u.id);
    if (this.access.mode(c) === "off") return;
    // A removed last reaction may no longer exist on the message; don't fetch the reaction itself.
    const m = r.message.partial ? await r.message.fetch() : r.message;
    if (!this.access.messageAuthor(m.author.id, m.author.bot, !!m.webhookId)) return;
    const directed = await addressed(m, this.access.client.user?.id);
    if (!this.access.eligibleMode(c, directed)) return;
    const route: Route = { ...locate(c), userId: u.id, addressed: directed, targetAuthorId: m.author.id };
    this.events.emit(added ? "discord.reaction.added" : "discord.reaction.removed", route, {
      ...locate(c), user: { id: u.id, username: u.username ?? null },
      message: { id: m.id, url: messageLink(m.channelId, m.id, m.guildId) },
      emoji: { id: r.emoji.id, name: r.emoji.name, animated: r.emoji.animated ?? false }, burst,
    }, Date.now());
  }
}
