import { randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { z } from "zod";
import { Events } from "../src/events.ts";
import type { Route } from "../src/event-schema.ts";
import { mcpApp, MODERN } from "../src/mcp.ts";
import { Store } from "../src/store.ts";
import { Tools } from "../src/tools.ts";

// Dev-only process: sends to its own ephemeral loopback fixture, never to a
// user-provided URL. No production credentials, DB, or dev injection HTTP route.
const secret = `whsec_${randomBytes(32).toString("base64")}`;
const token = randomBytes(24).toString("base64url");
const signer = new Webhook(secret);
let observed: { eventId: string; data: { channelId: string; message: { id: string } } } | undefined;
const receiver = Bun.serve({
  hostname: "127.0.0.1", port: 0, maxRequestBodySize: 256 * 1024,
  async fetch(req) {
    try {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/callback") return new Response(null, { status: 404 });
      const data = signer.verify(await req.text(), Object.fromEntries(req.headers)) as {
        type?: string; challenge?: string; eventId: string; data: { channelId: string; message: { id: string } };
      };
      if (data.type === "verification") {
        console.log("Signed callback verification accepted.");
        return Response.json({ challenge: data.challenge });
      }
      observed = data;
      console.log("Signed event delivered:", JSON.stringify(data));
      return new Response(null, { status: 204 });
    } catch { return new Response(null, { status: 400 }); }
  },
});
const db = new Store(":memory:", randomBytes(32));
const owner = "fixture";
const events = new Events(db, {
  current: (p) => p === owner, filter: async () => {}, eligible: async () => true,
}, ["demo.example"], () => {}, async (_url, headers, body, verification) => {
  const res = await fetch(new URL("/callback", receiver.url), { method: "POST", headers, body, redirect: "error",
    signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: verification ? await res.text() : undefined };
});
const tools = new Tools(() => {});
const reply = z.strictObject({ channelId: z.string(), messageId: z.string(), text: z.string() });
tools.add("discord_reply", "Fixture Discord reply", "Print a simulated Discord reply instead of using Discord.", reply, reply, async (a) => a);
const app = mcpApp({ publicUrl: "https://demo.example/mcp", tools, events, ready: () => true, log: () => {},
  auth: { metadata: {}, challenge: "Bearer", verify: async (header) => header === `Bearer ${token}` ? owner : null } });
const call = async (method: string, params: Record<string, unknown> = {}) => {
  const res = await app.request("/mcp", { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "mcp-protocol-version": MODERN,
      "mcp-method": method, ...(typeof params.name === "string" && method === "tools/call" ? { "mcp-name": params.name } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {},
    } } }),
  });
  const response = await res.json();
  if (!res.ok || response.error || response.result?.isError) throw new Error(`Demo failed at ${method}`);
  return response.result;
};
try {
  await call("server/discover");
  const channelId = "111111111111111111", author = "222222222222222222", messageId = "333333333333333333";
  const loc = { channelId, guildId: null, threadId: null, parentId: null };
  const route: Route = { ...loc, addressed: true, userId: author };
  const subscription = {
    name: "discord.message.created", arguments: { channelId }, delivery: { mode: "webhook", url: "https://demo.example/callback" },
  };
  await call("events/subscribe", { ...subscription, delivery: { ...subscription.delivery, secret } });
  const user = { id: author, username: "demo" };
  const now = Date.now();
  events.emit("discord.message.created", route, {
    ...loc, user, message: {
      id: messageId, url: `https://discord.com/channels/@me/${channelId}/${messageId}`,
      author: user, content: (process.argv[2] ?? "Hello, Dots!").slice(0, 2000),
      attachments: [], replyTo: null, mentionedUserIds: [], mentionedRoleIds: [], mentionsEveryone: false,
      createdAt: new Date(now).toISOString(), editedAt: null,
    },
  }, now);
  await events.tick();
  if (!observed) throw new Error("No signed event accepted");
  const result = await call("tools/call", { name: "discord_reply", arguments: {
    channelId: observed.data.channelId, messageId: observed.data.message.id, text: "Hello from the simulated Dots client!",
  } });
  console.log("Simulated Discord reply:", result.structuredContent);
  await call("events/unsubscribe", subscription);
} finally {
  db.db.close();
  await receiver.stop(true);
}
