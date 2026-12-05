import { ChannelType, type Attachment, type Channel, type Message, type PartialMessage } from "discord.js";
import { locate } from "./access.ts";

export const allowedMentions = () => ({ parse: [] as [], repliedUser: false });
export function messageLink(channelId: string, messageId: string, guildId: string | null) {
  return `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${messageId}`;
}
export function attachmentInfo(a: Attachment) {
  return { id: a.id, name: a.name, description: a.description ?? null, size: a.size,
    contentType: a.contentType ?? null, url: a.url, width: a.width, height: a.height };
}
export function messageInfo(m: Message | PartialMessage) {
  return {
    id: m.id, url: messageLink(m.channelId, m.id, m.guildId),
    author: { id: m.author!.id, username: m.author!.username },
    content: m.content ?? "",
    attachments: m.attachments.map(attachmentInfo),
    replyTo: m.reference?.messageId && m.reference.channelId === m.channelId ? {
      id: m.reference.messageId, channelId: m.reference.channelId, guildId: m.reference.guildId ?? m.guildId,
    } : null,
    mentionedUserIds: [...m.mentions.users.keys()], mentionedRoleIds: [...m.mentions.roles.keys()],
    mentionsEveryone: m.mentions.everyone,
    createdAt: m.createdAt.toISOString(), editedAt: m.editedAt?.toISOString() ?? null,
  };
}
export function channelInfo(channel: Channel) {
  return {
    ...locate(channel), type: ChannelType[channel.type]!, name: "name" in channel ? channel.name ?? null : null,
    topic: "topic" in channel ? channel.topic ?? null : null,
    url: `https://discord.com/channels/${locate(channel).guildId ?? "@me"}/${channel.id}`,
    archived: channel.isThread() ? channel.archived : null,
  };
}
export async function addressed(m: Message | PartialMessage, botId: string | undefined) {
  if (!botId) return false;
  if (m.author?.id === botId || m.mentions.users.has(botId)) return true;
  return m.reference?.channelId === m.channelId &&
    (await m.fetchReference().catch(() => null))?.author.id === botId;
}

// Preserve fenced code across Discord's 2,000-unit limit. Split ordinary text at lines
// (or spaces for overlong lines); keep UTF-16 surrogate pairs intact.
export function splitMessage(text: string, limit = 2000): string[] {
  if (limit < 150) throw new RangeError("Message part limit is too small");
  if (text.length <= limit) return [text];
  const result: string[] = [];
  let buffer = "";
  let fence = "";
  let prefixLength = 0;
  const flush = () => {
    if (buffer.length > prefixLength && buffer.trim()) result.push(buffer + (fence ? `\n${fence.split(" ")[0]}` : ""));
    buffer = fence ? `${fence.replace(" ", "")}\n` : "";
    prefixLength = buffer.length;
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = /^ {0,3}(`{3,32}|~{3,32})([^`~\r\n]{0,60})[ \t]*\r?\n?$/.exec(line);
    if (marker) {
      const token = marker[1]!;
      const active = fence.split(" ")[0]!;
      const next = !fence ? `${token} ${marker[2]!.trim()}` :
        token[0] === active[0] && token.length >= active.length && !marker[2]!.trim() ? "" : fence;
      if (buffer.length + line.length + (next ? 33 : 0) > limit) flush();
      buffer += line;
      fence = next;
      continue;
    }
    let rest = line;
    while (rest) {
      const room = limit - buffer.length - (fence ? fence.split(" ")[0]!.length + 1 : 0);
      if (rest.length <= room) { buffer += rest; break; }
      if (buffer.length > prefixLength && (rest.length < limit - 100 || room < 10)) { flush(); continue; }
      let end = room;
      const space = rest.lastIndexOf(" ", end - 1);
      if (space > end * 0.75) end = space + 1;
      if (/[\uD800-\uDBFF]/.test(rest[end - 1] ?? "")) end--;
      buffer += rest.slice(0, end);
      rest = rest.slice(end);
      flush();
    }
  }
  if (buffer.trim()) flush();
  return result;
}
