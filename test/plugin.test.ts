import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packagePlugin } from "../scripts/package-plugin.ts";

test("packages portable manifest, Skills dependencies and registered ChatGPT app mapping without secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dotcordia-plugin-"));
  const out = join(dir, "plugin");
  try {
    const endpoint = "https://bridge.example/mcp";
    await packagePlugin(endpoint, out, "plugin_asdk_app_demo");
    expect(await Bun.file(join(out, "plugin.json")).json()).toMatchObject({
      name: "dotcordia", extensions: { "com.openai": { apps: "./.app.json" } },
    });
    expect(await Bun.file(join(out, ".app.json")).json()).toEqual({ apps: { dotcordia: { id: "plugin_asdk_app_demo" } } });
    expect((await Bun.file(join(out, "mcp.json")).json()).mcpServers).toEqual({
      dotcordia: { url: endpoint, type: "streamable-http" },
    });
    expect(await Bun.file(join(out, "skills/discord-conversation/agents/openai.yaml")).text()).toContain(endpoint);
    expect(await Bun.file(join(out, ".env")).exists()).toBe(false);
    await expect(packagePlugin(endpoint, out)).rejects.toThrow();
    await expect(packagePlugin("https://user:secret@bridge.example/mcp", join(dir, "broken"))).rejects.toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
