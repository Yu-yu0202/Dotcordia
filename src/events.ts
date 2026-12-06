import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { catalog, eventNames, filterSchema, matches, payloadSchemas, type EventName, type Filters, type Payload, type Route } from "./event-schema.ts";
import { DAY, Store } from "./store.ts";
import { CallbackError, MAX_EVENT_BYTES, callbackUrl, safePost, signedHeaders, type Post } from "./webhook.ts";
import { canonical, Denied, equal, hash, parse, RpcError, Serial, type Log } from "./util.ts";

const secretSchema = z.string().regex(/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/).refine((secret) => {
  const encoded = secret.slice(6);
  const bytes = Buffer.from(encoded, "base64");
  const padded = bytes.toString("base64");
  return bytes.length >= 24 && bytes.length <= 64 && (encoded === padded || encoded === padded.replace(/=+$/, ""));
});
const delivery = z.strictObject({ mode: z.literal("webhook"), url: z.string().max(2048) });
const identity = z.strictObject({ name: z.enum(eventNames), arguments: filterSchema.default({}) });
const subscribe = identity.extend({
  delivery: delivery.extend({ secret: secretSchema }),
  cursor: z.string().max(2048).nullable().optional(),
  ttlMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});
const unsubscribe = identity.extend({ delivery });
const rotationMs = 5 * 60_000;
const maxAge = 60 * 60_000;
const maxQueue = 5_000;
const maxSubscriptions = 200;
type Subscription = {
  id: string; owner: string; name: EventName; filters: string; endpoint: string;
  secret: string; previous: string | null; rotate_until: number | null; expires: number; revision: string;
};
type Delivery = { subscription: string; event_id: string; body: string; route: string; expires: number; attempts: number };
export interface EventAccess {
  filter(owner: string, filters: Filters, name?: EventName): Promise<void>;
  eligible(owner: string, route: Route, name: EventName): Promise<boolean>;
  current(owner: string): boolean;
}

export class Events {
  private locks = new Serial();
  private inflight = new Map<string, AbortController>();
  private running?: Promise<void>;
  constructor(private store: Store, private access: EventAccess, private hosts: string[], private log: Log,
    private post: Post = safePost, private now = Date.now) {}

