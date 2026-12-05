import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import ipaddr from "ipaddr.js";
import { Webhook } from "standardwebhooks";

export class CallbackError extends Error {
  constructor(public reason: string, public transient = false) { super(reason); }
}
export const MAX_EVENT_BYTES = 256 * 1024;
export type Post = (url: URL, headers: Record<string, string>, body: string, verify: boolean, signal?: AbortSignal) =>
  Promise<{ status: number; body?: string; retryAfter?: string }>;

export function publicAddress(address: string): boolean {
  try {
    const ip = ipaddr.process(address);
    if (ip.range() !== "unicast") return false;
    if (ip.kind() === "ipv4") {
      const v4 = ip as ipaddr.IPv4;
      return !["192.0.0.0/24", "192.88.99.0/24"].some((cidr) => v4.match(ipaddr.IPv4.parseCIDR(cidr)));
    }
    const v6 = ip as ipaddr.IPv6;
    return v6.match(ipaddr.IPv6.parseCIDR("2000::/3")) &&
      !["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"].some((cidr) => v6.match(ipaddr.IPv6.parseCIDR(cidr)));
  } catch { return false; }
}

export function callbackUrl(raw: string, hosts: readonly string[]): URL {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || raw.includes("#") || u.port ||
        !/^[a-z0-9.-]+\.[a-z0-9-]+$/i.test(u.hostname) || ipaddr.isValid(u.hostname) ||
        (hosts.length > 0 && !hosts.includes(u.hostname))) throw new Error();
    return u;
  } catch { throw new CallbackError("invalid_callback_url"); }
}

export const safePost: Post = async (url, headers, body, verify, external) => {
  const signal = external
    ? AbortSignal.any([external, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000);
  // No URL-controlled proxy, redirects, connection reuse, or second hostname lookup.
  const addresses = await new Promise<Awaited<ReturnType<typeof lookup>>[]>((resolve, reject) => {
    const abort = () => reject(new CallbackError("timeout", true));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    lookup(url.hostname, { all: true }).then(resolve, () => reject(new CallbackError("connection_refused", true)))
      .finally(() => signal.removeEventListener("abort", abort));
  });
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
    throw new CallbackError("non_public_destination");
  }
  // Prefer IPv4 on typical self-hosted networks; use IPv6 if it is the only family.
  const address = (addresses.find((a) => a.family === 4) ?? addresses[0])!.address;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const req = request({
      hostname: address, port: 443, servername: url.hostname,
      checkServerIdentity: (_name, cert) => checkServerIdentity(url.hostname, cert),
      rejectUnauthorized: true, agent: false, method: "POST",
      path: url.pathname + url.search, signal, maxHeaderSize: 16 * 1024,
      headers: { ...headers, host: url.host, "content-length": String(Buffer.byteLength(body)) },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (!verify || status < 200 || status >= 300) {
        resolve({ status, retryAfter: res.headers["retry-after"] });
        res.destroy();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) {
          reject(new CallbackError("challenge_failed"));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", () => reject(new CallbackError(signal.aborted ? "timeout" : "challenge_failed", signal.aborted)));
      res.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      const tls = /TLS|CERT|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(error.code ?? "");
      reject(new CallbackError(signal.aborted ? "timeout" : tls ? "tls_error" : "connection_refused", !tls));
    });
    req.end(body);
  });
};

export function signedHeaders(id: string, subscription: string, body: string, secrets: string[], now: number) {
  const date = new Date(now);
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(Math.floor(now / 1000)),
    "webhook-signature": secrets.map((secret) => new Webhook(secret).sign(id, date, body)).join(" "),
    "x-mcp-subscription-id": subscription,
  };
}
