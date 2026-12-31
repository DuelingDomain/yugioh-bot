/**
 * DuelCam first-time setup help: the closed lists that go over the wire, and the pure rules that both sides use.
 * Only these values, a browser family, seat numbers and timestamps are shared. No free text, no device or deck names,
 * no error text. Safe for the client and the server.
 */
export const SETUP_STEPS = ["open", "allow", "picture", "aim", "deck", "ready"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
export const SETUP_PROBLEMS = ["waiting-page", "link-expired", "link-error", "page-open", "page-closed", "permission", "blocked",
  "in-use", "no-camera", "no-connection", "no-picture", "slow", "frozen", "stopped"] as const;
export type SetupProblem = (typeof SETUP_PROBLEMS)[number];
export const BROWSERS = ["chrome", "edge", "firefox", "safari", "other"] as const;
export type Browser = (typeof BROWSERS)[number];
/** What the webcam page itself can see. The lobby cannot see these until the picture arrives. */
export const CAM_STATES = ["page-open", "link-error", "connecting", "permission", "blocked", "in-use", "no-camera", "no-connection", "sending", "slow", "closed"] as const;
export type CamState = (typeof CAM_STATES)[number];
export const TIP_IDS = ["use-webcam", "check-browser", "open-again", "start-camera", "answer-prompt", "allow-camera", "close-apps",
  "plug-camera", "keep-tab", "check-internet", "aim-mat", "more-light", "try-card", "deck-optional", "press-ready"] as const;
export type TipId = (typeof TIP_IDS)[number];
export const TIP_REPLIES = ["fixed", "stuck"] as const;
export type TipReply = (typeof TIP_REPLIES)[number];

export type SetupNow = { step: SetupStep; problem: SetupProblem | null };
/** One seat's setup, as the table reads it. */
export type SetupView = SetupNow & {
  seat: number;
  /** When this step and problem started (server time, ms). */
  since: number;
  /** The webcam page's own last report, so the player's lobby can merge it with what it sees. */
  cam: CamState | null;
  browser: Browser | null;
  /** When the player asked for help; null when they did not. */
  asked: number | null;
  /** `ref` names this one tip: an answer must carry it. The sender is the seat and the user together. */
  tip: { ref: number; id: TipId; fromSeat: number; fromUserId: number; at: number; reply: TipReply | null } | null;
  /** The viewer's tips to this seat are off. */
  muted: boolean;
  /** On the viewer's own seat: tips from someone are off. */
  hasMutes: boolean;
};

export const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === "string" && (list as readonly string[]).includes(value);
export const stepIndex = (step: SetupStep) => SETUP_STEPS.indexOf(step);

const CAM_NOW: Record<CamState, SetupNow> = {
  "page-open": { step: "allow", problem: "page-open" },
  "link-error": { step: "open", problem: "link-error" },
  connecting: { step: "allow", problem: null },
  permission: { step: "allow", problem: "permission" },
  blocked: { step: "allow", problem: "blocked" },
  "in-use": { step: "allow", problem: "in-use" },
  "no-camera": { step: "allow", problem: "no-camera" },
  "no-connection": { step: "picture", problem: "no-connection" },
  sending: { step: "picture", problem: "no-picture" },
  slow: { step: "picture", problem: "slow" },
  closed: { step: "open", problem: "page-closed" },
};

/** The webcam page knows the camera stopped. This beats a lobby that still reads Aim or Ready from before. */
const CAM_FAILED: ReadonlySet<CamState> = new Set(["link-error", "blocked", "in-use", "no-camera", "no-connection", "closed"]);

/** The player's present step: what the lobby sees, made more exact by the webcam page. The caller drops an old report. */
export function resolveSetup(lobby: SetupNow, cam: CamState | null | undefined): SetupNow {
  if (!cam) return lobby;
  if (CAM_FAILED.has(cam)) return CAM_NOW[cam];
  // The picture is here: the webcam page can only add that the link is slow.
  if (stepIndex(lobby.step) >= stepIndex("aim")) return cam === "slow" && !lobby.problem ? { step: lobby.step, problem: "slow" } : lobby;
  if (lobby.problem === "frozen") return lobby;
  return CAM_NOW[cam];
}

export type LobbyInput = {
  /** "No camera": the camera steps do not apply. */ manual: boolean;
  /** The webcam runs in the browser page (Discord blocks the camera in the Activity). */ companion: boolean;
  /** The picture of this camera is on screen. */ live: boolean;
  health: "ok" | "slow" | "frozen";
  /** The webcam link of this seat. */ pair: "none" | "waiting" | "expired" | "paired";
  /** The player stopped the webcam. */ stopped: boolean;
  /** The card reader test worked, or the player passed it. */ aimed: boolean;
  /** A deck is seated, or the player passed it. */ deckDone: boolean;
};

/** What the lobby itself can tell about this player's step. */
export function lobbySetup(input: LobbyInput): SetupNow {
  const after = (): SetupStep => !input.aimed ? "aim" : !input.deckDone ? "deck" : "ready";
  if (input.manual) return { step: input.deckDone ? "ready" : "deck", problem: null };
  if (input.health === "frozen") return { step: "picture", problem: "frozen" };
  if (input.live) return { step: after(), problem: input.health === "slow" ? "slow" : null };
  if (!input.companion) return { step: "allow", problem: null };
  if (input.pair === "paired") return { step: "picture", problem: "no-picture" };
  if (input.pair === "waiting") return { step: "open", problem: "waiting-page" };
  if (input.pair === "expired") return { step: "open", problem: "link-expired" };
  return { step: "open", problem: input.stopped ? "stopped" : null };
}

/** Problems that the player cannot pass by waiting. */
const HARD: ReadonlySet<SetupProblem> = new Set(["link-expired", "link-error", "page-closed", "blocked", "in-use", "no-camera", "no-connection", "frozen", "stopped"]);
export const isHardProblem = (problem: SetupProblem | null) => !!problem && HARD.has(problem);
/** After this time on one step, help is offered to the player. */
export function stuckAfterMs(now: SetupNow): number {
  if (isHardProblem(now.problem)) return 10_000;
  if (now.step === "aim") return 90_000;
  if (now.step === "deck" || now.step === "ready") return Number.POSITIVE_INFINITY;
  return 45_000;
}
/** Another player may send a tip only to a player who needs one. */
export const mayTip = (now: SetupNow, asked: boolean, ageMs: number) => asked || isHardProblem(now.problem) || ageMs >= stuckAfterMs(now);

export const STEP_TITLE: Record<SetupStep, string> = {
  open: "Open the webcam page", allow: "Allow the camera", picture: "Picture arrives",
  aim: "Aim at the mat", deck: "Choose a deck", ready: "Press Ready",
};
export const STEP_SHORT: Record<SetupStep, string> = { open: "Webcam page", allow: "Allow camera", picture: "Picture", aim: "Aim", deck: "Deck", ready: "Ready" };
export const OPTIONAL_STEPS: ReadonlySet<SetupStep> = new Set(["aim", "deck"]);

/** What the others read about this player. */
export function statusText({ step, problem }: SetupNow): string {
  switch (problem) {
    case "waiting-page": return "Opening the webcam page";
    case "link-expired": return "The webcam link ran out";
    case "link-error": return "The webcam page cannot read the link";
    case "page-open": return "Opened the webcam page";
    case "page-closed": return "Closed the webcam tab";
    case "permission": return "Waiting for camera permission";
    case "blocked": return "Camera blocked in the browser";
    case "in-use": return "Camera in use by another app";
    case "no-camera": return "No camera found";
    case "no-connection": return "The camera cannot connect";
    case "no-picture": return "Connected, no picture yet";
    case "slow": return "Connection is slow";
    case "frozen": return "The picture stopped";
    case "stopped": return "Camera stopped";
    default:
  }
  switch (step) {
    case "open": return "Has not opened the webcam page";
    case "allow": return "Turning on the camera";
    case "picture": return "Connecting the camera";
    case "aim": return "Picture is live, aiming at the mat";
    case "deck": return "Picture is live, choosing a deck";
    case "ready": return "Set up, not ready yet";
  }
}

export const TRY_AGAIN = "Then press Try again on the webcam page.";
export function tipText(id: TipId, browser: Browser | null): string {
  switch (id) {
    case "use-webcam": return "Press Use webcam on the camera picture.";
    case "check-browser": return "Look in your web browser. If Discord asks, choose to open the link.";
    case "open-again": return "Press Open again in Discord to get a new webcam link.";
    case "start-camera": return "Press Start camera on the webcam page.";
    case "answer-prompt":
      return browser === "firefox" ? "Firefox asks for the camera. Press Allow, and let it remember the choice."
        : browser === "safari" ? "Safari asks for the camera. Press Allow."
        : "Your browser asks for the camera near the address bar. Choose Allow.";
    case "allow-camera":
      return browser === "firefox" ? `Click the crossed-out camera icon left of the address and remove the block. ${TRY_AGAIN}`
        : browser === "safari" ? `In the Safari menu, open Settings for This Website and set Camera to Allow. ${TRY_AGAIN}`
        : browser === "edge" ? `Click the camera or lock icon in the address bar and set Camera to Allow. ${TRY_AGAIN}`
        : browser === "chrome" ? `Click the camera icon in the address bar and choose Allow. ${TRY_AGAIN}`
        : `Open the site settings from the address bar and set Camera to Allow. ${TRY_AGAIN}`;
    case "close-apps": return `Close other apps that use the camera, and turn off your Discord video. ${TRY_AGAIN}`;
    case "plug-camera": return `Check that the webcam is plugged in. ${TRY_AGAIN}`;
    case "keep-tab": return "Keep the webcam tab open. You can put it behind Discord.";
    case "check-internet": return "Stop downloads and streams that use your internet.";
    case "aim-mat": return "Put the camera above your mat, looking down, with your whole field in view.";
    case "more-light": return "Add light and move lamps so that your cards have no glare.";
    case "try-card": return "Put one card face up and click it on your picture.";
    case "deck-optional": return "A deck is optional. You can skip it.";
    case "press-ready": return "Press Ready when you are set.";
  }
}

/** The ready-made tips that fit this exact step, best first. */
export function tipsFor({ step, problem }: SetupNow): TipId[] {
  switch (problem) {
    case "waiting-page": return ["check-browser", "open-again"];
    case "link-expired": case "link-error": return ["open-again"];
    case "page-closed": return ["open-again", "keep-tab"];
    case "stopped": return ["use-webcam"];
    case "page-open": return ["start-camera"];
    case "permission": return ["answer-prompt"];
    case "blocked": return ["allow-camera"];
    case "in-use": return ["close-apps"];
    case "no-camera": return ["plug-camera"];
    case "no-connection": return ["check-internet", "open-again"];
    case "no-picture": case "frozen": return ["keep-tab", "open-again"];
    case "slow": return ["check-internet", "keep-tab"];
    default:
  }
  switch (step) {
    case "open": return ["use-webcam"];
    case "allow": return ["answer-prompt", "keep-tab"];
    case "picture": return ["keep-tab", "open-again"];
    case "aim": return ["aim-mat", "try-card", "more-light"];
    case "deck": return ["deck-optional"];
    case "ready": return ["press-ready"];
  }
}

/** What the player themselves should do now: one plain instruction. */
export function ownText({ step, problem }: SetupNow, browser: Browser | null): string {
  switch (problem) {
    case "waiting-page": return "Look in your web browser. The webcam page opens there.";
    case "link-expired": return "The webcam link ran out. Press Open again.";
    case "link-error": return "The webcam page cannot read the link. Press Open again.";
    case "page-closed": return "The webcam tab is closed. Press Open again.";
    case "stopped": return "Your camera is off. Press Use webcam.";
    case "page-open": return "On the webcam page, press Start camera.";
    case "permission": return "In the webcam tab, press Allow when the browser asks for the camera.";
    case "blocked": return tipText("allow-camera", browser);
    case "in-use": return tipText("close-apps", browser);
    case "no-camera": return tipText("plug-camera", browser);
    case "no-connection": return `The webcam page cannot connect. Check your internet. ${TRY_AGAIN}`;
    case "no-picture": return "The camera is connected. The picture comes in a moment.";
    case "slow": return "Your connection is slow. Stop downloads and keep the webcam tab open.";
    case "frozen": return "Your picture stopped. Look at the webcam tab.";
    default:
  }
  switch (step) {
    case "open": return "Press Use webcam. The webcam page opens in your browser.";
    case "allow": return "Allow the camera in the webcam tab.";
    case "picture": return "The camera is connecting. Keep the webcam tab open.";
    case "aim": return "Point the camera at your mat. Click a face-up card on your picture to test the reader.";
    case "deck": return "A deck helps the camera read your cards. It is optional.";
    case "ready": return "Your setup is complete. Press Ready.";
  }
}

const STAGE_PROBLEMS: ReadonlySet<SetupProblem> = new Set(["permission", "blocked", "in-use", "no-camera", "no-connection"]);
/** The lobby's empty camera stage, when the webcam page said why there is no picture. Null: the stage keeps its own text. */
export function stageText(now: SetupNow | undefined, browser: Browser | null | undefined) {
  return now?.problem && STAGE_PROBLEMS.has(now.problem) ? { title: statusText(now), body: ownText(now, browser ?? null) } : null;
}

export function browserFamily(userAgent: string): Browser {
  return /Edg(e|A|iOS)?\//.test(userAgent) ? "edge" : /(Firefox|FxiOS)\//.test(userAgent) ? "firefox"
    : /(Chrome|Chromium|CriOS)\//.test(userAgent) ? "chrome" : /Safari\//.test(userAgent) ? "safari" : "other";
}
export const BROWSER_NAME: Record<Browser, string> = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari", other: "another browser" };
