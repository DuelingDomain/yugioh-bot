import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRE_ERRATA_DIR = path.resolve(HERE, "../domain-core/pre-errata");
const scriptCache = new Map<string, string | null>();

/**
 * Returns the pre-errata Lua script text for an official card script name (e.g. "c83555666.lua")
 * when bundled under domain-core/pre-errata, or null if this card has no pre-errata override.
 */
export function readPreErrataScript(name: string): string | null {
  const base = path.basename(name);
  if (!/^c\d+\.lua$/.test(base)) return null;
  if (scriptCache.has(base)) return scriptCache.get(base) ?? null;
  const full = path.join(PRE_ERRATA_DIR, base);
  if (!fs.existsSync(full)) {
    scriptCache.set(base, null);
    return null;
  }
  const content = fs.readFileSync(full, "utf8");
  scriptCache.set(base, content);
  return content;
}
