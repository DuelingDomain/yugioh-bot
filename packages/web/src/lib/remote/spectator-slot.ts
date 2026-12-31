import type { RemoteRoom } from "@yugidraft/shared/remote";
import { remoteApi, tabId } from "@/components/remote/ui/api";

/** Tables this tab watches with the admin view, and tables the person left with Stop watching. */
const asAdmin = new Set<string>();
const left = new Set<string>();
/** True between `pagehide` and `pageshow`: the slot was freed for this leave. */
let away = false;
let page: EventTarget | undefined;
function followPage() {
  if (typeof window === "undefined" || page === window) return;
  page = window; away = false;
  window.addEventListener("pagehide", () => { away = true; });
  window.addEventListener("pageshow", () => { away = false; });
}
const free = (slug: string) => fetch(`/api/remote/${slug}/spectate?tab=${tabId}`, { method: "DELETE", keepalive: true }).catch(() => undefined);

/** This tab watches the table with the admin view. */
export const watchesAsAdmin = (slug: string) => asAdmin.has(slug);

/**
 * Takes or keeps this tab's spectator slot and returns the spectator view. The server decides who may watch.
 * The poll names the admin view; a later renewal (without `admin`) asks the same way.
 *
 * A page can be left while the request runs: `pagehide` frees the slot, and the server then takes it again for this request. So the
 * slot is freed once more when the request ends. This is not Stop watching: a page that comes back takes a slot again. The request is
 * not aborted, because an abort does not stop the server and hides the moment at which the slot must be freed.
 */
export async function spectate(slug: string, admin?: boolean) {
  if (admin !== undefined) { if (admin) asAdmin.add(slug); else asAdmin.delete(slug); }
  followPage();
  try { return await remoteApi<RemoteRoom>(`/${slug}/spectate`, asAdmin.has(slug) ? { admin: true, tab: tabId } : { tab: tabId }); }
  finally { if (away) void free(slug); }
}

/**
 * The leave links free the slot at once. A closed tab or a reload keeps it until the poll time ends, so a reload cannot lose it to the next person.
 * No automatic renewal takes the slot again until the person opens the table again (`watchAgain`).
 */
export function stopWatching(slug: string) {
  left.add(slug);
  return free(slug);
}

export const hasStoppedWatching = (slug: string) => left.has(slug);
export const watchAgain = (slug: string) => { left.delete(slug); };
