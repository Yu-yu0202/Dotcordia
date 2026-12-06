import { type Client } from "discord.js";
import { Access } from "../src/access.ts";
import { policySchema } from "../src/config.ts";
import type { Payload, Route } from "../src/event-schema.ts";
import type { EventAccess } from "../src/events.ts";
import { Store } from "../src/store.ts";

export const human = "111111111111111111";
export const bot = "222222222222222222";
export const channelId = "333333333333333333";
export const messageId = "444444444444444444";
export const guildId = "555555555555555555";
export const threadId = "666666666666666666";
export const other = "777777777777777777";
export const application = "888888888888888888";
export const commandId = "999999999999999999";
export const now = Date.now();
export const owner = "single-owner";
export const log = () => {};
export const stateKey = Buffer.alloc(32, 9);
export const secret = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
export const url = "https://callbacks.example.com/receive";
export const route: Route = { channelId, guildId: null, threadId: null, parentId: null, userId: human, addressed: true };
export const messageCreated: Payload<"discord.message.created"> = {
  channelId, guildId: null, threadId: null, parentId: null, user: { id: human, username: "tester" },
  message: {
    id: messageId, url: `https://discord.com/channels/@me/${channelId}/${messageId}`,
    author: { id: human, username: "tester" }, content: "hello", attachments: [],
    replyTo: null, mentionedUserIds: [], mentionedRoleIds: [], mentionsEveryone: false,
    createdAt: new Date(now).toISOString(), editedAt: null,
  },
};
export const eventAccess: EventAccess = { filter: async () => {}, eligible: async () => true, current: (id) => id === owner };
export function store(path = ":memory:") { return new Store(path, stateKey); }
export function dmAccess(db: Store, rest: object = {}, extras: object = {}) {
  const dm = {
    type: 1, id: channelId, recipientIds: [human], isDMBased: () => true, isThread: () => false, ...extras,
  };
  const client = {
    user: { id: bot }, application: { id: application }, isReady: () => true, channels: {
      cache: new Map([[channelId, dm]]), fetch: async (id: string) => id === channelId ? dm : null,
    },
    rest,
  };
  return new Access(policySchema.parse({ owner: human, dm: true }), db, client as unknown as Client, owner);
}
