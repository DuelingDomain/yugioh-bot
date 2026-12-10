import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isEngineIdentity, sameEngineIdentity, seatCountFor, sourceEngineChoice,
  type DuelEngineChoice, type DuelFormat, type DuelMode, type EngineIdentity, type ReplaySource,
} from "@yugidraft/shared/duels";
import { multiScriptsFolderHash, pinnedEngineVersion, resolveMultiScriptsDirectory } from "./multi-scripts.js";
import { readCoreCapabilities } from "./core-capabilities.js";
import { ENGINE_PROTOCOL_VERSION } from "./worker-protocol.js";

/** Runtime files that determine decoding, commands, script compatibility and board projection. */
export const ENGINE_HOST_RULE_FILES = [
  "engine", "views", "prompts", "worker", "worker-protocol", "journal-command", "journal-runner", "first-turn-draw",
  "answer-validation", "request-error",
  "legacy/engine", "legacy/views", "legacy/prompts", "legacy/script-compat", "cards", "domain-core", "core-capabilities",
  "multi-scripts", "chain-mode", "chain-options", "script-errors", "script-load-scope", "sort-response", "hand-identities", "log-lines", "text",
  "raw-messages", "attack-target-pick", "wasm-sync-export", "card-script-source", "card-script-hash", "practice-bot",
  "domain-action-prompts", "card-name-search",
  "engine-loop-error", "engine-resource-resolver", "legacy/index", "prompt-trace", "chain-activator", "target-names",
] as const;

/** Replay/fork compatibility version. Bump for engine/journal behavior changes.
 * Live play recovery deliberately does not gate on this version.
 */
// Version 6 redacts viewer log identities, including hints and target names, and requires proven public move sources.
// Genesys adds opt-in rules through saved settings; absent/null settings preserve the existing flags and views.
// Version 7 preserves Exodia's whole-table result in saved views and replays and removes elimination places (owner 2026-10-18).
// Version 8 preserves eligible Damage Step response windows in Auto and distinguishes all five damage sub-steps.
// Version 9 inverts client sort permutations; per-command metadata preserves historical sort bytes.
export const ENGINE_HOST_RULE_VERSION = "duel-rules-9";

export class EngineResourceUnavailableError extends Error {
  readonly code = "ENGINE_UNAVAILABLE_FOR_SOURCE";
  readonly status = 409;
  constructor(reason: string) {
    super(`Engine resources are not available: ${reason}.`);
    this.name = "EngineResourceUnavailableError";
  }
}

export interface EngineResources {
  identity: EngineIdentity;
  dataDirectory: string;
  bundleVersion: string;
  /** Manifest version before the multi overlay pin. */
  rawBundleVersion?: string;
  /** Server-selected current overlay. Never read a resource path from source data or a request. */
  multiScriptsDirectory?: string;
}

export interface ResourceOptions {
  mode: DuelMode;
  format?: DuelFormat;
  engine?: DuelEngineChoice;
  /** Internal worker handoff only; pin the folder selected before worker creation. */
  multiScriptsDirectory?: string;
}

const fileHashCache = new Map<string, { sig: string; hash: string }>();
function hashFile(path: string): string {
  const info = statSync(path);
  const sig = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const cached = fileHashCache.get(path);
  if (cached?.sig === sig) return cached.hash;
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (fileHashCache.size >= 256) fileHashCache.clear();
  fileHashCache.set(path, { sig, hash });
  return hash;
}

