/**
 * DuelCam first-time setup status: the closed lists that go over the wire, and the pure rules that both sides use.
 * Only these values, a browser family, seat numbers and a coarse wait time are shared. No free text, no device or deck
 * names, no error text. Safe for the client and the server.
 */
import { LOBBY_STEPS } from "./setup-steps";

export const SETUP_STEPS = ["open", "allow", "picture", "aim", "ready"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
export const SETUP_PROBLEMS = ["waiting-page", "link-expired", "link-error", "page-open", "page-closed", "permission", "blocked",
  "in-use", "no-camera", "no-connection", "no-picture", "slow", "frozen", "stopped"] as const;
export type SetupProblem = (typeof SETUP_PROBLEMS)[number];
export const BROWSERS = ["chrome", "edge", "firefox", "safari", "other"] as const;
export type Browser = (typeof BROWSERS)[number];
/** What the webcam page itself can see. The lobby cannot see these until the picture arrives. */
export const CAM_STATES = ["page-open", "link-error", "connecting", "permission", "blocked", "in-use", "no-camera", "no-connection", "sending", "slow", "closed"] as const;
export type CamState = (typeof CAM_STATES)[number];
/** What the lobby's own webcam preview can say (the website, and the Activity when Discord allows the camera). */
export type LocalCamera = "starting" | "permission" | "blocked" | "in-use" | "no-camera" | "stopped";

export type SetupNow = { step: SetupStep; problem: SetupProblem | null };
/** One seat's setup, as the table reads it. */
export type SetupStatus = SetupNow & {
  seat: number;
  /** The same step and problem for longer than is normal. The server decides, so a wrong clock on a PC changes nothing. */
  long: boolean;
  /** Whole minutes on this step and problem. */
  minutes: number;
};
/** What a seated player reads: also the webcam page's own last report, so the player's lobby can merge it with what it sees. */
export type SetupView = SetupStatus & { cam: CamState | null; browser: Browser | null };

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
export const cameraFailed = (cam: CamState | null | undefined) => !!cam && CAM_FAILED.has(cam);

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
  /** The camera is a separate page (the webcam page of the Activity, or a phone). */ companion: boolean;
  /** The lobby's own webcam preview, when it has something to say. */ local?: LocalCamera | null;
  /** The picture of this camera is on screen. */ live: boolean;
  health: "ok" | "slow" | "frozen";
  /** The webcam link of this seat. */ pair: "none" | "waiting" | "expired" | "paired";
  /** The player stopped the webcam. */ stopped: boolean;
  /** The card reader test worked, or the player passed it. */ aimed: boolean;
};

/** What the lobby itself can tell about this player's step. */
export function lobbySetup(input: LobbyInput): SetupNow {
  const after = (): SetupStep => input.aimed ? "ready" : "aim";
  if (input.manual) return { step: "ready", problem: null };
  // A stopped picture does not move the player back a step: their checklist still shows that step.
  if (input.health === "frozen") return { step: input.live ? after() : "picture", problem: "frozen" };
  if (input.live) return { step: after(), problem: input.health === "slow" ? "slow" : null };
  if (!input.companion) return !input.local ? { step: "open", problem: null } : { step: "allow", problem: input.local === "starting" ? null : input.local };
  if (input.pair === "paired") return { step: "picture", problem: "no-picture" };
  if (input.pair === "waiting") return { step: "open", problem: "waiting-page" };
  if (input.pair === "expired") return { step: "open", problem: "link-expired" };
  return { step: "open", problem: input.stopped ? "stopped" : null };
}

/** Problems that the player cannot pass by waiting. */
const HARD: ReadonlySet<SetupProblem> = new Set(["link-expired", "link-error", "page-closed", "blocked", "in-use", "no-camera", "no-connection", "frozen", "stopped"]);
export const isHardProblem = (problem: SetupProblem | null) => !!problem && HARD.has(problem);
/** Longer than this on one step and problem is a long wait, and the table shows it. */
export function longAfterMs({ step }: SetupNow): number {
  return step === "aim" ? 90_000 : step === "ready" ? 120_000 : 45_000;
}
/** How much a status stands out: a fault, something to look at, or normal. */
export function setupTone({ problem, long }: SetupNow & { long?: boolean }): "bad" | "wait" | "ok" {
  return isHardProblem(problem) ? "bad" : long || problem === "permission" || problem === "slow" ? "wait" : "ok";
}

