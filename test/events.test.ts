import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Webhook } from "standardwebhooks";
import { Events } from "../src/events.ts";
import { callbackUrl, publicAddress, safePost, type Post } from "../src/webhook.ts";
import { channelId, eventAccess, human, log, messageCreated, other, owner, route, secret, store, url } from "./fixtures.ts";

const type = "discord.message.created";
const params = { name: type, arguments: { channelId, userId: human }, delivery: { mode: "webhook", url, secret }, cursor: null };
const answer: Post = async (_, h, body) => {
  const msg = new Webhook(secret).verify(body, h) as { type?: string; challenge?: string };
  return msg.type === "verification" ? { status: 200, body: JSON.stringify({ challenge: msg.challenge }) } : { status: 204 };
};

describe("MCP Events", () => {
  test("verifies callback, deduplicates/reorders identity, refreshes TTL, rotates secret, and removes subscription", async () => {
    const db = store();
    let now = Date.now();
    const replacement = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    const received: string[] = [];
    let verification = 0;
    const events = new Events(db, eventAccess, [], log, async (u, h, body, verify) => {
      if (verify) { verification++; return answer(u, h, body, verify); }
      received.push(h["webhook-signature"]!);
      const expected = new Webhook(replacement).sign(h["webhook-id"]!, new Date(Number(h["webhook-timestamp"]) * 1000), body);
      expect(h["webhook-signature"]?.split(" ")).toContain(expected);
      if (received.length === 1) new Webhook(secret).verify(body, h);
      return { status: 204 };
    }, () => now);
    const first = await events.subscribe(owner, { ...params, ttlMs: 500 });
    expect(Date.parse(first.refreshBefore) - now).toBe(60_000);
    now += 6000;
    const next = await events.subscribe(owner, { ...params, cursor: "lost", ttlMs: null,
      arguments: { userId: human, channelId }, delivery: { ...params.delivery, secret: replacement } });
    expect(next).toMatchObject({ id: first.id, cursor: null, truncated: true });
    expect(verification).toBe(1);
    expect(events.status().subscriptions).toBe(1);
    expect(events.emit(type, { ...route, userId: other }, messageCreated, now, "filtered")).toBe(0);
    expect(events.emit(type, route, messageCreated, now, "dup")).toBe(1);
    expect(events.emit(type, route, messageCreated, now, "dup")).toBe(0);
    await events.tick();
    expect(received[0]?.split(" ")).toHaveLength(2);
    now += 301_000;
    events.emit(type, route, messageCreated, now, "after-window");
    await events.tick();
    expect(received[1]?.split(" ")).toHaveLength(1);
    const stop = { name: type, arguments: params.arguments, delivery: { mode: "webhook", url } };
    expect(await events.unsubscribe(other, stop)).toEqual({});
    expect(events.status().subscriptions).toBe(1);
    await events.unsubscribe(owner, stop);
    await events.unsubscribe(owner, stop);
    expect(events.status().subscriptions).toBe(0);
    db.db.close();
  });

  test("rejects wrong echo and invalid signing keys before enabling a subscription", async () => {
    const db = store();
    const events = new Events(db, eventAccess, [], log, async () => ({ status: 200, body: '{"challenge":"wrong"}' }));
    await expect(events.subscribe(owner, params)).rejects.toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
    await expect(events.subscribe(owner, { ...params, delivery: { ...params.delivery, secret: "whsec_AAAA" } }))
      .rejects.toMatchObject({ code: -32602 });
    expect(events.status().subscriptions).toBe(0);
    db.db.close();
  });

  test("preserves body, signing identity and pending deliveries across restart; retries temporary failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dotcordia-events-"));
    const path = join(dir, "state.sqlite");
    let db = store(path);
    let now = Date.now();
    const deliveries: [Record<string, string>, string][] = [];
    const post: Post = async (u, headers, body, verify) => {
      if (verify) return answer(u, headers, body, verify);
      new Webhook(secret).verify(body, headers);
      deliveries.push([headers, body]);
      return { status: deliveries.length === 1 ? 503 : 204 };
    };
    try {
      let events = new Events(db, eventAccess, [], log, post, () => now);
      const s = await events.subscribe(owner, params);
      events.emit(type, route, messageCreated, now, "stable");
      await events.tick();
      expect(events.status().queued).toBe(1);
      db.db.close();
      db = store(path);
      events = new Events(db, eventAccess, [], log, post, () => now);
      expect(events.status()).toMatchObject({ queued: 1, subscriptions: 1 });
      await events.tick();
      expect(deliveries).toHaveLength(1);
      now += 2000;
      await events.tick();
      expect(events.status().queued).toBe(0);
      expect(deliveries[0]?.[1]).toBe(deliveries[1]?.[1]);
      const eventId = JSON.parse(deliveries[0]![1]).eventId;
      expect(deliveries[0]?.[0]["webhook-id"]).toBe(eventId);
      expect(deliveries[1]?.[0]["webhook-id"]).toBe(eventId);
      expect(deliveries[1]?.[0]["x-mcp-subscription-id"]).toBe(s.id);
      expect(deliveries[1]?.[0]["webhook-signature"]).not.toBe(deliveries[0]?.[0]["webhook-signature"]);
    } finally { db.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("does not retry 413, removes on 410, and stops delivery after policy revocation or expiry", async () => {
    const db = store();
    let now = Date.now();
    let status = 413;
    let allowed = true;
    let deliveries = 0;
    const events = new Events(db, { ...eventAccess, eligible: async () => allowed }, [], log,
      async (u, h, b, verify) => {
        if (verify) return answer(u, h, b, verify);
        deliveries++;
        return { status };
      }, () => now);
    await events.subscribe(owner, params);
    events.emit(type, route, messageCreated, now, "huge");
    await events.tick();
    expect(events.status()).toMatchObject({ subscriptions: 1, queued: 0, failed24h: 1 });
    allowed = false;
    events.emit(type, route, messageCreated, now, "revoked");
    await events.tick();
    expect(deliveries).toBe(1);
    allowed = true;
    await events.subscribe(owner, { ...params, ttlMs: 60_000 });
    events.emit(type, route, messageCreated, now, "expire");
    now += 60_001;
    await events.tick();
    db.prune(now);
    expect(events.status()).toMatchObject({ subscriptions: 0, queued: 0 });
    now = Date.now();
    await events.subscribe(owner, params);
    status = 410;
    events.emit(type, route, messageCreated, now, "gone");
    await events.tick();
    expect(events.status()).toMatchObject({ subscriptions: 0, queued: 0 });
    expect(deliveries).toBe(2);
    db.db.close();
  });

  test("caps the complete wire event and never queues oversized content", async () => {
    const db = store();
    const events = new Events(db, eventAccess, [], log, answer);
    await events.subscribe(owner, params);
    const size = "語".repeat(100_000);
    expect(events.emit(type, route, { ...messageCreated, message: { ...messageCreated.message, content: size } }, Date.now())).toBe(0);
    expect(events.status().queued).toBe(0);
    db.db.close();
  });

  test("a delayed 410 cannot delete a subscription refreshed during delivery", async () => {
    const db = store();
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    let complete!: (status: { status: number }) => void;
    const response = new Promise<{ status: number }>((resolve) => { complete = resolve; });
    const events = new Events(db, eventAccess, [], log, async (u, h, b, verify) => {
      if (verify) return answer(u, h, b, verify);
      began();
      return response;
    });
    const initial = await events.subscribe(owner, params);
    events.emit(type, route, messageCreated, Date.now(), "old-410");
    const delivery = events.tick();
    await started;
    const renewed = await events.subscribe(owner, { ...params,
      delivery: { ...params.delivery, secret: `whsec_${Buffer.alloc(32, 8).toString("base64")}` } });
    complete({ status: 410 });
    await delivery;
    expect(renewed.id).toBe(initial.id);
    expect(events.status()).toMatchObject({ subscriptions: 1, queued: 1 });
    db.db.close();
  });
});

test("callback targets require HTTPS and public destinations at connection time", async () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "172.16.0.1",
    "192.168.0.1", "192.0.0.42", "198.18.1.1", "::1", "::ffff:127.0.0.1",
    "64:ff9b::a00:1", "2001:db8::1", "2002:a00:1::", "3fff::1", "fc00::1"]) expect(publicAddress(address)).toBe(false);
  expect(publicAddress("8.8.8.8")).toBe(true);
  expect(publicAddress("2606:4700:4700::1111")).toBe(true);
  for (const raw of ["http://callbacks.example.com", "https://127.0.0.1/", "https://u@callbacks.example.com/",
    "https://callbacks.example.com:444/", "https://callbacks.example.com/#"]) expect(() => callbackUrl(raw, [])).toThrow();
  expect(() => callbackUrl(url, ["elsewhere.example.com"])).toThrow();
  // socket dial must not occur for a non-public result, even if a trusted caller bypassed URL registration.
  await expect(safePost(new URL("https://127.0.0.1"), {}, "{}", false)).rejects.toMatchObject({ reason: "non_public_destination" });
});
