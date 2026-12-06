import { ApplicationCommandOptionType, ApplicationCommandType, InteractionContextType, ApplicationIntegrationType } from "discord.js";
import { type CommandDefinition, commandDefinition } from "./event-schema.ts";
import { Store } from "./store.ts";
import { Serial, ToolError } from "./util.ts";

export const reserved = ["ask", "status", "help", "channel"];
export const ask = (guildId: string | null): CommandDefinition => ({
  name: "ask", description: "Ask Dots a question", guildId, purpose: "Answer the user's prompt in the private interaction.",
  options: [{ type: "string", name: "prompt", description: "Your request for Dots", required: true }],
});
const optionTypes = {
  string: ApplicationCommandOptionType.String, integer: ApplicationCommandOptionType.Integer,
  number: ApplicationCommandOptionType.Number, boolean: ApplicationCommandOptionType.Boolean,
};
export function scopeId(guildId: string | null) { return guildId ?? "global"; }
export class Commands {
  private serial = new Serial();
  constructor(private store: Store, private dm: boolean,
    private replace: (guildId: string | null, definitions: object[]) => Promise<unknown>) {}
  list(guildId: string | null): CommandDefinition[] {
    return this.store.db.query<{ definition: string }, [string]>("SELECT definition FROM commands WHERE scope=? ORDER BY name")
      .all(scopeId(guildId)).map((row) => commandDefinition.parse(JSON.parse(row.definition)));
  }
  get(guildId: string | null, name: string) {
    return this.list(guildId).find((d) => d.name === name);
  }
  status(guildId: string | null) {
    return this.store.db.query<{ synced: number }, [string]>("SELECT synced FROM command_sync WHERE scope=?")
      .get(scopeId(guildId))?.synced === 1;
  }
  private mark(guildId: string | null, synced: number) {
    this.store.db.run("INSERT OR REPLACE INTO command_sync VALUES (?,?)", [scopeId(guildId), synced]);
  }
  private async apply(guildId: string | null, dynamic: boolean) {
    this.mark(guildId, 0);
    const contexts = guildId === null
      ? { integration_types: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
          contexts: [InteractionContextType.Guild, ...(this.dm ? [InteractionContextType.BotDM] : []),
            InteractionContextType.PrivateChannel] }
      : {};
    const botDmOnly = { integration_types: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.BotDM] };
    const build = (d: CommandDefinition) => ({
      type: ApplicationCommandType.ChatInput, name: d.name, description: d.description,
      options: [...d.options].sort((a, b) => Number(b.required) - Number(a.required)).map((o) => ({
        type: optionTypes[o.type], name: o.name, description: o.description, required: o.required,
        ...(o.type === "string" ? { max_length: 4000 } : {}),
      })), ...contexts,
    });
    const builtin = guildId === null ? [
      build(ask(null)),
      ...(this.dm ? [
        { name: "status", description: "Check Dotcordia delivery status", ...botDmOnly },
        { name: "help", description: "How to use Dotcordia", ...botDmOnly },
        { name: "channel", description: "View or set event routing in this channel", ...botDmOnly, options: [{
          type: ApplicationCommandOptionType.String, name: "mode", description: "Event delivery mode",
          choices: ["all", "mentions", "off"].map((v) => ({ name: v, value: v })),
        }] },
      ] : []),
    ] : [
      { name: "status", description: "Check Dotcordia delivery status" },
      { name: "help", description: "How to use Dotcordia" },
      { name: "channel", description: "View or set event routing in this channel", options: [{
        type: ApplicationCommandOptionType.String, name: "mode", description: "Event delivery mode",
        choices: ["all", "mentions", "off"].map((v) => ({ name: v, value: v })),
      }] },
    ];
    const custom = dynamic ? this.list(guildId).map((d) => ({
      ...build(d),
    })) : [];
    await this.replace(guildId, [...builtin, ...custom]);
    this.mark(guildId, 1);
  }
  sync(guildId: string | null, dynamic: boolean) {
    return this.serial.run(scopeId(guildId), () => this.apply(guildId, dynamic));
  }
  mutate(guildId: string | null, operation: "create" | "update" | "delete", name: string, definition?: CommandDefinition) {
    return this.serial.run(scopeId(guildId), async () => {
      const old = this.get(guildId, name);
      if (reserved.includes(name) || (definition && reserved.includes(definition.name))) throw new ToolError("Name is reserved for a built-in command.");
      if (operation === "create" && old) throw new ToolError("A command with that name already exists.");
      if (operation === "update" && !old) throw new ToolError("Command does not exist.");
      if (definition && definition.name !== name && this.get(guildId, definition.name)) throw new ToolError("The new name already exists.");
      if (definition && definition.guildId !== guildId) throw new ToolError("Command scope cannot be changed; recreate in the new scope.");
      if (operation === "create" && this.list(guildId).length >= 40) throw new ToolError("Too many commands in this scope.");
      this.store.db.transaction(() => {
        this.store.db.run("DELETE FROM commands WHERE scope=? AND name=?", [scopeId(guildId), name]);
        if (definition) this.store.db.run("INSERT INTO commands VALUES (?,?,?)", [scopeId(guildId), definition.name, JSON.stringify(definition)]);
        this.mark(guildId, 0);
      })();
      // Desired state stays durable even if Discord is temporarily unavailable.
      let synced = true;
      try { await this.apply(guildId, true); } catch { synced = false; }
      return { name: definition?.name ?? name, guildId, synced };
    });
  }
}
