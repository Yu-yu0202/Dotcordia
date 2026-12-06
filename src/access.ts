import { ChannelType, DiscordAPIError, PermissionFlagsBits, type Channel, type Client } from "discord.js";
import { mode, type PolicyConfig } from "./config.ts";
import type { EventAccess } from "./events.ts";
import type { EventName, Filters, Location, Route } from "./event-schema.ts";
import { Store } from "./store.ts";
import { Denied } from "./util.ts";

export function locate(channel: Channel): Location {
  return {
    guildId: channel.isDMBased() ? null : channel.guildId,
    channelId: channel.id, threadId: channel.isThread() ? channel.id : null,
    parentId: "parentId" in channel ? channel.parentId : null,
  };
}

export class Access implements EventAccess {
  private guildRefreshes = new Map<string, Promise<unknown>>();
  constructor(readonly cfg: PolicyConfig, private store: Store, readonly client: Client, readonly principal: string) {}
  current(owner: string) { return owner === this.principal; }
  user(user: string) { return user === this.cfg.owner || this.cfg.users.includes(user); }
  guild(guildId: string) {
    const g = this.cfg.guilds[guildId];
    if (!g) throw new Denied();
    return g;
  }
  private override(channelId: string) {
    const row = this.store.db.query<{ mode: string }, [string]>("SELECT mode FROM channel_modes WHERE id=?").get(channelId);
    return mode.safeParse(row?.mode).data;
  }
  private explicit(guildId: string, channelId: string, category?: string | null) {
    const guild = this.guild(guildId);
    if (Object.hasOwn(guild.channels, channelId)) return guild.channels[channelId];
    if (!guild.manageChannels) return undefined;
    const created = this.store.db.query<{ category: string }, [string, string]>(
      "SELECT category FROM created_channels WHERE id=? AND guild=?").get(channelId, guildId);
    if (created && guild.categories.includes(created.category) && (category === undefined || category === created.category)) return "mentions" as const;
    return undefined;
  }
  scope(channel: Channel): boolean {
    if (channel.type === ChannelType.DM) {
      const recipients = channel.recipientIds?.filter((id) => id !== this.client.user?.id);
      return this.cfg.dm && recipients?.length === 1 && this.user(recipients[0]!);
    }
    if (channel.isDMBased()) return false;
    if (!this.cfg.guilds[channel.guildId]) return false;
    if (channel.type === ChannelType.GuildCategory) return this.guild(channel.guildId).categories.includes(channel.id);
    if (channel.type === ChannelType.PrivateThread) return false;
    if (!channel.isThread() && ![ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum].includes(channel.type)) return false;
    if (channel.isThread()) {
      return !!channel.parentId && !!channel.parent &&
        this.explicit(channel.guildId, channel.parentId, channel.parent.parentId) !== undefined &&
        (this.cfg.inheritThreads || this.explicit(channel.guildId, channel.id) !== undefined);
    }
    return this.explicit(channel.guildId, channel.id, channel.parentId) !== undefined;
  }
  mode(channel: Channel) {
    if (!this.scope(channel)) return "off";
    if (channel.type === ChannelType.DM) return this.override(channel.id) ?? this.cfg.dmMode;
    if (channel.isDMBased() || channel.type === ChannelType.GuildCategory) return "off";
    const byChannel = this.override(channel.id) ?? this.explicit(channel.guildId, channel.id, channel.parentId);
    if (byChannel !== undefined) return byChannel;
    if (channel.isThread() && channel.parentId) {
      return this.override(channel.parentId) ?? this.explicit(channel.guildId, channel.parentId, channel.parent?.parentId) ?? "off";
    }
    return "off";
  }
  private async member(guildId: string, user: string, fresh: boolean) {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild?.available) throw new Denied();
    try { return await guild.members.fetch({ user, force: fresh }); }
    catch (e) {
      if (e instanceof DiscordAPIError && [10004, 10007, 50001, 50013].includes(Number(e.code))) throw new Denied();
      throw e;
    }
  }
  private async refreshGuild(guildId: string) {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild?.available) throw new Denied();
    const existing = this.guildRefreshes.get(guildId);
    if (existing) return existing;
    // A full guild response refreshes both role definitions and the guild owner.
    const refresh = this.client.guilds.fetch({ guild: guildId, force: true, withCounts: false })
      .finally(() => this.guildRefreshes.delete(guildId));
    this.guildRefreshes.set(guildId, refresh);
    await refresh;
  }
  async channel(channelId: string, user = this.cfg.owner, fresh = false): Promise<Channel> {
    if (!this.user(user) || !this.client.isReady()) throw this.client.isReady() ? new Denied() : new Error("Discord not ready");
    const cached = this.client.channels.cache.get(channelId);
    // Unknown IDs can be resolved via Discord, but their metadata never crosses the ACL boundary.
    let channel: Channel | null;
    try {
      const incompleteDm = cached?.type === ChannelType.DM && !cached.recipientIds?.length;
      channel = !fresh && cached && !incompleteDm ? cached :
        await this.client.channels.fetch(channelId, { force: fresh || incompleteDm });
      if (channel?.isThread() && (fresh || !channel.parent)) {
        if (channel.type === ChannelType.PrivateThread || !channel.parentId || !this.cfg.guilds[channel.guildId]) throw new Denied();
        // discord.js calculates thread permissions via the cached parent.
        const parent = await this.client.channels.fetch(channel.parentId, { force: true });
        if (!parent || parent.isDMBased() || parent.guildId !== channel.guildId || !this.scope(parent)) throw new Denied();
      }
    }
    catch (e) {
      if (e instanceof DiscordAPIError && [10003, 50001, 50013].includes(Number(e.code))) throw new Denied();
      throw e;
    }
    if (!channel || !this.scope(channel)) throw new Denied();
    if (channel.isDMBased()) {
      const recipients = channel.type === ChannelType.DM
        ? channel.recipientIds?.filter((id) => id !== this.client.user?.id) : undefined;
      if (recipients?.length !== 1 || (user !== this.cfg.owner && recipients[0] !== user)) throw new Denied();
      return channel;
    }
    if (fresh) await this.refreshGuild(channel.guildId);
    const permissions = (member: Awaited<ReturnType<Access["member"]>>) =>
      channel.permissionsFor(member)?.has(channel.type === ChannelType.GuildCategory
        ? PermissionFlagsBits.ViewChannel : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
    const botId = this.client.user?.id;
    if (!botId) throw new Denied();
    const required = await Promise.all([...new Set([botId, this.cfg.owner, user])]
      .map((id) => this.member(channel.guildId, id, fresh)));
    if (required.some((m) => !permissions(m))) throw new Denied();
    return channel;
  }
  async guildOwner(guildId: string) {
    this.guild(guildId);
    await this.refreshGuild(guildId);
    const botId = this.client.user?.id;
    if (!botId) throw new Denied();
    return Promise.all([this.member(guildId, this.cfg.owner, true), this.member(guildId, botId, true)]);
  }
  async filter(owner: string, filters: Filters, name?: EventName) {
    if (!this.current(owner) || (filters.userId && !this.user(filters.userId))) throw new Denied();
    if (name === "discord.command.invoked") return;
    if (filters.guildId === null && !this.cfg.dm) throw new Denied();
    if (filters.guildId) {
      this.guild(filters.guildId);
      if (!filters.channelId) {
        await this.member(filters.guildId, this.cfg.owner, true);
        if (filters.userId && filters.userId !== this.cfg.owner) await this.member(filters.guildId, filters.userId, true);
      }
    }
    if (filters.channelId) {
      const c = await this.channel(filters.channelId, filters.userId, true);
      if (c.type === ChannelType.GuildCategory ||
          (filters.guildId !== undefined && filters.guildId !== locate(c).guildId)) throw new Denied();
    } else if (filters.guildId === undefined && !this.cfg.dm && !Object.keys(this.cfg.guilds).length) throw new Denied();
  }
  async eligible(owner: string, route: Route, name: EventName) {
    if (!this.current(owner)) return false;
    if (route.commandScope !== undefined) this.commandManage(route.commandScope);
    if (route.userInstall) return this.userInstallEligible(owner, route, name);
    if (route.targetAuthorId && route.targetAuthorId !== this.client.user?.id && !this.user(route.targetAuthorId)) return false;
    const c = await this.channel(route.channelId, route.userId, true);
    if (locate(c).guildId !== route.guildId || locate(c).threadId !== route.threadId || locate(c).parentId !== route.parentId) return false;
    if (name === "discord.command.invoked" && this.mode(c) !== "off") return true;
    return this.eligibleMode(c, route.addressed);
  }
  private userInstallEligible(owner: string, route: Route, name: EventName) {
    const install = route.userInstall!;
    if (name !== "discord.command.invoked" || !this.current(owner) || !this.user(route.userId) ||
        install.applicationId !== this.client.application?.id) return false;
    if ((install.context === "guild") !== (route.guildId !== null)) return false;
    if (install.context === "bot_dm" && !this.cfg.dm) return false;
    const expectedGuildOwner = install.context === "guild" ? route.guildId :
      install.context === "bot_dm" ? "0" : undefined;
    if (install.guildInstallOwner !== undefined && install.guildInstallOwner !== expectedGuildOwner) return false;
    if (route.commandScope !== undefined && route.commandScope !== null) return false;
    if (route.guildId !== null) {
      if (!this.cfg.guilds[route.guildId]) return false;
      if (route.threadId !== null) {
        if (install.channelType === ChannelType.PrivateThread || route.threadId !== route.channelId ||
            !route.parentId || this.explicit(route.guildId, route.parentId) === undefined) return false;
        const threadMode = this.explicit(route.guildId, route.channelId);
        if (!this.cfg.inheritThreads && threadMode === undefined) return false;
        const effectiveMode = this.override(route.channelId) ?? threadMode ??
          this.override(route.parentId) ?? this.explicit(route.guildId, route.parentId);
        if (effectiveMode === "off") return false;
      } else {
        const channelMode = this.explicit(route.guildId, route.channelId, route.parentId);
        if (channelMode === undefined || (this.override(route.channelId) ?? channelMode) === "off") return false;
      }
    } else {
      const channelMode = this.override(route.channelId) ??
        (install.context === "bot_dm" ? this.cfg.dmMode : "all");
      if (channelMode === "off") return false;
    }
    return true;
  }
  eligibleMode(channel: Channel, addressed: boolean) {
    const m = this.mode(channel);
    return m === "all" || (m === "mentions" && addressed);
  }
  messageAuthor(user: string | undefined, bot: boolean, webhook: boolean) {
    return !!user && !webhook && (user === this.client.user?.id || !bot && this.user(user));
  }
  setMode(channel: Channel, user: string, canManage: boolean, value: typeof mode._output) {
    if (!this.scope(channel) || (user !== this.cfg.owner &&
      !this.cfg.channelAdmins.includes(user)) || (!channel.isDMBased() && !canManage)) throw new Denied();
    this.store.db.run("INSERT OR REPLACE INTO channel_modes VALUES (?,?)", [channel.id, value]);
  }
  commandManage(guildId: string | null) {
    if (!(guildId === null ? this.cfg.manageGlobalCommands : this.guild(guildId).manageCommands)) throw new Denied();
  }
}