  list() { return { events: catalog }; }
  private get(id: string) {
    return this.store.db.query<Subscription, [string]>("SELECT * FROM subscriptions WHERE id=?").get(id);
  }
  private url(raw: string) {
    try { return callbackUrl(raw, this.hosts); }
    catch (e) { throw this.callbackFailure(e); }
  }
  private callbackFailure(e: unknown) {
    return new RpcError(-32015, "Callback endpoint verification failed", {
      reason: e instanceof CallbackError ? e.reason : "challenge_failed",
    });
  }
  private async verify(owner: string, url: URL, sub: string, key: string) {
    const cacheId = hash(canonical([owner, url.href]));
    await this.locks.run(`verify:${cacheId}`, async () => {
      if (this.store.db.query("SELECT id FROM verified WHERE id=? AND expires>?").get(cacheId, this.now())) return;
      const challenge = randomBytes(32).toString("base64url");
      const body = JSON.stringify({ type: "verification", challenge });
      try {
        const response = await this.post(url, signedHeaders(`msg_verification_${randomUUID()}`, sub, body, [key], this.now()), body, true);
        if (response.status < 200 || response.status >= 300) {
          throw new CallbackError(response.status >= 500 ? "http_5xx" : response.status >= 400 ? "http_4xx" : "challenge_failed");
        }
        const answer = z.object({ challenge: z.string() }).safeParse(JSON.parse(response.body ?? ""));
        if (!answer.success || !equal(answer.data.challenge, challenge)) throw new CallbackError("challenge_failed");
      } catch (e) { throw this.callbackFailure(e); }
      this.store.db.run("INSERT OR REPLACE INTO verified VALUES (?,?)", [cacheId, this.now() + rotationMs]);
    });
  }
  private subscriptionId(owner: string, url: URL, name: EventName, filters: Filters) {
    return `sub_${hash(canonical([owner, url.href, name, filters]))}`;
  }
  async subscribe(owner: string, params: unknown) {
    const p = parse(subscribe, params);
    const url = this.url(p.delivery.url);
    await this.access.filter(owner, p.arguments, p.name);
    const id = this.subscriptionId(owner, url, p.name, p.arguments);
    return this.locks.run(id, async () => {
      const count = () => this.store.db.query<{ n: number }, [number]>(
        "SELECT count(*) AS n FROM subscriptions WHERE expires>?").get(this.now())!.n;
      if (!this.get(id) && count() >= maxSubscriptions) throw new RpcError(-32000, "Subscription limit reached");
      const key = p.delivery.secret;
      await this.verify(owner, url, id, key);
      const now = this.now();
      const old = this.get(id);
      if ((!old || old.expires <= now) && count() >= maxSubscriptions) throw new RpcError(-32000, "Subscription limit reached");
      const expires = now + Math.min(DAY, Math.max(60_000, p.ttlMs ?? DAY));
      const active = old && old.expires > now ? old : null;
      const changed = active && this.store.open(`${id}:key`, active.secret) !== key;
      const previous = changed ? active.secret : active?.previous ?? null;
      const rotateUntil = changed ? now + rotationMs : active?.rotate_until ?? null;
      this.store.db.transaction(() => {
        if (!active) this.store.db.run("DELETE FROM subscriptions WHERE id=?", [id]);
        this.store.db.run(`INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET secret=excluded.secret,previous=excluded.previous,
          rotate_until=excluded.rotate_until,expires=excluded.expires,revision=excluded.revision`, [
          id, owner, p.name, canonical(p.arguments), this.store.seal(`${id}:url`, url.href),
          this.store.seal(`${id}:key`, key), previous, rotateUntil, expires, randomUUID(),
        ]);
      })();
      this.log("info", "subscription_active", { id, eventName: p.name });
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: p.cursor != null };
    });
  }
  async unsubscribe(owner: string, params: unknown) {
    const p = parse(unsubscribe, params);
    // Identity is bound to the authenticated principal; allow cleanup even if its resource ACL changed.
    let url: URL;
    try { url = callbackUrl(p.delivery.url, []); } catch (e) { throw this.callbackFailure(e); }
    const id = this.subscriptionId(owner, url, p.name, p.arguments);
    return this.locks.run(id, async () => {
      this.inflight.get(id)?.abort();
      this.store.db.run("DELETE FROM subscriptions WHERE id=? AND owner=?", [id, owner]);
      return {};
    });
  }
  emit<N extends EventName>(name: N, route: Route, data: Payload<N>, timestamp: number, source?: string, deadline?: number) {
    const now = this.now();
    const payload = payloadSchemas[name].parse(data);
    const eventId = `evt_${source ? hash(canonical([name, source])) : randomUUID()}`;
    const body = JSON.stringify({ eventId, name, timestamp: new Date(timestamp).toISOString(), data: payload, cursor: null });
    if (deadline !== undefined && deadline <= now) return 0;
    if (Buffer.byteLength(body) > MAX_EVENT_BYTES) {
      this.log("warn", "event_oversize", { eventName: name });
      return 0;
    }
    return this.store.db.transaction(() => {
      if (!this.store.db.run("INSERT OR IGNORE INTO seen VALUES (?,?)", [eventId, now + DAY]).changes) return 0;
      const subs = this.store.db.query<Subscription, [EventName, number]>(
        "SELECT * FROM subscriptions WHERE name=? AND expires>?").all(name, now)
        .filter((s) => this.access.current(s.owner) && matches(JSON.parse(s.filters), route));
      if (!subs.length) return 0;
      const remaining = maxQueue - this.store.db.query<{ n: number }, []>("SELECT count(*) AS n FROM outbox").get()!.n;
      if (subs.length > remaining) this.log("warn", "outbox_full", { eventName: name });
      let enqueued = 0;
      for (const s of subs.slice(0, Math.max(0, remaining))) {
        this.store.db.run("INSERT INTO outbox VALUES (?,?,?,?,?,?,0)", [
          s.id, eventId, this.store.seal(`${s.id}:${eventId}`, body), JSON.stringify(route), Math.min(deadline ?? Infinity, now + maxAge), now,
        ]);
        enqueued++;
      }
      return enqueued;
    })();
  }
  private finish(job: Delivery, status: string) {
    this.store.db.transaction(() => {
      this.store.db.run("DELETE FROM outbox WHERE subscription=? AND event_id=?", [job.subscription, job.event_id]);
      this.store.db.run("INSERT OR REPLACE INTO deliveries VALUES (?,?,?,?)", [job.subscription, job.event_id, status, this.now()]);
    })();
    this.log(status === "accepted" ? "debug" : "warn", "webhook_delivery", { id: job.subscription, eventId: job.event_id, status });
  }
  private async deliver(job: Delivery) {
    const { subscription: id, event_id: eventId } = job;
    const controller = new AbortController();
    this.inflight.set(id, controller);
    try {
      const first = this.get(id);
      if (!first || first.expires <= this.now() || job.expires <= this.now()) return;
      let outcome = "failed";
      let retry = false;
      let retryAfter: string | undefined;
      try {
        if (!this.access.current(first.owner) || !await this.access.eligible(first.owner, JSON.parse(job.route), first.name)) {
          if (!controller.signal.aborted) this.finish(job, "access_denied");
          return;
        }
        // Use the latest signing keys after any asynchronous authorization check.
        const s = this.get(id);
        const now = this.now();
        if (!s || s.expires <= now || job.expires <= now || controller.signal.aborted) return;
        const url = callbackUrl(this.store.open(`${id}:url`, s.endpoint), this.hosts);
        const body = this.store.open(`${id}:${eventId}`, job.body);
        const keys = [this.store.open(`${id}:key`, s.secret)];
        if (s.previous && (s.rotate_until ?? 0) > now) keys.push(this.store.open(`${id}:key`, s.previous));
        const deadline = AbortSignal.timeout(Math.max(1, Math.min(s.expires, job.expires) - now));
        const response = await this.post(url, signedHeaders(eventId, id, body, keys, now), body, false,
          AbortSignal.any([controller.signal, deadline]));
        if (controller.signal.aborted) return;
        if (response.status >= 200 && response.status < 300) return this.finish(job, "accepted");
        if (response.status === 410) {
          if (this.get(id)?.revision === s.revision) {
            this.store.db.transaction(() => {
              this.finish(job, "http_410");
              this.store.db.run("DELETE FROM subscriptions WHERE id=? AND revision=?", [id, s.revision]);
            })();
            return;
          }
          // This response refers to old subscription state; don't revoke the renewal.
          outcome = "stale_http_410";
          retry = true;
        } else {
          outcome = `http_${response.status}`;
          retry = [408, 425, 429].includes(response.status) || response.status >= 500;
          retryAfter = response.retryAfter;
        }
      } catch (e) {
        outcome = e instanceof CallbackError ? e.reason : e instanceof Denied ? "access_denied" : "internal_or_discord_error";
        retry = e instanceof CallbackError ? e.transient : !(e instanceof Denied);
      }
      if (controller.signal.aborted) return;
      const attempts = job.attempts + 1;
      const advised = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - this.now()) : 0;
      const delay = Math.max(Number.isFinite(advised) ? advised : 0, 2000 * 2 ** (attempts - 1));
      if (!retry || attempts >= 7 || this.now() + delay >= job.expires) return this.finish(job, outcome);
      this.store.db.run("UPDATE outbox SET attempts=?,due=? WHERE subscription=? AND event_id=?",
        [attempts, this.now() + delay, id, eventId]);
      this.log("warn", "webhook_retry", { id, eventId, attempts, status: outcome });
    } finally { this.inflight.delete(id); }
  }
  tick() {
    if (this.running) return this.running;
    const now = this.now();
    // One pending delivery per subscription per batch; different subscriptions run independently.
    const jobs = this.store.db.query<Delivery, [number, number, number]>(`
      SELECT subscription,event_id,body,route,expires,attempts FROM (
        SELECT o.*, rank() OVER (PARTITION BY subscription ORDER BY due,o.rowid) AS priority
        FROM outbox o JOIN subscriptions s ON o.subscription=s.id
        WHERE o.due<=? AND s.expires>? AND o.expires>?
      ) WHERE priority=1 ORDER BY due LIMIT 8`).all(now, now, now);
    this.running = Promise.allSettled(jobs.map((job) => this.deliver(job))).then((results) => {
      if (results.some((r) => r.status === "rejected")) this.log("error", "outbox_worker_error");
    }).finally(() => { this.running = undefined; });
    return this.running;
  }
  stop() {
    for (const c of this.inflight.values()) c.abort();
    return this.running;
  }
  status() {
    const count = (sql: string) => this.store.db.query<{ n: number }, [number]>(sql).get(this.now())!.n;
    return {
      subscriptions: count("SELECT count(*) n FROM subscriptions WHERE expires>?"),
      queued: count("SELECT count(*) n FROM outbox WHERE expires>?"),
      failed24h: count(`SELECT count(*) n FROM deliveries WHERE status!='accepted' AND at>?-${DAY}`),
    };
  }
}