/** Hash actual files, not manifest claims. Used uncached by the worker as the exact creation gate. */
export function getCurrentEngineResources(dataDirectory: string, options: ResourceOptions): EngineResources {
  try {
    const directory = resolve(dataDirectory);
    const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as { bundleVersion?: unknown };
    if (typeof manifest.bundleVersion !== "string" || !manifest.bundleVersion.trim()) throw new Error("missing bundle version");
    const multi = seatCountFor(options.format ?? "1v1") > 2;
    const coreFamily = multi ? "multi" : options.engine ?? "pinned";
    const packageDirectory = dirname(fileURLToPath(import.meta.resolve("ocgcore-wasm/package.json")));
    const wrapperVersion = (JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8")) as { version: string }).version;
    const wasmName = multi ? (options.mode === "domain" ? "ocgcore.multi-domain.wasm" : "ocgcore.multi.wasm")
      : coreFamily === "legacy" ? (options.mode === "domain" ? "ocgcore.domain.legacy.wasm" : null)
      : options.mode === "domain" ? "ocgcore.domain.wasm" : "ocgcore.standard.wasm";
    const wasmHash = hashFile(wasmName ? join(directory, wasmName) : join(packageDirectory, "lib/ocgcore.sync.wasm"));
    // Include the patched decoder modules and Emscripten adapter used by the sync core.
    const wrapperHash = createHash("sha256").update(multiScriptsFolderHash(join(packageDirectory, "dist")))
      .update(hashFile(join(packageDirectory, "lib/ocgcore.sync.mjs"))).digest("hex");
    const scripts = join(directory, "card-scripts");
    const remaps = join(directory, "card-remaps.json");
    const overlay = multi ? options.multiScriptsDirectory ?? resolveMultiScriptsDirectory(directory) : null;
    if (multi && !overlay) throw new Error("missing current multi overlay");
    const multiOverlayHash = overlay ? multiScriptsFolderHash(overlay) : null;
    const capabilities = multi ? readCoreCapabilities(directory, wasmName!, wasmHash) : null;
    const identity: EngineIdentity = {
      version: 1, coreFamily, mode: options.mode, wasmHash, wrapperVersion, wrapperHash,
      protocolVersion: ENGINE_PROTOCOL_VERSION,
      cardDatabaseHash: hashFile(join(directory, "cards.cdb")),
      cardRemapsHash: existsSync(remaps) ? hashFile(remaps) : null,
      cardScriptsHash: multiScriptsFolderHash(scripts),
      domainScriptHash: options.mode === "domain" ? hashFile(join(scripts, coreFamily === "legacy" ? "domain.legacy.lua" : "domain.lua")) : null,
      multiOverlayHash,
      hostRuleVersion: `${ENGINE_HOST_RULE_VERSION}:${JSON.stringify(capabilities)}`,
    };
    if (!isEngineIdentity(identity)) throw new Error("invalid current engine identity");
    return { identity, dataDirectory: directory, rawBundleVersion: manifest.bundleVersion,
      bundleVersion: pinnedEngineVersion(manifest.bundleVersion, seatCountFor(options.format ?? "1v1"), multiOverlayHash),
      ...(overlay ? { multiScriptsDirectory: resolve(overlay) } : {}) };
  } catch {
    // Filesystem errors can contain private paths. Give callers one stable public error.
    throw new EngineResourceUnavailableError("the current engine resources are incomplete");
  }
}

/** Refuse before engine creation. Never assign today's identity to an old source. */
export function resolveEngineResourcesForSource(
  dataDirectory: string,
  source: Pick<ReplaySource, "session" | "bundleVersion" | "setup" | "engineIdentity">,
  current?: EngineResources,
  purpose: "replay" | "live-recovery" | "replay-verification" = "replay",
): EngineResources {
  if (purpose === "replay-verification") {
    const engine = sourceEngineChoice(source);
    const resources = current ?? getCurrentEngineResources(dataDirectory, { mode: source.session.mode, format: source.session.format, engine });
    const family = seatCountFor(source.session.format) > 2 ? "multi" : engine;
    if (resources.identity.coreFamily !== family || resources.identity.mode !== source.session.mode) {
      throw new EngineResourceUnavailableError("the source engine family is not installed");
    }
    return resources;
  }
  if (!isEngineIdentity(source.engineIdentity)) throw new EngineResourceUnavailableError("this game has no verified recorded engine identity");
  if (typeof source.setup?.firstTurnDraw !== "boolean"
    || (source.setup.scriptErrorMode !== "strict" && source.setup.scriptErrorMode !== "tolerant")) {
    throw new EngineResourceUnavailableError("the recorded engine rules are incomplete");
  }
  const engine = source.setup.engine ?? (source.setup.startupScripts?.length ? "pinned" : "legacy");
  const resources = current ?? getCurrentEngineResources(dataDirectory, { mode: source.session.mode, format: source.session.format, engine });
  const recorded = purpose === "live-recovery"
    ? { ...source.engineIdentity, hostRuleVersion: resources.identity.hostRuleVersion } : source.engineIdentity;
  if (source.bundleVersion !== resources.bundleVersion || !sameEngineIdentity(recorded, resources.identity)) {
    throw new EngineResourceUnavailableError("the engine changed or its recorded resources and runtime rules do not match");
  }
  return resources;
}

/** Repeat the check inside the worker, using the exact overlay passed by the server. */
export function verifyWorkerEngineIdentity(dataDirectory: string, options: ResourceOptions, expected: EngineIdentity): void {
  const current = getCurrentEngineResources(dataDirectory, options);
  if (!isEngineIdentity(expected) || !sameEngineIdentity(expected, current.identity)) {
    throw new EngineResourceUnavailableError("the engine resources changed before worker creation");
  }
}
