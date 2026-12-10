/**
 * Effect-tagging guard: download the Genesys metadata once and check that its points
 * mapping is a bundled verified Konami list. The result is `status`:
 * - verified: publish as usual; the bridge rebuild reuses the saved download.
 * - unverified: a new set added points; a person must check the official table.
 * - unavailable: YGOPRODeck failed or sent bad data.
 * Both non-verified states warn and defer effect/bridge publication instead of
 * failing the run; previous points stay in use.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GENESYS_POINTS_SOURCE_URL, parseGenesysPointsResponse, parseGenesysPointsSnapshot } from "@yugidraft/shared/services";

const { values } = parseArgs({ options: { save: { type: "string" } } });
if (!values.save) throw new Error("Pass --save PATH for the downloaded metadata");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
let status: "verified" | "unverified" | "unavailable" = "verified", reason = "", revision = "";
try {
  const response = await fetch(GENESYS_POINTS_SOURCE_URL, { signal: AbortSignal.timeout(120_000), redirect: "error" });
  if (!response.ok) throw new Error(`Genesys metadata download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const payload = JSON.parse(bytes.toString("utf8"));
  revision = parseGenesysPointsResponse(payload, 0).revision;
  try { parseGenesysPointsSnapshot(payload); }
  catch (error) {
    if (!/unverified points mapping/.test(message(error))) throw error;
    status = "unverified"; reason = message(error);
  }
  writeFileSync(values.save, bytes);
} catch (error) {
  status = "unavailable"; reason = message(error);
}
const output = process.env.GITHUB_OUTPUT;
if (output) appendFileSync(output, `status=${status}\nverified=${status === "verified"}\nrevision=${revision}\n`);
if (status === "verified") console.log(`Genesys points list verified (${revision}).`);
else {
  const title = status === "unverified" ? "Genesys points list not verified" : "Genesys points source unavailable";
  console.log(`::warning title=${title}::${reason} Effect and bridge publication is deferred; paid tags stay in the ledger.`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    `## ${title}`, "",
    status === "unverified" ? `YGOPRODeck now returns an unknown points mapping (\`${revision}\`).` : `Reason: ${reason}`,
    "Effect tags and bridges are not published in this run. Previous points are kept.",
    status === "unverified" ? "Follow docs/architecture/card-data/genesys-points.md#checking-a-list-update." : "The next run tries again.", "",
  ].join("\n"));
}
