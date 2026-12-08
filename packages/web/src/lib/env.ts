export const env = {
  get discordBotEnabled() {
    return process.env.DISCORD_BOT_ENABLED === "1";
  },
  get webUrl() {
    return process.env.WEB_URL ?? "";
  },
  // Site data scope. Keep this stable when moving the admin bot to another server.
  get discordGuildId() {
    return process.env.DISCORD_GUILD_ID ?? "";
  },
  get discordBotGuildId() {
    return process.env.DISCORD_BOT_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID || "";
  },
  get discordDefaultChannelId() {
    return process.env.DISCORD_DEFAULT_CHANNEL_ID ?? process.env.DISCORD_REMINDER_CHANNEL_ID ?? "";
  },
  get botAnnounceUrl() {
    return process.env.BOT_ANNOUNCE_URL ?? "";
  },
  get botAnnounceSecret() {
    return process.env.BOT_ANNOUNCE_SECRET ?? "";
  },
  get wsInternalUrl() {
    return process.env.WS_INTERNAL_URL ?? "";
  },
  get wsInternalSecret() {
    return process.env.WS_INTERNAL_SECRET ?? "";
  },
  get duelInternalUrl() {
    return process.env.DUEL_INTERNAL_URL ?? "http://127.0.0.1:4003";
  },
  get duelInternalSecret() {
    return process.env.DUEL_INTERNAL_SECRET ?? "";
  },
};
