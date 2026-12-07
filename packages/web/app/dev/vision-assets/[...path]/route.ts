import { extname } from "node:path";
import { Readable } from "node:stream";
import { fxLabEnabled, visionAssetsEnabled } from "@/lib/fx-lab";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { remoteDuelViewerId, remoteDuelsEnabled, remoteDuelsForViewer, remoteHybridEnabledFor } from "@/lib/remote-duels";
import { contentEtag, etagMatches, openVisionAsset, statEtag } from "@/lib/vision-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIME_TYPES: Record<string, string> = {
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".onnx": "application/octet-stream",
  ".bin": "application/octet-stream",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/**
 * Generated assets stay outside public/ so request-time gates always apply. Image assets are preferred,
 * with VISION_DATA_DIR as the fallback.
 */
export async function GET(request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  if (!visionAssetsEnabled()) return new Response(null, { status: 404 });
  const { path } = await params;
  if (!path.length || path.some(part => !part || part === "." || part === ".." || /[/\\\0]/.test(part))) {
    return new Response(null, { status: 404 });
  }
  if (path[0] === "diagnostics" || path[0] === "hybrid-sources") return new Response(null, { status: 404 });
  const hybrid = path[0] === "hybrid";
  // The Discord Activity's card reader asks with no session (proxy.ts lets it through): do not read one for it.
  const activity = isDiscordActivityEnabled() && remoteDuelsEnabled();
  if (hybrid) {
    if (!(activity && process.env.REMOTE_HYBRID_USER_IDS === undefined)) {
      const userId = await remoteDuelViewerId();
      if (userId === null || !remoteHybridEnabledFor(userId)) {
        return new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
      }
    }
  } else if (!activity && !fxLabEnabled() && !await remoteDuelsForViewer()) {
    return new Response(null, { status: 404 });
  }
  const mime = ["LICENSE", "NOTICE"].includes(path.at(-1)!) ? "text/plain; charset=utf-8" : MIME_TYPES[extname(path.at(-1)!).toLowerCase()];
  if (!mime) return new Response(null, { status: 404 });

  let asset;
  try {
    asset = await openVisionAsset(path);
    if (!asset) return new Response(null, { status: 404 });
    const { file, stat, code } = asset;
    // Image assets use content hashes so clients revalidate against the deployed generation on every load.
    // Volume assets keep their size/mtime ETags and longer cache lifetime.
    const etag = code ? await contentEtag(asset) : statEtag(stat);
    const headers = new Headers({
      "Content-Type": mime,
      "Content-Length": String(stat.size),
      "Cache-Control": hybrid ? "private, no-store" : code ? "private, no-cache" : "private, max-age=3600, must-revalidate",
      "ETag": etag,
      "X-Content-Type-Options": "nosniff",
    });
    if (!code) headers.set("Last-Modified", stat.mtime.toUTCString());
    if (etagMatches(request.headers.get("if-none-match"), etag)) {
      await file.close();
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }
    if (request.method === "HEAD") {
      await file.close();
      return new Response(null, { headers });
    }
    const stream = file.createReadStream({ autoClose: true });
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { headers });
  } catch {
    await asset?.file.close().catch(() => {});
    return new Response(null, { status: 404 });
  }
}

export const HEAD = GET;
