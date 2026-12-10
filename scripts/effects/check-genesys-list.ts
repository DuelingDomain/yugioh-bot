/**
 * Effect-tagging guard: download the Genesys metadata once and check that its points
 * mapping is a bundled verified Konami list. An unverified mapping is expected after
 * each new set until a person checks the official table, so it is a warning, not a
 * pipeline failure: the caller defers effect/bridge publication and keeps old points.
 * Malformed data and fetch failures still fail.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GENESYS_POINTS_SOURCE_URL, parseGenesysPointsResponse, parseGenesysPointsSnapshot } from "@yugidraft/shared/services";

const { values } = parseArgs({ options: { save: { type: "string" } } });
if (!values.save) throw new Error("Pass --save PATH for the downloaded metadata");
const response = await fetch(GENESYS_POINTS_SOURCE_URL, { signal: AbortSignal.timeout(120_000), redirect: "error" });
if (!response.ok) throw new Error(`Genesys metadata download failed: ${response.status}`);
const bytes = Buffer.from(await response.arrayBuffer());
writeFileSync(values.save, bytes);
const payload = JSON.parse(bytes.toString("utf8"));
let verified = true, reason = "";
try { parseGenesysPointsSnapshot(payload); }
catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (!/unverified points mapping/.test(message)) throw error;
  verified = false; reason = message;
}
const revision = parseGenesysPointsResponse(payload, 0).revision;
const output = process.env.GITHUB_OUTPUT;
if (output) appendFileSync(output, `verified=${verified}\nrevision=${revision}\n`);
if (verified) console.log(`Genesys points list verified (${revision}).`);
else {
  console.log(`::warning title=Genesys points list not verified::${reason} Effect and bridge publication is deferred; paid tags stay in the ledger.`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    "## Genesys points list not verified", "",
    `YGOPRODeck now returns an unknown points mapping (\`${revision}\`).`,
    "Effect tags and bridges are not published in this run. Previous points are kept.",
    "Follow docs/architecture/card-data/genesys-points.md#checking-a-list-update.", "",
  ].join("\n"));
}
