/**
 * Request header that proxy.ts sets on DuelCam Activity pages (GET /discord, /discord/*) while DISCORD_ACTIVITY_ENABLED=1.
 * The root layout then leaves out ClerkProvider and analytics: Discord's iframe blocks third-party scripts, and the
 * Activity signs in with its own Bearer. proxy.ts refuses (400) a request that brings this header to any other path.
 */
export const ACTIVITY_SHELL_HEADER = "x-dd-activity-shell";
