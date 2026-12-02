/**
 * Request header that proxy.ts sets on DuelCam Activity pages (GET /discord, /discord/*) while DISCORD_ACTIVITY_ENABLED=1.
 * The root layout then leaves out ClerkProvider and analytics: Discord's iframe blocks third-party scripts, and the
 * Activity signs in with its own Bearer. A client that sends the header itself only loses Clerk on its own page.
 */
export const ACTIVITY_SHELL_HEADER = "x-dd-activity-shell";