/** A person reads the steps of `LOBBY_STEPS`. Inside them the lobby also knows where the camera is. `ready`: both steps are done. */
const PHASE: Record<SetupStep, number> = { open: 0, allow: 0, picture: 0, aim: 1, ready: 1 };
export const phaseOf = (step: SetupStep) => PHASE[step];
export const phaseTitle = (step: SetupStep) => LOBBY_STEPS[PHASE[step]]!;
export const phaseText = (step: SetupStep) => `Step ${PHASE[step] + 1} of ${LOBBY_STEPS.length}`;
export const OPTIONAL_STEPS: ReadonlySet<SetupStep> = new Set(["aim"]);

/** A phone is the camera: the words that name the webcam page or the webcam change. What is the same falls through. */
type PhoneWords = Partial<Record<SetupProblem | SetupStep, string>>;
const phoneWord = (words: PhoneWords, { step, problem }: SetupNow) => problem ? words[problem] : words[step];
const PHONE_STATUS: PhoneWords = {
  "waiting-page": "Opening the phone page", "link-expired": "The phone code ran out", "link-error": "The phone cannot read the link",
  "page-open": "Opened the phone page", "page-closed": "Closed the phone page", permission: "The phone asks for the camera",
  blocked: "The phone blocks the camera", "in-use": "Another app uses the phone camera", "no-camera": "No camera on the phone",
  "no-connection": "The phone cannot connect", open: "Has not scanned the code",
};
const PHONE_FIX: PhoneWords = {
  "waiting-page": "They must look at their phone.", "link-expired": "They must scan the new code.", "link-error": "They must scan the new code.",
  "page-closed": "They must scan the code again.", "page-open": "They must tap Start camera on their phone.",
  permission: "They must tap Allow on their phone.", blocked: "They must allow the camera on their phone.",
  "in-use": "They must close the other app on their phone.", "no-camera": "They must open the link in Safari or Chrome.",
  "no-connection": "They must check the Wi-Fi of their phone.", "no-picture": "They must keep the phone page open.",
  slow: "They must move their phone closer to the Wi-Fi.", frozen: "They must unlock their phone.",
  stopped: "They must scan the code again.", open: "They must scan the code with their phone.",
  allow: "They must allow the camera on their phone.", picture: "They must keep the phone page open.",
};
const PHONE_OWN: PhoneWords = {
  "waiting-page": "Look at your phone. The camera page opens there.",
  "link-expired": "The code ran out. Scan the new code with your phone.",
  "link-error": "Your phone cannot read the link. Scan the code again.",
  "page-closed": "The phone page is closed. Scan the code again.",
  stopped: "Your camera is off. Scan the code with your phone.",
  "page-open": "On your phone, tap Start camera.",
  permission: "On your phone, tap Allow.",
  blocked: "Allow the camera on your phone. The page on your phone shows how.",
  "in-use": "Close other apps that use the camera on your phone. Then tap Try again there.",
  "no-camera": "Your phone found no camera. Open the link in Safari or Chrome.",
  "no-connection": "Your phone cannot connect. Check its Wi-Fi.",
  "no-picture": "Your phone is connected. The picture comes in a moment.",
  slow: "Your phone connection is slow. Move the phone closer to the Wi-Fi.",
  frozen: "Your picture stopped. Unlock your phone.",
  open: "Scan the code with your phone.",
  allow: "Tap Allow on your phone.",
  picture: "Your phone is connecting. Keep its camera page open.",
  aim: "Point your phone at your mat. Click a face-up card on your picture to test the reader.",
};

/** What the others read about this player: the exact problem, or what the player does now. */
export function statusText(now: SetupNow, phone = false): string {
  const own = phone ? phoneWord(PHONE_STATUS, now) : undefined;
  if (own) return own;
  const { step, problem } = now;
  switch (problem) {
    case "waiting-page": return "Opening the webcam page";
    case "link-expired": return "The webcam link ran out";
    case "link-error": return "The webcam page cannot read the link";
    case "page-open": return "Opened the webcam page";
    case "page-closed": return "Closed the webcam tab";
    case "permission": return "The browser asks for the camera";
    case "blocked": return "Browser blocks the camera";
    case "in-use": return "Another app uses the camera";
    case "no-camera": return "No camera found";
    case "no-connection": return "The camera cannot connect";
    case "no-picture": return "Connected, no picture yet";
    case "slow": return "Connection is slow";
    case "frozen": return "The picture stopped";
    case "stopped": return "Camera stopped";
    default:
  }
  switch (step) {
    case "open": return "Has not started the camera";
    case "allow": return "Turning on the camera";
    case "picture": return "Connecting the camera";
    case "aim": return "Camera is on, aiming at the mat";
    case "ready": return "Set up, not ready yet";
  }
}

