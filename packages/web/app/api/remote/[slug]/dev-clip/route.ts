import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isOwnerUser } from "@yugidraft/shared/access/owner-access";
import { recordingsDir } from "@/lib/remote/recordings-server";
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";

export const runtime = "nodejs";

// Owner-only diagnostic clips (`.ddclip`): the last 30 s of the owner's own mat camera and watcher events.
const MAX_BYTES = 32 * 1024 * 1024;
const KEEP_CLIPS = 30;
const KEEP_BYTES = 512 * 1024 * 1024;
const CLIP_ID = /^clip-[a-zA-Z0-9_-]+\.ddclip$/;
const clipsDir = () => join(recordingsDir(), "dev-clips");
const forbidden = () => remoteJson({ error: "Owner only" }, 403);

/** The body, read up to the cap, so a large or never-ending upload cannot fill memory. Null when it is too large. */
async function readCapped(request: Request): Promise<Buffer | null> {
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return null;
  const reader = request.body?.getReader(); if (!reader) return Buffer.alloc(0);
  const parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); return null; }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(parts);
}

/** Saved clips, newest first (the name starts with the time, so names sort by age). */
async function savedClips() {
  const dir = clipsDir();
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
  const clips: { id: string; bytes: number; createdAt: string }[] = [];
  for (const id of names.filter(name => CLIP_ID.test(name)).sort().reverse()) {
    const info = await stat(join(dir, id)).catch(() => null);
    if (info?.isFile()) clips.push({ id, bytes: info.size, createdAt: info.mtime.toISOString() });
  }
  return clips;
}

async function prune() {
  let count = 0, bytes = 0;
  for (const clip of await savedClips()) {
    count += 1; bytes += clip.bytes;
    if (count > KEEP_CLIPS || bytes > KEEP_BYTES) await rm(join(clipsDir(), clip.id), { force: true });
  }
}

async function save(id: string, data: Buffer) {
  const dir = clipsDir(), temp = join(dir, `${id}.tmp`);
  // The recording sweep removes empty folders, so the folder can go away between mkdir and write: try twice.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, join(dir, id));
      return;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      if (attempt || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  // The owner list itself, so an owner can also send from the DuelCam Activity (which has no other owner powers).
  if (!isOwnerUser(actor.userId)) return forbidden();
  try {
    const { slug } = await context.params;
    const { seat } = actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    if (seat === null) return forbidden();
    // A non-simple content type: another site cannot send this without a CORS preflight.
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/zip") return remoteJson({ error: "Send a .ddclip file" }, 415);
    const data = await readCapped(request);
    if (!data) return remoteJson({ error: "The clip is too large" }, 413);
    if (data.length < 4 || data.readUInt32LE(0) !== 0x04034b50) return remoteJson({ error: "Not a .ddclip file" }, 400);
    const id = `clip-${new Date().toISOString().replace(/[:.]/g, "-")}-u${actor.userId}-s${seat}-${randomBytes(4).toString("hex")}.ddclip`;
    await save(id, data);
    await prune();
    return remoteJson({ ok: true, id, bytes: data.length });
  } catch (error) { return remoteError(error); }
}

export async function GET(request: Request) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  // Reading clips keeps the usual rule: a DuelCam Activity session gets no owner powers.
  if (actor.source === "discord_activity" || !isOwnerUser(actor.userId)) return forbidden();
  try {
    const id = new URL(request.url).searchParams.get("id");
    if (id === null) return remoteJson({ clips: await savedClips() });
    if (!CLIP_ID.test(id)) return remoteJson({ error: "Invalid clip id" }, 400);
    const data = await readFile(join(clipsDir(), id)).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!data) return remoteJson({ error: "Not found" }, 404);
    return new Response(new Uint8Array(data), { headers: {
      "content-type": "application/zip", "content-length": String(data.length), "content-disposition": `attachment; filename="${id}"`,
      "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    } });
  } catch (error) { return remoteError(error); }
}
