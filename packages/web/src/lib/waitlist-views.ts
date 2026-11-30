/** What `/waitlist?s=` can say. "form" is the plain email form; every other value is a finished state from the Discord path. */
export type WaitlistView = "form" | "joined" | "invited" | "account" | "declined" | "retry";
// Plain module (not "use client"), so the server page can read the list.
export const WAITLIST_VIEWS: readonly WaitlistView[] = ["form", "joined", "invited", "account", "declined", "retry"];

/** What a person on the waitlist does next. One sentence for every "you are on the waitlist" card. */
export const WAITLIST_WATCH_EMAIL = "Watch your inbox. We will email you a link to get in. Check spam too.";
