import { cp, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { httpsUrl } from "../src/config.ts";

const source = resolve(import.meta.dir, "../plugin");
const appId = z.string().regex(/^plugin_asdk_app[_a-zA-Z0-9-]+$/);
export async function packagePlugin(rawUrl: string, out: string, mapping?: string) {
  const endpoint = new URL(httpsUrl.parse(rawUrl));
  if (endpoint.pathname !== "/mcp" || endpoint.search) throw new Error("Use the HTTPS /mcp endpoint, without a query string.");
  if (mapping) appId.parse(mapping);
  await mkdir(dirname(out), { recursive: true });
  await mkdir(out); // Never overwrite an existing package.
  const manifest = await Bun.file(join(source, "plugin.json")).json();
  const mcp = await Bun.file(join(source, "mcp.json")).json();
  mcp.mcpServers.dotcordia.url = endpoint.href;
  if (mapping) manifest.extensions["com.openai"].apps = "./.app.json";
  const save = (path: string, value: object) => Bun.write(join(out, path), JSON.stringify(value, null, 2) + "\n");
  await save("plugin.json", manifest);
  await save("mcp.json", mcp);
  if (mapping) await save(".app.json", { apps: { dotcordia: { id: mapping } } });
  await cp(join(source, "skills"), join(out, "skills"), { recursive: true });
  for (const skill of ["discord-conversation", "discord-workspace", "discord-notifications", "discord-commands"]) {
    const path = join(out, "skills", skill, "agents");
    await mkdir(path);
    await Bun.write(join(path, "openai.yaml"), `dependencies:
  tools:
    - type: "mcp"
      value: "dotcordia"
      description: "Use the owner's authorized Discord workspace"
      transport: "streamable_http"
      url: ${JSON.stringify(endpoint.href)}
`);
  }
}

if (import.meta.main) {
  const [url = process.env.MCP_PUBLIC_URL, out = "dist/dotcordia", mapping = process.env.CHATGPT_PLUGIN_ID] = process.argv.slice(2);
  try {
    if (!url) throw new Error("Set MCP_PUBLIC_URL or pass URL as the first argument.");
    await packagePlugin(url, out, mapping);
    console.log(`Plugin package: ${out}`);
  } catch {
    console.error("Unable to package. Check HTTPS /mcp URL, plugin_asdk_app… ID (optional), and use a new output directory.");
    process.exitCode = 1;
  }
}
