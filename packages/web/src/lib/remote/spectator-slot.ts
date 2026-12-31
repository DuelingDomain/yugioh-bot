import type { RemoteRoom } from "@yugidraft/shared/remote";
import { remoteApi, tabId } from "@/components/remote/ui/api";

/** Tables this tab watches with the admin view, and tables the person left with Stop watching. */
const asAdmin = new Set<string>();
const left = new Set<string>();

/**
 * Takes or keeps this tab's spectator slot and returns the spectator view. The server decides who may watch.
 * The poll names the admin view; a later renewal (without `admin`) asks the same way.
 */
export function spectate(slug: string, admin?: boolean) {
  if (admin !== undefined) { if (admin) asAdmin.add(slug); else asAdmin.delete(slug); }
  return remoteApi<RemoteRoom>(`/${slug}/spectate`, asAdmin.has(slug) ? { admin: true, tab: tabId } : { tab: tabId });
}

/**
 * The leave links free the slot at once. A closed tab or a reload keeps it until the poll time ends, so a reload cannot lose it to the next person.
 * No automatic renewal takes the slot again until the person opens the table again (`watchAgain`).
 */
export function stopWatching(slug: string) {
  left.add(slug);
  return fetch(`/api/remote/${slug}/spectate?tab=${tabId}`, { method: "DELETE", keepalive: true }).catch(() => undefined);
}

export const hasStoppedWatching = (slug: string) => left.has(slug);
export const watchAgain = (slug: string) => { left.delete(slug); };