/** One short line for the others: what the player must do. */
export function fixText(now: SetupNow, phone = false): string {
  const own = phone ? phoneWord(PHONE_FIX, now) : undefined;
  if (own) return own;
  const { step, problem } = now;
  switch (problem) {
    case "waiting-page": return "They must look in their web browser.";
    case "link-expired": case "link-error": case "page-closed": return "They must open the webcam page again.";
    case "page-open": return "They must press Start camera on the webcam page.";
    case "permission": return "They must press Allow in their browser.";
    case "blocked": return "They must allow it in the address bar.";
    case "in-use": return "They must close that app, or turn off Discord video.";
    case "no-camera": return "They must plug in a webcam.";
    case "no-connection": return "They must check their internet and try again.";
    case "no-picture": return "They must keep the camera page open.";
    case "slow": return "They must stop downloads and streams.";
    case "frozen": return "They must check their camera page.";
    case "stopped": return "They must turn the camera on again.";
    default:
  }
  switch (step) {
    case "open": return "They must start their camera.";
    case "allow": return "They must allow the camera in their browser.";
    case "picture": return "They must keep the camera page open.";
    case "aim": return "They must show a face-up card to the camera.";
    case "ready": return "They must press Ready.";
  }
}

const TRY_AGAIN = "Then press Try again on the webcam page.";
function allowAgain(browser: Browser | null) {
  return browser === "firefox" ? "Click the crossed-out camera icon left of the address and remove the block."
    : browser === "safari" ? "In the Safari menu, open Settings for This Website and set Camera to Allow."
    : browser === "edge" ? "Click the camera or lock icon in the address bar and set Camera to Allow."
    : browser === "chrome" ? "Click the camera icon in the address bar and choose Allow."
    : "Open the site settings from the address bar and set Camera to Allow.";
}
/** What the player themselves should do now: one plain instruction. `local`: the camera is in this page, not on a webcam page. `phone`: it is their phone. */
export function ownText(now: SetupNow, browser: Browser | null, local = false, phone = false): string {
  const own = phone ? phoneWord(PHONE_OWN, now) : undefined;
  if (own) return own;
  const { step, problem } = now;
  const again = local ? "Then press Try again." : TRY_AGAIN;
  switch (problem) {
    case "waiting-page": return "Look in your web browser. The webcam page opens there.";
    case "link-expired": return "The webcam link ran out. Press Open again.";
    case "link-error": return "The webcam page cannot read the link. Press Open again.";
    case "page-closed": return "The webcam tab is closed. Open the webcam page again.";
    case "stopped": return "Your camera is off. Turn it on again.";
    case "page-open": return "On the webcam page, press Start camera.";
    case "permission": return "Press Allow when your browser asks for the camera.";
    case "blocked": return `${allowAgain(browser)} ${again}`;
    case "in-use": return `Close other apps that use the camera, and turn off your Discord video. ${again}`;
    case "no-camera": return `Check that the webcam is plugged in. ${again}`;
    case "no-connection": return `The webcam page cannot connect. Check your internet. ${again}`;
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
    case "ready": return "Your setup is complete. Press Ready.";
  }
}

const STAGE_PROBLEMS: ReadonlySet<SetupProblem> = new Set(["permission", "blocked", "in-use", "no-camera", "no-connection"]);
/**
 * The fault on the lobby's empty camera stage, when the webcam page said why there is no picture. Null: the stage keeps
 * its own text. What to do is said once, by the coach above the stage.
 */
export function stageText(now: SetupNow | undefined) {
  return now?.problem && STAGE_PROBLEMS.has(now.problem) ? statusText(now) : null;
}

/**
 * Runs the reports of one page one after the other, so an older one never arrives after a newer one. Each `send` reads
 * the state at the time it runs, and gives up after a while so that a lost request does not hold the next one.
 */
export function inOrder() {
  let last: Promise<unknown> = Promise.resolve();
  return (send: (signal: AbortSignal) => Promise<unknown> | undefined) => {
    last = last.then(() => {
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 8000);
      return Promise.resolve(send(stop.signal)).finally(() => clearTimeout(timer));
    }).catch(() => undefined); // The next report carries the state.
  };
}

export function browserFamily(userAgent: string): Browser {
  return /Edg(e|A|iOS)?\//.test(userAgent) ? "edge" : /(Firefox|FxiOS)\//.test(userAgent) ? "firefox"
    : /(Chrome|Chromium|CriOS)\//.test(userAgent) ? "chrome" : /Safari\//.test(userAgent) ? "safari" : "other";
}
