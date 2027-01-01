// Isolated stack for the phone camera test.
// Focused media stack: shared DB + actual ws + a Next production build (E2E_PHONE_DEV=1: Next dev). No engine, worker
// or external auth.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const directory = resolve(root, "packages/e2e/.stack-remote-phone");
// LIVEKIT_URL: a LiveKit server that is already running. Without it, Docker starts one on 7890-7892.
for (const port of [3436, 3437, 4437, ...(process.env.LIVEKIT_URL ? [] : [7890, 7891])]) await new Promise((done, fail) => {
  const probe = createServer(); probe.once("error", fail);
  probe.listen(port, () => probe.close(done));
});
mkdirSync(directory, { recursive: true });
process.env.E2E_WEB_PORT = "3436";
const { seedDatabase } = await import("./seed.mjs");
const { withPreservedFiles } = await import("./build.mjs");
const databasePath = resolve(directory, "phone.sqlite");
await seedDatabase({ databasePath });
const secret = process.env.E2E_AUTH_SECRET;
if (!secret || secret.length < 32) throw new Error("Use playwright.remote-phone.config.ts for throwaway auth");
const env = {
  ...process.env, DATABASE_PATH: databasePath, REMOTE_DUELS: "1", REMOTE_OPENING_ROLL: process.env.REMOTE_OPENING_ROLL ?? "0", REMOTE_CAMERA_GATE: process.env.REMOTE_CAMERA_GATE ?? "1",
  // The phone camera is for the owner list only; the test names its owner here.
  OWNER_USER_IDS: process.env.E2E_OWNER_USER_IDS ?? "",
  PHONE_CAMERA_USER_IDS: process.env.E2E_OWNER_USER_IDS ?? "",
  // The webcam companion link (`kind: "desktop"`) exists only when the Discord Activity is on.
  DISCORD_ACTIVITY_ENABLED: "1",
  DISCORD_GUILD_ID: "900000000000000001", DOTENV_CONFIG_PATH: resolve(directory, "none.env"),
  WS_INTERNAL_SECRET: secret, WS_PORT: "3437", WS_INTERNAL_PORT: "4437",
  WS_INTERNAL_URL: "http://127.0.0.1:4437", WEB_URL: "http://localhost:3436", NEXT_PUBLIC_WS_URL: "http://localhost:3437",
  E2E_AUTH: "1", CLERK_SECRET_KEY: "", NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "",
  REMOTE_VOICE_USERS: "", REMOTE_VOICE_DIAGNOSTICS_USERS: "",
  LIVEKIT_URL: process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7890",
  LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY ?? "devkey", LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET ?? "secret",
};
const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return; stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  const timer = setTimeout(() => { for (const child of children) if (child.exitCode === null) child.kill("SIGKILL"); }, 10_000);
  Promise.all(children.map(child => child.exitCode !== null ? Promise.resolve() : new Promise(done => child.once("exit", done))))
    .then(() => { clearTimeout(timer); process.exit(code); });
}
process.once("SIGTERM", () => stop()); process.once("SIGINT", () => stop());
function run(args, cwd) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit" }); children.push(child);
  child.once("error", () => stop(1)); child.once("exit", () => { if (!stopping) stop(1); });
  return child;
}
const webDirectory = resolve(root, "packages/web"), next = resolve(root, "node_modules/next/dist/bin/next");
const dev = process.env.E2E_PHONE_DEV === "1";
// A dev server compiles each route on its first visit; under load that fails the camera's time limits.
if (!dev && process.env.E2E_PHONE_SKIP_BUILD !== "1") await withPreservedFiles(["next-env.d.ts", "tsconfig.json"].map(file => resolve(webDirectory, file)), () => new Promise((done, fail) => {
  const build = spawn(process.execPath, [next, "build"], { cwd: webDirectory, env: { ...env, NODE_ENV: "production", SKIP_NEXT_TYPECHECK: "1" }, stdio: "inherit" });
  children.push(build);
  build.once("error", fail); build.once("exit", code => code === 0 ? done() : fail(new Error(`next build failed (${code})`)));
}));
if (!process.env.LIVEKIT_URL) {
  const sfu = spawn("docker", ["run", "--rm", "-p", "127.0.0.1:7890:7890/tcp", "-p", "127.0.0.1:7891:7891/tcp", "-p", "127.0.0.1:7892:7892/udp", "livekit/livekit-server:v1.13.11", "--dev", "--bind", "0.0.0.0", "--node-ip", "127.0.0.1", "--config-body", JSON.stringify({port:7890,rtc:{tcp_port:7891,udp_port:7892,use_external_ip:false},keys:{devkey:"secret"},logging:{level:"warn"}})], {stdio:"inherit"});
  children.push(sfu);sfu.once("error",()=>stop(1));sfu.once("exit",()=>{if(!stopping)stop(1);});
}
// The test stops and continues the ws server to make a camera removal that is not confirmed. One process, so no tsx CLI.
const ws = run(["--import", "tsx", "src/server.ts"], resolve(root, "packages/ws"));
writeFileSync(resolve(directory, "ws.pid"), String(ws.pid));
// Direct Next CLI avoids leaving npm's grandchildren behind when Playwright terminates the stack.
// Turbopack, like the production build: the webpack dev server rejects a global rule in room.module.css.
run([next, dev ? "dev" : "start", "-p", "3436"], webDirectory);
