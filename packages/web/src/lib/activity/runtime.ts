/**
 * DuelCam Discord Activity runtime for the shared Remote Duels UI. The Activity shell (`app/discord/(activity)`) sets it
 * once, after Discord sign-in and before it renders any Remote Duels component. On the website it is never set, so every
 * helper here returns exactly what the website used before.
 *
 * Inside the Activity: pages live under /discord (Discord frames only that path), navigation must stay client-side (a
 * document load loses the in-memory Bearer and Discord's launch query), links for phones and browsers use the public
 * web origin (the iframe origin is discordsays.com), and other sites open through Discord's openExternalLink.
 */
export type ActivityRuntime = {
  /** The public website origin (WEB_URL), for links a phone or a browser opens. */
  publicOrigin: string;
  /** Client-side navigation (Next router). */
  navigate: (path: string, options?: { replace?: boolean }) => void;
  /** Opens a URL outside Discord (discordSdk.commands.openExternalLink). */
  openExternal: (url: string) => void;
};

let runtime: ActivityRuntime | null = null;

export function setActivityRuntime(value: ActivityRuntime | null) { runtime = value; }
export const inActivity = () => runtime !== null;

/**
 * A website Remote Duels path, as the shared UI writes it, mapped to its Activity route. Paths with no Activity route
 * stay as they are; the shell opens those on the website. Unchanged on the website.
 */
export function remotePath(path: string): string {
  if (!runtime) return path;
  const url = new URL(path, "https://activity.invalid");
  const p = url.pathname;
  if (p === "/duels" || p === "/duels/remote") return `/discord/remote${url.search}`;
  if (p === "/duels/new") return "/discord";
  const table = /^\/duels\/remote\/([A-Za-z0-9_-]{1,100})(\/replay)?$/.exec(p);
  if (table) return `/discord/remote/${table[1]}${table[2] ?? ""}${url.search}`;
  return path;
}

/** A document load on the website; client-side navigation to the mapped route in the Activity. */
export function remoteNavigate(path: string, options: { replace?: boolean } = {}) {
  if (!runtime) { if (options.replace) window.location.replace(path); else window.location.assign(path); return; }
  runtime.navigate(remotePath(path), options);
}

/** The origin for links that a phone or another browser opens (QR codes, invites, the camera page). */
export function publicOrigin(): string {
  return runtime?.publicOrigin ?? window.location.origin;
}

/** Opens a page in a new tab on the website, or through Discord's external link dialog in the Activity. */
export function openOutside(url: string) {
  if (runtime) runtime.openExternal(new URL(url, runtime.publicOrigin).href);
  else window.open(url, "_blank", "noopener,noreferrer");
}

/** The Socket.IO server: same origin in the Activity (through Discord's proxy, never another host), else NEXT_PUBLIC_WS_URL. */
export function remoteSocketUrl(): string | undefined {
  return runtime ? undefined : process.env.NEXT_PUBLIC_WS_URL || undefined;
}

/**
 * Base path of card images. An image request cannot carry the Activity Bearer, so the Activity reads them from its own
 * anonymous route under /discord (`/discord/cards/:passcode/image`), same query.
 */
export function cardImageBase(): "/api/cards" | "/discord/cards" {
  return runtime ? "/discord/cards" : "/api/cards";
}

/**
 * The card reader's worker script and ONNX Runtime files. The website keeps the package defaults under /dev/vision-lab/assets.
 * The Activity has no session there, so it loads the same files from /dev/vision-assets (one handler serves both paths).
 */
export function visionWorkerPaths(): { workerUrl?: string; runtimeBase?: string } {
  return runtime ? { workerUrl: "/dev/vision-assets/worker.js?v=gpu-recovery-v1", runtimeBase: "/dev/vision-assets/ort/" } : {};
}
