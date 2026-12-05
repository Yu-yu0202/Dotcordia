import { z } from "zod";

export const id = z.string().regex(/^[1-9][0-9]{16,19}$/).describe("Discord snowflake as a string");
export const mode = z.enum(["all", "mentions", "off"]);
export const httpsUrl = z.url({ protocol: /^https$/ }).refine((s) => {
  const u = new URL(s);
  return !u.username && !u.password && !u.hash;
}, "Expected a credential-free HTTPS URL");
const guild = z.strictObject({
  channels: z.record(id, mode).default({}),
  categories: z.array(id).default([]),
  manageChannels: z.boolean().default(false),
  manageCommands: z.boolean().default(false),
});
export const policySchema = z.strictObject({
  owner: id,
  users: z.array(id).default([]),
  channelAdmins: z.array(id).default([]),
  dm: z.boolean().default(false),
  dmMode: mode.default("all"),
  inheritThreads: z.boolean().default(true),
  manageGlobalCommands: z.boolean().default(false),
  guilds: z.record(id, guild).default({}),
});
export type PolicyConfig = z.infer<typeof policySchema>;

const settings = z.object({
  DISCORD_BOT_TOKEN: z.string().min(1),
  MCP_PUBLIC_URL: httpsUrl.refine((s) => new URL(s).pathname === "/mcp" && !new URL(s).search),
  OAUTH_ISSUER: httpsUrl,
  OAUTH_JWKS_URL: httpsUrl,
  OAUTH_SUBJECT: z.string().min(1).max(512),
  OAUTH_SCOPE: z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/).default("discord:bridge"),
  ACCESS_EPOCH: z.string().min(1).max(100).default("1"),
  STATE_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/),
  LISTEN_ADDRESS: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_PATH: z.string().min(1).default("data/dotcordia.sqlite"),
  CONFIG_PATH: z.string().min(1).default("config.json"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  CALLBACK_HOSTS: z.string().default(""),
});
export type Settings = z.infer<typeof settings>;
export async function loadConfig() {
  const env = settings.parse(process.env);
  const policy = policySchema.parse(await Bun.file(env.CONFIG_PATH).json());
  return { env, policy };
}
