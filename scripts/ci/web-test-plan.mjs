import { readFileSync } from "node:fs";
import { balanceFiles } from "./test-shards.mjs";

export const WEB_FULL_SHARDS = 5;
export const WEB_DATA_SHARDS = 3;
export const WEB_TIMING_LANE = `web-${WEB_FULL_SHARDS}-shards`;

const timing = JSON.parse(readFileSync(new URL("./test-timings/web.json", import.meta.url), "utf8"));
// PR job logs report test time. Allow for setup and imports when the snapshot
// came from those logs instead of the timing reporter.
const estimates = Object.fromEntries(Object.entries(timing.files).map(([file, seconds]) =>
  [file, seconds + (timing.fileOverhead ?? 0)]));

export function webTestPlan(files, count, { full = false } = {}) {
  // Keep a small headroom reserve on shard 1 so the slowest file lands on a later shard.
  const reserve = full ? 15 : 0;
  const shards = balanceFiles(files, count, estimates, 5, [reserve]);
  shards[0].seconds -= reserve;
  return shards;
}
