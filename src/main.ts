import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Client, Events as DiscordEvents, GatewayIntentBits, Options, Partials, Routes } from "discord.js";
import { Access } from "./access.ts";
import { oauth } from "./auth.ts";
import { Commands } from "./commands.ts";
import { loadConfig } from "./config.ts";
import { registerDiscordTools } from "./discord-tools.ts";
import { Events } from "./events.ts";
import { Gateway } from "./gateway.ts";
import { Interactions } from "./interactions.ts";
import { mcpApp } from "./mcp.ts";
import { Store } from "./store.ts";
import { Tools } from "./tools.ts";
import { logger } from "./util.ts";

async function main() {
  process.umask(0o077);
  const { env, policy } = await loadConfig();
  const log = logger(env.LOG_LEVEL);
  mkdirSync(dirname(env.DATABASE_PATH), { recursive: true, mode: 0o700 });
  const store = new Store(env.DATABASE_PATH, Buffer.from(env.STATE_KEY, "hex"));
  store.prune();
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessages, GatewayIntentBits.DirectMessageReactions, GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 50 }),
    sweepers: { ...Options.DefaultSweeperSettings, messages: { interval: 300, lifetime: 900 } },
    rest: { timeout: 10_000, retries: 0, rejectOnRateLimit: (data) => data.timeToReset > 8_000 },
  });
  const { auth, principal } = oauth(env, policy.owner);
  // Revoking/changing the configured authorization identity discards obsolete subscriptions and their queues.
  store.db.run("DELETE FROM subscriptions WHERE owner!=?", [principal]);
  store.db.run("DELETE FROM interactions WHERE owner!=?", [principal]);
  const access = new Access(policy, store, client, principal);
  const hosts = env.CALLBACK_HOSTS.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (hosts.some((host) => !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(host))) throw new Error("Invalid CALLBACK_HOSTS");
  const events = new Events(store, access, hosts, log);
  const commands = new Commands(store, policy.dm, (guildId, body) => {
    if (!client.isReady()) throw new Error("Discord not ready");
    return client.rest.put(guildId ? Routes.applicationGuildCommands(client.application.id, guildId) :
      Routes.applicationCommands(client.application.id), { body });
  });
  const interactions = new Interactions(store, client, access, commands, events);
  const gateway = new Gateway(access, store, events, interactions, log);
  gateway.bind();
  const tools = new Tools(log);
  registerDiscordTools(tools, access, store, commands, interactions);
  let stopping = false;
  const app = mcpApp({ publicUrl: env.MCP_PUBLIC_URL, auth, events, tools,
    ready: () => !stopping && client.isReady(), log });
  const server = Bun.serve({
    hostname: env.LISTEN_ADDRESS, port: env.PORT, fetch: app.fetch, idleTimeout: 30,
    maxRequestBodySize: 3 * 1024 * 1024,
  });
  let commandSync: Promise<void> | undefined;
  function reconcile(force = false) {
    if (stopping || !client.isReady() || commandSync) return;
    commandSync = (async () => {
      for (const guildId of [null, ...Object.keys(policy.guilds)]) {
        if (stopping) return;
        if (guildId && !client.guilds.cache.get(guildId)?.available) continue;
        if (!force && commands.status(guildId)) continue;
        try { await commands.sync(guildId, guildId ? policy.guilds[guildId]!.manageCommands : policy.manageGlobalCommands); }
        catch { log("warn", "command_sync_failed", { guildId }); }
      }
    })().finally(() => { commandSync = undefined; });
  }
  client.on(DiscordEvents.Error, () => log("warn", "discord_client_error"));
  client.on(DiscordEvents.ShardError, () => log("warn", "discord_shard_error"));
  client.once(DiscordEvents.ClientReady, () => { log("info", "discord_ready"); reconcile(true); });
  const queue = setInterval(() => {
    try { if (client.isReady()) void events.tick(); }
    catch { log("error", "outbox_tick_failed"); }
  }, 750);
  const maintenance = setInterval(() => {
    try { store.prune(); reconcile(); }
    catch { log("error", "maintenance_failed"); }
  }, 30_000);
  async function shutdown(exitCode: number) {
    if (stopping) return;
    stopping = true;
    log("info", "shutdown");
    clearInterval(queue);
    clearInterval(maintenance);
    const deadline = setTimeout(() => { log("warn", "shutdown_deadline"); process.exit(exitCode || 1); }, 25_000);
    await Promise.allSettled([server.stop(false), events.stop(), gateway.stop(), commandSync]);
    await client.destroy();
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    store.db.close();
    clearTimeout(deadline);
    process.exitCode = exitCode;
  }
  const stop = (code: number) => void shutdown(code).catch(() => { log("error", "shutdown_error"); process.exit(1); });
  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));
  log("info", "listening", { port: server.port });
  try { await client.login(env.DISCORD_BOT_TOKEN); }
  catch { log("error", "discord_login_failed"); stop(1); }
}
void main().catch((e) => {
  // Never log errors containing raw tokens, payloads, paths, callback URLs or headers.
  const fields = e && typeof e === "object" && "issues" in e && Array.isArray(e.issues)
    ? e.issues.map((issue: { path?: PropertyKey[] }) => issue.path?.map(String).join(".")).slice(0, 20) : undefined;
  console.error(JSON.stringify({ level: "error", event: "startup_failed", fields }));
  process.exit(1);
});
