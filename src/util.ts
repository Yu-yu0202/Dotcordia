import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: object, public status?: 400 | 404) {
    super(message);
  }
}
export class Denied extends Error {
  constructor() { super("Outside the configured Discord access policy or missing Discord permissions."); }
}
export class ToolError extends Error {}
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function equal(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export const jsonSchema = (s: z.ZodType) => z.toJSONSchema(s, { target: "draft-2020-12", io: "input" });
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new RpcError(-32602, "Invalid parameters", {
    fields: result.error.issues.slice(0, 10).map((issue) => issue.path.join(".")),
  });
  return result.data;
}
export type Log = (level: "debug" | "info" | "warn" | "error", event: string, fields?: object) => void;
export function logger(minimum: Parameters<Log>[0]): Log {
  const levels = ["debug", "info", "warn", "error"];
  return (level, event, fields) => {
    if (levels.indexOf(level) >= levels.indexOf(minimum)) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }));
    }
  };
}

// Serializes operations for one key, without holding a SQLite transaction across await.
export class Serial {
  private pending = new Map<string, Promise<unknown>>();
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    this.pending.set(key, next);
    return next.finally(() => {
      if (this.pending.get(key) === next) this.pending.delete(key);
    });
  }
}
