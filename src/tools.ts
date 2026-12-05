import { z } from "zod";
import { Denied, jsonSchema, RpcError, ToolError, type Log } from "./util.ts";

export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Tool = {
  name: string; title: string; description: string; inputSchema: object; outputSchema: object;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  _meta?: Record<string, unknown>;
};
export class Tools {
  readonly entries = new Map<string, { spec: Tool; run: (args: unknown, owner: string) => Promise<object> }>();
  constructor(private log: Log) {}
  add<I extends z.ZodType, O extends z.ZodType>(
    name: string, title: string, description: string, input: I, output: O,
    handler: (args: z.infer<I>, owner: string) => Promise<z.infer<O>>,
    options: { write?: boolean; destructive?: boolean; idempotent?: boolean;
      content?: (result: z.infer<O>) => Content[]; profile?: boolean } = {},
  ) {
    this.entries.set(name, {
      spec: {
        name, title, description, inputSchema: jsonSchema(input), outputSchema: jsonSchema(output),
        annotations: { readOnlyHint: !options.write, destructiveHint: !!options.destructive,
          idempotentHint: !options.write || !!options.idempotent, openWorldHint: false },
        ...(options.profile ? { _meta: { "openai/profile": true } } : {}),
      },
      run: async (args, owner) => {
        const inputResult = input.safeParse(args);
        if (!inputResult.success) {
          throw new ToolError(`Invalid input: ${inputResult.error.issues.slice(0, 8).map((i) => i.path.join(".") || "(root)").join(", ")}`);
        }
        const result = output.parse(await handler(inputResult.data, owner));
        return {
          structuredContent: result, isError: false,
          content: options.content?.(result) ?? [{ type: "text", text: JSON.stringify(result) }],
        };
      },
    });
  }
  list(scope?: string) {
    return [...this.entries.values()].map(({ spec }) => {
      if (!scope) return spec;
      const securitySchemes = [{ type: "oauth2", scopes: [scope] }];
      return { ...spec, securitySchemes, _meta: { ...spec._meta, securitySchemes } };
    });
  }
  async call(name: string, args: unknown, owner: string) {
    const entry = this.entries.get(name);
    if (!entry) throw new RpcError(-32602, "Unknown tool");
    try { return await entry.run(args, owner); }
    catch (e) {
      const userError = e instanceof Denied || e instanceof ToolError;
      if (!userError) this.log("warn", "tool_failed", { tool: name });
      return { content: [{ type: "text", text: userError ? e.message
        : "Discord or bridge operation failed. Check permissions, IDs and /status. For writes, inspect Discord before using a new idempotency key." }], isError: true };
    }
  }
}
