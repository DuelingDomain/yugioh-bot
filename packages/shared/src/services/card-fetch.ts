/** One process-wide budget for catalog and image requests, including response bodies. */
function positiveIntegerSetting(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const ANONYMOUS = -1;
/**
 * The image budget bucket of the DuelCam Discord Activity: its image requests carry no session (an <img> cannot send the
 * Bearer), so they share one bucket of their own, apart from members and from other session-less requests (prewarm).
 */
export const ACTIVITY_IMAGE_BUCKET = -2;
type Scheduler = { schedule<T>(work: () => Promise<T>, memberId?: number): Promise<T> };

/** Start rate, concurrency and queue limits for one class of upstream request. */
function createScheduler(
  perSecond: number, maxActive: number, queueLimit: number, memberQueueLimit: number, anonymousQueueLimit?: number, activityQueueLimit?: number,
): Scheduler {
  const startInterval = Math.ceil(1000 / perSecond);
  const pendingByMember = new Map<number, number>();
  const queue: Array<() => void> = [];
  let active = 0;
  let nextStart = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function drain(): void {
    if (!queue.length || active >= maxActive) return;
    const delay = nextStart - Date.now();
    if (delay > 0) {
      timer ??= setTimeout(() => { timer = undefined; drain(); }, delay);
      return;
    }
    active++;
    nextStart = Date.now() + startInterval;
    queue.shift()!();
    drain();
  }

  function schedule<T>(work: () => Promise<T>, memberId?: number): Promise<T> {
    // Requests without a member (prewarm, a failed session lookup) share one bucket when the scheduler has an anonymous limit.
    const bucket = memberId ?? (anonymousQueueLimit === undefined ? undefined : ANONYMOUS);
    const limit = memberId === undefined ? anonymousQueueLimit ?? memberQueueLimit
      : memberId === ACTIVITY_IMAGE_BUCKET ? activityQueueLimit ?? memberQueueLimit : memberQueueLimit;
    if (bucket !== undefined && (pendingByMember.get(bucket) ?? 0) >= limit) return Promise.reject(new CardFetchLimitError());
    if (queue.length >= queueLimit) return Promise.reject(new CardFetchError());
    if (bucket !== undefined) pendingByMember.set(bucket, (pendingByMember.get(bucket) ?? 0) + 1);
    const release = () => {
      if (bucket !== undefined) {
        const remaining = pendingByMember.get(bucket)! - 1;
        if (remaining) pendingByMember.set(bucket, remaining);
        else pendingByMember.delete(bucket);
      }
      active--;
      drain();
    };
    return new Promise((resolve, reject) => {
      queue.push(() => {
        void work().then(value => { release(); resolve(value); }, error => { release(); reject(error); });
      });
      drain();
    });
  }
  return { schedule };
}

// Leave room under the upstream budget for the bot, web and duel processes.
const apiScheduler = createScheduler(
  positiveIntegerSetting("CARD_FETCH_REQUESTS_PER_SECOND", 5), 4,
  positiveIntegerSetting("CARD_FETCH_QUEUE_LIMIT", 1024), positiveIntegerSetting("CARD_FETCH_MEMBER_QUEUE_LIMIT", 20),
);
// Card art is static CDN content and gets its own budget. One API-sized budget (5 starts a second, 20 pending per member)
// made a cold cube of 240 cards take about a minute and refused most of its tiles with 429. The rate stays under the 20 a second
// that YGOPRODeck allows, because a miss can cost two upstream calls (YGOPRODeck, then Ignis).
const imageScheduler = createScheduler(
  positiveIntegerSetting("CARD_IMAGE_FETCH_REQUESTS_PER_SECOND", 12), positiveIntegerSetting("CARD_IMAGE_FETCH_CONCURRENCY", 8),
  positiveIntegerSetting("CARD_FETCH_QUEUE_LIMIT", 1024), positiveIntegerSetting("CARD_IMAGE_FETCH_MEMBER_QUEUE_LIMIT", 400),
  positiveIntegerSetting("CARD_IMAGE_FETCH_ANONYMOUS_QUEUE_LIMIT", 16),
  // All DuelCam Activity viewers share this bucket (no session per image): enough for one cold table, never the whole budget.
  positiveIntegerSetting("CARD_IMAGE_FETCH_ACTIVITY_QUEUE_LIMIT", 100),
);
const backoff = new Map<string, number>();

export class CardFetchError extends Error {
  constructor(public readonly retryAfter = 1, public readonly status?: number) {
    super("Could not reach the card database. Try again shortly.");
    this.name = "CardFetchError";
  }
}

export class CardFetchLimitError extends CardFetchError {
  constructor() {
    super(1, 429);
    this.name = "CardFetchLimitError";
    this.message = "You have too many pending card requests. Wait for them to finish and try again.";
  }
}

/**
 * The API answered, but the card data was not valid. Not a network failure and not temporary: other cards may
 * still load, and this card is reported as unknown. It extends CardFetchError so the fetch helper passes it on.
 */
export class CardDataError extends CardFetchError {
  constructor() {
    super();
    this.name = "CardDataError";
    this.message = "The card database sent invalid card data.";
  }
}

export function isCardFetchError(error: unknown): error is CardFetchError {
  return error instanceof CardFetchError || (error instanceof Error && error.message.startsWith("Could not reach the card database"));
}

/** Clear upstream rate-limit backoff entries between isolated test cases. */
export function resetCardFetchBackoff(): void {
  backoff.clear();
}

type ResponseStatus = Pick<Response, "ok"> & Partial<Pick<Response, "status" | "headers">>;

/** No retry inside a user action. Fail fast during an upstream rate-limit cooldown. */
export function fetchCardResource<R extends ResponseStatus, T>(
  input: string | URL,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<R>,
  read: (response: R) => Promise<T>,
  allowedStatuses: number[] = [],
  memberId?: number,
  budget: "api" | "image" = "api",
): Promise<T> {
  const origin = new URL(input).origin;
  const checkBackoff = () => {
    const remaining = (backoff.get(origin) ?? 0) - Date.now();
    if (remaining > 0) throw new CardFetchError(Math.ceil(remaining / 1000));
  };
  try { checkBackoff(); } catch (error) { return Promise.reject(error); }
  return (budget === "image" ? imageScheduler : apiScheduler).schedule(async () => {
    checkBackoff();
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          controller.abort();
          reject(new CardFetchError());
        }, 8000);
      });
      const request = (async () => {
        const response = await fetchImpl(input, { signal: controller.signal, redirect: "error" });
        if (response.status === 429) {
          const value = response.headers?.get("Retry-After");
          const seconds = value && /^\d+(\.\d+)?$/.test(value) ? Number(value)
            : value ? (Date.parse(value) - Date.now()) / 1000 : 1;
          const delay = Number.isFinite(seconds) ? Math.max(1, seconds) : 1;
          backoff.set(origin, Math.max(backoff.get(origin) ?? 0, Date.now() + delay * 1000));
          throw new CardFetchError(Math.ceil(delay), 429);
        }
        if (!response.ok && !allowedStatuses.includes(response.status ?? 0)) throw new CardFetchError(1, response.status);
        return read(response);
      })();
      return await Promise.race([request, timeout]);
    } catch (error) {
      if (isCardFetchError(error)) throw error;
      throw new CardFetchError();
    } finally {
      clearTimeout(deadline);
      // Error responses and no-match bodies can still be streaming. Close the
      // socket before releasing the request slot, even when no body was read.
      controller.abort();
    }
  }, memberId);
}

