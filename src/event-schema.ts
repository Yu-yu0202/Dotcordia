import { z } from "zod";
import { id } from "./config.ts";
import { jsonSchema } from "./util.ts";

export const eventNames = [
  "discord.message.created", "discord.message.updated", "discord.message.deleted",
  "discord.reaction.added", "discord.reaction.removed", "discord.command.invoked",
] as const;
export type EventName = typeof eventNames[number];
const descriptions = [
  "A permitted user sent a message to Discord. Includes the message and reply context.",
  "A permitted user's message was edited. Includes the current message.",
  "A known permitted message was deleted. The user is its author, not necessarily the deleter.",
  "A permitted user added a reaction to a visible Discord message.",
  "A permitted user removed a reaction from a visible Discord message.",
  "A permitted user invoked /ask or a configured slash command. Respond using interactionId.",
];
export const filterSchema = z.strictObject({
  guildId: id.nullable().optional().describe("Discord server ID; null selects direct messages only."),
  channelId: id.optional().describe("Exact channel or thread, or a parent channel to include its allowed threads."),
  userId: id.optional().describe("Actor ID (message author for message deletion)."),
});
export type Filters = z.infer<typeof filterSchema>;
export const location = z.strictObject({
  guildId: id.nullable(), channelId: id, threadId: id.nullable(), parentId: id.nullable(),
});
export const routeSchema = location.extend({
  userId: id, addressed: z.boolean(), targetAuthorId: id.optional(), commandScope: id.nullable().optional(),
  userInstall: z.strictObject({
    applicationId: id,
    context: z.enum(["guild", "bot_dm", "private_channel"]),
    channelType: z.number().int().min(0).max(255),
    guildInstallOwner: z.union([id, z.literal("0")]).optional(),
  }).optional(),
});
export type Location = z.infer<typeof location>;
export type Route = z.infer<typeof routeSchema>;
export const actor = z.strictObject({ id, username: z.string().nullable() });
export const attachment = z.strictObject({
  id, name: z.string(), description: z.string().nullable(), size: z.number().int().nonnegative(),
  contentType: z.string().nullable(), url: z.url(), width: z.number().int().nullable(), height: z.number().int().nullable(),
});
export const messageRef = z.strictObject({ id, channelId: id, guildId: id.nullable() });
export const messageSummary = z.strictObject({ id, url: z.url() });
export const messageData = messageSummary.extend({
  author: actor, content: z.string(), attachments: z.array(attachment),
  replyTo: messageRef.nullable(), mentionedUserIds: z.array(id), mentionedRoleIds: z.array(id),
  mentionsEveryone: z.boolean(), createdAt: z.iso.datetime(), editedAt: z.iso.datetime().nullable(),
});
export const emojiShape = z.strictObject({ id: id.nullable(), name: z.string().nullable(), animated: z.boolean() });
const commandName = z.string().min(1).max(64)
  .refine((s) => [...s].length <= 32 &&
    /^[-_\u02BC\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]+$/u.test(s) && s === s.toLowerCase())
  .meta({ maxLength: 32 });
export const commandOption = z.strictObject({
  name: commandName, description: z.string().trim().min(1).max(100),
  type: z.enum(["string", "integer", "number", "boolean"]), required: z.boolean().default(false),
});
export const commandDefinition = z.strictObject({
  name: commandName, description: z.string().trim().min(1).max(100),
  purpose: z.string().trim().min(1).max(2000), guildId: id.nullable(),
  options: z.array(commandOption).max(15).default([]),
}).refine((d) => new Set(d.options.map((o) => o.name)).size === d.options.length, "Duplicate option names");
export type CommandDefinition = z.infer<typeof commandDefinition>;
const base = location.extend({ user: actor });
const reaction = base.extend({ message: messageSummary, emoji: emojiShape, burst: z.boolean() });
export const payloadSchemas = {
  "discord.message.created": base.extend({ message: messageData }),
  "discord.message.updated": base.extend({ message: messageData }),
  "discord.message.deleted": base.extend({ message: messageSummary }),
  "discord.reaction.added": reaction,
  "discord.reaction.removed": reaction,
  "discord.command.invoked": base.extend({
    interactionId: id, commandId: id, responseExpiresAt: z.iso.datetime(), visibility: z.literal("private"),
    command: commandDefinition, options: z.record(z.string(), z.union([z.boolean(), z.string(), z.number()])),
  }),
} satisfies Record<EventName, z.ZodType>;
export type Payload<N extends EventName> = z.infer<(typeof payloadSchemas)[N]>;
export const catalog = eventNames.map((name, i) => ({
  name, description: descriptions[i]!, delivery: ["webhook"],
  inputSchema: jsonSchema(filterSchema), payloadSchema: jsonSchema(payloadSchemas[name]),
}));
export function matches(filters: Filters, route: Route) {
  return (filters.guildId === undefined || filters.guildId === route.guildId) &&
    (filters.channelId === undefined || filters.channelId === route.channelId || filters.channelId === route.parentId && !!route.threadId) &&
    (filters.userId === undefined || filters.userId === route.userId);
}
