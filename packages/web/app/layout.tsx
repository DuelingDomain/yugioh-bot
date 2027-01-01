import { PageViews } from "@/lib/analytics/page-views";
import { ClerkProvider } from "@clerk/nextjs";
import { MarketingSessionHint } from "@/components/auth/marketing-session-hint";
import { SessionTokenProvider } from "@/components/auth/session-token";
import { waitlistHref } from "@/components/auth/marketing-links";
import { marketingUrlFromEnv } from "@/lib/auth-page-params";
import { connection } from "next/server";
import { E2E_SESSION_COOKIE, isE2EAuthEnabled, verifyE2ESession } from "@/lib/e2e-auth";
import { cookies, headers } from "next/headers";
import { ACTIVITY_SHELL_HEADER } from "@/lib/activity/shell-header";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import type { Metadata } from "next";
import { russoOne, chakraPetch } from "@/lib/fonts";
import { DuelNavigationGuard } from "@/lib/hooks/use-duel-leave-guard";
import "./globals.css";

export const metadata: Metadata = {
  title: "Dueling Domain",
  description: "Manage your Yu-Gi-Oh! tournaments with ease",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  await connection();
  const e2e = isE2EAuthEnabled();
  const e2eUserId = e2e ? verifyE2ESession((await cookies()).get(E2E_SESSION_COOKIE)?.value, process.env.E2E_AUTH_SECRET ?? "") : null;
  // DuelCam Discord Activity pages: no Clerk (the Activity has its own Bearer session) and no analytics script.
  const activity = isDiscordActivityEnabled() && (await headers()).get(ACTIVITY_SHELL_HEADER) === "1";
  // data-activity: the Activity-only styles (frame fill, layouts sized for Discord's Activity frame) key on it.
  if (activity) return (
    <html lang="en" suppressHydrationWarning className={`${russoOne.variable} ${chakraPetch.variable} dark`} data-activity="">
      <body className="min-h-dvh bg-bg-deep text-text-primary antialiased">
        {/* No Clerk session here: the token context answers null, like offline E2E. */}
        <SessionTokenProvider e2e e2eUserId={null}><DuelNavigationGuard />{children}</SessionTokenProvider>
      </body>
    </html>
  );
  const content = <SessionTokenProvider e2e={e2e} e2eUserId={e2eUserId === null ? null : String(e2eUserId)}><PageViews /><DuelNavigationGuard />{children}</SessionTokenProvider>;
  return (
    <html lang="en" suppressHydrationWarning className={`${russoOne.variable} ${chakraPetch.variable} dark`}>
      <body className="min-h-screen bg-bg-deep text-text-primary antialiased">
        {isE2EAuthEnabled() ? content : <ClerkProvider signInUrl="/sign-in" signUpUrl="/sign-up" waitlistUrl={waitlistHref(marketingUrlFromEnv())} appearance={{ variables: { colorPrimary: "#9b7cff", colorBackground: "#16151c", colorForeground: "#f2f0f6", borderRadius: "0.75rem" } }}><MarketingSessionHint />{content}</ClerkProvider>}
      </body>
    </html>
  );
}
