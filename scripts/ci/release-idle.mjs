import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { confirmedDeployment, latestDeployment } from "./tested-main-base.mjs";

// Both the wait and the last check before gh pr merge read full pages of runs.
export const gh = (...args) => execFileSync("gh", args, {
  encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 8 * 1024 * 1024,
});

export { confirmedDeployment };

export function productionSha(api) {
  return latestDeployment(api)?.sha;
}

export function releaseBusy(api) {
  // An older dispatch waiting for approval may be outside the latest 100 runs.
  // Ask in the order a run moves, so one that starts between two requests is still seen.
  for (const status of ["requested", "waiting", "pending", "queued", "in_progress"]) {
    const { workflow_runs: runs, total_count } = api(`actions/runs?branch=main&status=${status}&per_page=100`);
    if (total_count > runs.length || runs.some(run => run.path === ".github/workflows/deploy.yml" ||
        (run.path === ".github/workflows/test.yml" && run.event === "push"))) return true;
  }
  return false;
}

export function releaseIdle(api) {
  const main = api("branches/main").commit.sha;
  if (!/^[0-9a-f]{40}$/.test(main) || releaseBusy(api)) return false;
  // Also covers the gap between Test and Deploy, a failed push and a rollback.
  return productionSha(api) === main && api("branches/main").commit.sha === main;
}

export async function waitForRelease(api, suite, pause = delay) {
  for (let minute = 0; minute < (suite ? 3 : 70); minute++) {
    if (suite ? !releaseBusy(api) : releaseIdle(api)) return;
    if (minute % 10 === 0) console.log("Waiting for the current main release.");
    await pause(60_000);
  }
  if (!suite) throw new Error("Release still busy or main is not deployed. Rerun after recovery.");
  console.log("Yield limit reached. Running Full Suite.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = path => JSON.parse(gh("api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`));
  const command = process.argv[2];
  if (command === "target") {
    const { workflow_run } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const deployment = confirmedDeployment(api, workflow_run);
    if (deployment) appendFileSync(process.env.GITHUB_OUTPUT, `commit=${deployment.sha}\n`);
  } else if (command === "current") {
    const sha = productionSha(api);
    if (!sha) throw new Error("No confirmed production release");
    appendFileSync(process.env.GITHUB_OUTPUT, `commit=${sha}\n`);
  } else if (command === "yield" || command === "wait") {
    await waitForRelease(api, command === "yield");
  } else throw new Error("Expected target, current, yield or wait");
}
