import { expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { oauth, type Auth } from "../src/auth.ts";
import type { Settings } from "../src/config.ts";
import { Events } from "../src/events.ts";
import { mcpApp, MODERN } from "../src/mcp.ts";
import { Tools } from "../src/tools.ts";
import { eventAccess, human, log, owner, store } from "./fixtures.ts";

test("MCP transport negotiates both eras, authenticates requests and validates mirrored headers", async () => {
  const auth: Auth = {
    challenge: 'Bearer resource_metadata="https://bridge.example/.well-known/oauth-protected-resource/mcp"',
    metadata: { resource: "https://bridge.example/mcp" }, scope: "discord:bridge",
    verify: async (header) => header === "Bearer test" ? owner : null,
  };
  const db = store();
  const tools = new Tools(log);
  tools.add("test_echo", "Echo", "A test-only tool.", z.strictObject({ value: z.string() }), z.strictObject({ value: z.string() }), async (a) => a);
  const app = mcpApp({ publicUrl: "https://bridge.example/mcp", auth, events: new Events(db, eventAccess, [], log), tools,
    ready: () => true, log });
  const headers = { "content-type": "application/json", authorization: "Bearer test" };
  const call = (method: string, params: object = {}, version = "", extra: Record<string, string> = {}) => app.request("/mcp", {
    method: "POST", headers: { ...headers, ...(version ? { "mcp-protocol-version": version, "mcp-method": method } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, ...(version ? { _meta: {
      "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {},
    } } : {}) } }),
  });
  const unauthorized = await call("ping", {}, "", { authorization: "bad" });
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("www-authenticate")).toContain("resource_metadata=");
  expect((await call("ping", {}, "", { origin: "https://untrusted.example" })).status).toBe(403);
  expect((await app.request("/.well-known/oauth-protected-resource/mcp")).status).toBe(200);
  expect((await app.request("/mcp", { headers })).status).toBe(405);
  const legacy = await (await call("initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" },
  })).json();
  expect(legacy.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { events: {} } });
  const modern = await (await call("server/discover", {}, MODERN)).json();
  expect(modern.result).toMatchObject({ supportedVersions: [MODERN], resultType: "complete", capabilities: { tools: {}, events: {} } });
  expect((await call("unknown", {}, MODERN)).status).toBe(404);
  const unsupported = await call("server/discover", {}, "1900-01-01");
  expect(unsupported.status).toBe(400);
  expect((await unsupported.json()).error).toMatchObject({ code: -32022, data: { requested: "1900-01-01" } });
  expect((await call("events/list", {}, MODERN, { "mcp-method": "ping" })).status).toBe(400);
  const definitions = (await (await call("events/list", {}, MODERN)).json()).result.events;
  expect(definitions).toHaveLength(6);
  expect(definitions[0].delivery).toEqual(["webhook"]);
  expect(definitions[0].payloadSchema.properties.message).toBeDefined();
  const bad = await call("tools/call", { name: "test_echo" }, MODERN, { "mcp-name": "other" });
  expect((await bad.json()).error.code).toBe(-32020);
  const ok = await call("tools/call", { name: "test_echo", arguments: { value: "hello" } }, MODERN, { "mcp-name": "test_echo" });
  expect((await ok.json()).result).toMatchObject({ structuredContent: { value: "hello" }, isError: false });
  expect((await call("tools/call", {}, "", { "content-type": "text/plain" })).status).toBe(415);
  expect((await app.request("/mcp", { method: "POST", headers, body: "x".repeat(3 * 1024 * 1024 + 1) })).status).toBe(413);
  db.db.close();
});

test("OAuth accepts only an appropriately scoped, unexpired signed JWT for the configured issuer, audience and owner", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test" };
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [jwk] }) });
  const env = {
    MCP_PUBLIC_URL: "https://bridge.example/mcp", OAUTH_ISSUER: "https://issuer.example/", OAUTH_JWKS_URL: jwks.url.href,
    OAUTH_SUBJECT: "trusted-user", OAUTH_SCOPE: "discord:bridge", ACCESS_EPOCH: "1",
  } as Settings; // Fixture bypasses the production HTTPS URL validator only for the local JWKS server.
  const { auth, principal } = oauth(env, human);
  const jwt = (overrides: { scope?: string; issuer?: string; audience?: string; subject?: string; expiry?: number } = {}) =>
    new SignJWT({ scope: overrides.scope ?? env.OAUTH_SCOPE })
      .setProtectedHeader({ alg: "ES256", kid: "test" }).setIssuer(overrides.issuer ?? env.OAUTH_ISSUER)
      .setAudience(overrides.audience ?? env.MCP_PUBLIC_URL).setSubject(overrides.subject ?? env.OAUTH_SUBJECT)
      .setExpirationTime(overrides.expiry ?? Math.floor(Date.now() / 1000) + 60).sign(privateKey);
  try {
    expect(await auth.verify(`Bearer ${await jwt()}`)).toBe(principal);
    for (const changes of [{ scope: "wrong" }, { issuer: "https://other.example" },
      { audience: "https://other.example/mcp" }, { subject: "different" }, { expiry: 1 }]) {
      expect(await auth.verify(`Bearer ${await jwt(changes)}`)).toBeNull();
    }
    expect(await auth.verify(`Bearer ${await jwt()}tampered`)).toBeNull();
    expect(oauth({ ...env, ACCESS_EPOCH: "2" }, human).principal).not.toBe(principal);
  } finally { await jwks.stop(true); }
});
