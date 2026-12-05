import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { canonical, hash, ToolError } from "./util.ts";

export const DAY = 86_400_000;
export class Store {
  readonly db: Database;
  constructor(path: string, private key: Buffer) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, filters TEXT NOT NULL,
        endpoint TEXT NOT NULL, secret TEXT NOT NULL, previous TEXT, rotate_until INTEGER,
        expires INTEGER NOT NULL, revision TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS subscriptions_event ON subscriptions(name, expires);
      CREATE TABLE IF NOT EXISTS verified (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (
        subscription TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, body TEXT NOT NULL, route TEXT NOT NULL, expires INTEGER NOT NULL,
        due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(subscription, event_id)
      );
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(due);
      CREATE TABLE IF NOT EXISTS deliveries (
        subscription TEXT NOT NULL, event_id TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(subscription, event_id)
      );
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS observed (id TEXT PRIMARY KEY, route TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_modes (id TEXT PRIMARY KEY, mode TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS created_channels (id TEXT PRIMARY KEY, guild TEXT NOT NULL, category TEXT);
      CREATE TABLE IF NOT EXISTS commands (
        scope TEXT NOT NULL, name TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(scope, name)
      );
      CREATE TABLE IF NOT EXISTS command_sync (scope TEXT PRIMARY KEY, synced INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS interactions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, route TEXT NOT NULL, token TEXT NOT NULL, application TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS writes (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT, expires INTEGER NOT NULL
      );
    `);
  }
  seal(label: string, text: string) {
    const nonce = randomBytes(12);
    const enc = createCipheriv("aes-256-gcm", this.key, nonce);
    enc.setAAD(Buffer.from(label));
    return Buffer.concat([nonce, enc.update(text, "utf8"), enc.final(), enc.getAuthTag()]).toString("base64");
  }
  open(label: string, text: string) {
    const data = Buffer.from(text, "base64");
    const dec = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12));
    dec.setAAD(Buffer.from(label));
    dec.setAuthTag(data.subarray(-16));
    return Buffer.concat([dec.update(data.subarray(12, -16)), dec.final()]).toString("utf8");
  }
  async once<T>(owner: string, tool: string, key: string, args: object, work: () => Promise<T>): Promise<T> {
    const identity = hash(canonical([owner, tool, key]));
    const fingerprint = hash(canonical(args));
    const now = Date.now();
    this.db.run("DELETE FROM writes WHERE id=? AND expires<=?", [identity, now]);
    const claimed = this.db.run("INSERT OR IGNORE INTO writes VALUES (?,?,NULL,?)", [identity, fingerprint, now + DAY]);
    if (!claimed.changes) {
      const old = this.db.query<{ fingerprint: string; result: string | null }, [string]>(
        "SELECT fingerprint,result FROM writes WHERE id=?").get(identity)!;
      if (old.fingerprint !== fingerprint) throw new ToolError("Idempotency key already used with different arguments.");
      if (old.result === null) throw new ToolError("This write is in progress or its result is uncertain. Check Discord before retrying; it will not be sent again with this key.");
      return JSON.parse(old.result) as T;
    }
    // Leave the reservation on failures too: Discord may have accepted the write.
    const result = await work();
    this.db.run("UPDATE writes SET result=? WHERE id=?", [JSON.stringify(result), identity]);
    return result;
  }
  prune(now = Date.now()) {
    this.db.transaction(() => {
      for (const table of ["subscriptions", "verified", "outbox", "seen", "observed", "interactions", "writes"]) {
        this.db.run(`DELETE FROM ${table} WHERE expires<=?`, [now]);
      }
      this.db.run("UPDATE subscriptions SET previous=NULL,rotate_until=NULL WHERE rotate_until<=?", [now]);
      this.db.run("DELETE FROM deliveries WHERE at<=?", [now - DAY]);
    })();
  }
}