/** API image metadata must not send a server request to another host or follow redirects. */
export function trustedCardImageUrl(stored: string | null | undefined, fallback: string): string {
  try {
    const url = new URL(stored ?? "");
    if (url.origin === "https://images.ygoprodeck.com" && !url.username && !url.password) return url.href;
  } catch { /* Use the passcode URL. */ }
  return fallback;
}

export const PROJECT_IGNIS_IMAGE_URL = "https://pics.projectignis.org:2096/pics";

export type CardImageResource<T> = {
  image: T | null;
  source: "ygoprodeck" | "ignis";
  fallbackError?: unknown;
};

/** Ignis hosts engine-only arts as full cards. Try it only for a confirmed primary miss. */
export async function fetchCardImageResource<R extends ResponseStatus, T>(
  input: string | URL,
  passcode: number,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<R>,
  read: (response: R) => Promise<T>,
  allowIgnis = true,
  memberId?: number,
): Promise<CardImageResource<T>> {
  if (!Number.isSafeInteger(passcode) || passcode <= 0) return { image: null, source: "ygoprodeck" };
  const readImage = (response: R) => response.status === 404 ? Promise.resolve(null) : read(response);
  const image = await fetchCardResource(input, fetchImpl, readImage, [404], memberId, "image");
  if (image !== null || !allowIgnis) return { image, source: "ygoprodeck" };
  try {
    return { image: await fetchCardResource(`${PROJECT_IGNIS_IMAGE_URL}/${passcode}.jpg`, fetchImpl, readImage, [404], memberId, "image"), source: "ignis" };
  } catch (fallbackError) {
    return { image: null, source: "ignis", fallbackError };
  }
}

export const CARD_BACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="350" viewBox="0 0 240 350"><rect width="240" height="350" rx="10" fill="#341a0a"/><rect x="9" y="9" width="222" height="332" rx="6" fill="#160b05" stroke="#c9822b" stroke-width="8"/><ellipse cx="120" cy="175" rx="68" ry="110" fill="none" stroke="#c9822b" stroke-width="3"/><path d="M120 85L135 155L178 175L135 195L120 265L105 195L62 175L105 155Z" fill="#e9a23f"/><ellipse cx="120" cy="175" rx="10" ry="16" fill="#030201"/></svg>`;
