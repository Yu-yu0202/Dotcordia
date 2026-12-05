import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { Settings } from "./config.ts";
import { canonical, hash } from "./util.ts";

export interface Auth {
  challenge: string;
  metadata: object;
  scope?: string;
  verify(header: string | undefined): Promise<string | null>;
}
export function oauth(env: Settings, owner: string) {
  const resourceMetadata = new URL("/.well-known/oauth-protected-resource/mcp", env.MCP_PUBLIC_URL).href;
  const principal = `owner_${hash(canonical([env.OAUTH_ISSUER, env.OAUTH_SUBJECT, owner, env.ACCESS_EPOCH]))}`;
  const keys = createRemoteJWKSet(new URL(env.OAUTH_JWKS_URL), {
    timeoutDuration: 3000,
    [customFetch]: async (url, init) => {
      const res = await fetch(url, { ...init, redirect: "error" });
      if (!res.ok || !res.body) return res;
      // Only the operator-configured JWKS endpoint is contacted, not URLs in a token.
      const chunks: Uint8Array[] = [];
      const reader = res.body.getReader();
      let total = 0;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.length;
        if (total > 128 * 1024) { await reader.cancel(); throw new Error("JWKS too large"); }
        chunks.push(next.value);
      }
      return new Response(Buffer.concat(chunks), { status: res.status, headers: { "content-type": "application/json" } });
    },
  });
  const auth: Auth = {
    challenge: `Bearer resource_metadata="${resourceMetadata}", scope="${env.OAUTH_SCOPE}"`,
    scope: env.OAUTH_SCOPE,
    metadata: { resource: env.MCP_PUBLIC_URL, authorization_servers: [env.OAUTH_ISSUER], scopes_supported: [env.OAUTH_SCOPE] },
    async verify(header) {
      const token = /^Bearer ([^\s,]+)$/i.exec(header ?? "")?.[1];
      if (!token || token.length > 8192) return null;
      try {
        const { payload } = await jwtVerify(token, keys, {
          issuer: env.OAUTH_ISSUER, audience: env.MCP_PUBLIC_URL, subject: env.OAUTH_SUBJECT,
          requiredClaims: ["exp", "sub", "aud", "iss"],
          algorithms: ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"],
        });
        const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) :
          Array.isArray(payload.scp) ? payload.scp : typeof payload.scp === "string" ? payload.scp.split(/\s+/) : [];
        return scopes.includes(env.OAUTH_SCOPE) ? principal : null;
      } catch { return null; }
    },
  };
  return { auth, principal };
}
