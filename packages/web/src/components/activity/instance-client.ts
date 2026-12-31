import type { ActivityInstanceAnswer } from "@/lib/activity/instance-types";

/** Plain sentences for the error codes of POST /api/discord/instance. A table rule message (already a sentence) is shown as is. */
const INSTANCE_ERRORS: Record<string, string> = {
  not_in_instance: "Discord does not list you in this Activity. Close DuelCam and open it again from the voice channel.",
  instance_not_found: "Discord does not know this Activity any more. Close DuelCam and open it again from the voice channel.",
  discord_unavailable: "Discord did not answer. Try again in a minute.",
  rate_limited: "Too many requests. Wait a minute, then try again.",
  unauthorized: "Your DuelCam sign-in ended. Close DuelCam and open it again.",
};
export function instanceError(code: unknown, fallback: string): string {
  if (typeof code !== "string" || !code) return fallback;
  return INSTANCE_ERRORS[code] ?? (/^[a-z_]+$/.test(code) ? fallback : code);
}

export type InstanceIds = { instanceId: string; channelId?: string; guildId?: string };

/** POST /api/discord/instance: check in, and find (or with `enter`, open) the table of this voice channel. */
export async function askInstance(ids: InstanceIds, extra: { enter?: boolean; stay?: boolean } = {}): Promise<ActivityInstanceAnswer> {
  const response = await fetch("/api/discord/instance", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...ids, ...extra }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(instanceError(data.error, "Could not open the table of this voice channel. Try again in a minute."));
  return data as ActivityInstanceAnswer;
}

/** POST /api/discord/instance/table: the host changes the seats or who may watch. */
export async function changeVoiceTable(slug: string, change: { seatCount: number } | { visibility: string }): Promise<void> {
  const response = await fetch("/api/discord/instance/table", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug, ...change }) });
  if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(instanceError(data.error, "Could not change the table. Try again.")); }
}

/** The person gave up their seat to watch in this Activity: a reload or a reopen lets them watch, not sit. Taking a seat clears it. */
const watchKey = (instanceId: string) => `dd-activity-watch:${instanceId}`;
export function wantsToWatch(instanceId: string): boolean { try { return localStorage.getItem(watchKey(instanceId)) === "1"; } catch { return false; } }
export function setWantsToWatch(instanceId: string, on: boolean) { try { if (on) localStorage.setItem(watchKey(instanceId), "1"); else localStorage.removeItem(watchKey(instanceId)); } catch { /* storage blocked */ } }
