/**
 * The one place where the DuelCam Activity adds its session to requests. The shared Remote Duels UI calls `fetch` with
 * same-origin `/api/...` paths, so a wrapper around `window.fetch` covers every call without a fork of the UI.
 * The token lives in this module only (memory): no cookie, no storage. Install after Discord's `patchUrlMappings`,
 * so a mapped request keeps its rewritten URL. Other origins and non-API paths pass through unchanged.
 * A 401 (session ended or the key changed) signs in again once, shared by all requests waiting, and retries the request once.
 */
let token: string | null = null;
let installed = false;
let reauth: (() => Promise<string | null>) | null = null;
let renewing: Promise<string | null> | null = null;
/** When the token last changed. A 401 within 30 s of that is not a stale session, so it starts no new sign-in. */
let renewedAt = 0;
const RENEW_GUARD_MS = 30_000;

export function setActivityBearer(value: string | null) { token = value; renewedAt = Date.now(); }
/** The shell's silent Discord sign-in. Returns the new session token, or null when it failed. */
export function setActivityReauth(fn: (() => Promise<string | null>) | null) { reauth = fn; }

function renew(): Promise<string | null> {
  renewing ??= (reauth ? reauth() : Promise.resolve(null)).then(next => { if (next) { token = next; renewedAt = Date.now(); } return next; }, () => null).finally(() => { renewing = null; });
  return renewing;
}

export function installActivityBearer(value: string) {
  token = value; renewedAt = Date.now();
  if (installed) return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!token) return original(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    // The sign-in exchange itself never carries the Bearer and is never retried here.
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/") || url.pathname === "/api/discord/token") return original(input, init);
    const send = (bearer: string) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set("Authorization", `Bearer ${bearer}`);
      return original(input, { ...init, headers });
    };
    const used = token;
    const response = await send(used);
    // A streamed body (a Request with a body, or a ReadableStream) is gone after the first send: no retry then.
    const replayable = !(input instanceof Request && input.body) && !(init?.body instanceof ReadableStream);
    if (response.status !== 401 || !replayable) return response;
    // Another request renewed meanwhile: use its token. A fresh token that still gets 401 is refused for another reason: no new sign-in.
    const next = token !== used ? token : Date.now() - renewedAt < RENEW_GUARD_MS ? null : await renew();
    return next ? send(next) : response;
  };
}
