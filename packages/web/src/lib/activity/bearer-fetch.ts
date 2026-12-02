/**
 * The one place where the DuelCam Activity adds its session to requests. The shared Remote Duels UI calls `fetch` with
 * same-origin `/api/...` paths, so a wrapper around `window.fetch` covers every call without a fork of the UI.
 * The token lives in this module only (memory): no cookie, no storage. Install after Discord's `patchUrlMappings`,
 * so a mapped request keeps its rewritten URL. Other origins and non-API paths pass through unchanged.
 */
let token: string | null = null;
let installed = false;

export function setActivityBearer(value: string | null) { token = value; }

export function installActivityBearer(value: string) {
  token = value;
  if (installed) return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (!token) return original(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("Authorization", `Bearer ${token}`);
    return original(input, { ...init, headers });
  };
}
