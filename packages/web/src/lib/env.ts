export const env = {
  get discordBotEnabled(): boolean {
    return process.env.DISCORD_BOT_ENABLED === "1";
  },
  set discordBotEnabled(value: boolean) {
    process.env.DISCORD_BOT_ENABLED = value ? "1" : "0";
  },
  get webUrl(): string {
    return process.env.WEB_URL ?? "";
  },
  set webUrl(value: string) {
    process.env.WEB_URL = value;
  },
  // Site data scope. Keep this stable when moving the admin bot to another server.
  get discordGuildId(): string {
    return process.env.DISCORD_GUILD_ID ?? "";
  },
  set discordGuildId(value: string) {
    process.env.DISCORD_GUILD_ID = value;
  },
  get discordBotGuildId(): string {
    return process.env.DISCORD_BOT_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID || "";
  },
  set discordBotGuildId(value: string) {
    process.env.DISCORD_BOT_GUILD_ID = value;
  },
  get discordDefaultChannelId(): string {
    return process.env.DISCORD_DEFAULT_CHANNEL_ID ?? process.env.DISCORD_REMINDER_CHANNEL_ID ?? "";
  },
  set discordDefaultChannelId(value: string) {
    process.env.DISCORD_DEFAULT_CHANNEL_ID = value;
  },
  get botAnnounceUrl(): string {
    return process.env.BOT_ANNOUNCE_URL ?? "";
  },
  set botAnnounceUrl(value: string) {
    process.env.BOT_ANNOUNCE_URL = value;
  },
  get botAnnounceSecret(): string {
    return process.env.BOT_ANNOUNCE_SECRET ?? "";
  },
  set botAnnounceSecret(value: string) {
    process.env.BOT_ANNOUNCE_SECRET = value;
  },
  get wsInternalUrl(): string {
    return process.env.WS_INTERNAL_URL ?? "";
  },
  set wsInternalUrl(value: string) {
    process.env.WS_INTERNAL_URL = value;
  },
  get wsInternalSecret(): string {
    return process.env.WS_INTERNAL_SECRET ?? "";
  },
  set wsInternalSecret(value: string) {
    process.env.WS_INTERNAL_SECRET = value;
  },
  get duelInternalUrl(): string {
    return process.env.DUEL_INTERNAL_URL ?? "http://127.0.0.1:4003";
  },
  set duelInternalUrl(value: string) {
    process.env.DUEL_INTERNAL_URL = value;
  },
  get duelInternalSecret(): string {
    return process.env.DUEL_INTERNAL_SECRET ?? "";
  },
  set duelInternalSecret(value: string) {
    process.env.DUEL_INTERNAL_SECRET = value;
  },
};
