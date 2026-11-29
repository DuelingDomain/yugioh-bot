// Browser cache for the vision models: one SHA-256-checked copy per url and hash. No onnxruntime import, so the lobby can load it cheaply.
import type { GameProfile, ModelVariant } from './types';
/** Models are 25 MB or more; the browser keeps one verified copy per url and hash, so a later visit reads from disk, not the network. */
const MODEL_CACHE = 'vision-models-v1';
export const hexSha256 = async (bytes: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
const openModelCache = async () => { try { return typeof caches === 'undefined' ? undefined : await caches.open(MODEL_CACHE); } catch { return undefined; } };
const absoluteUrl = (input: RequestInfo | URL): string => {
  const text = input instanceof Request ? input.url : String(input);
  try { return new URL(text, globalThis.location?.href).href; } catch { return text; }
};
/** One reader of a cached copy: undefined when there is none or it fails the check (and is then dropped). */
async function cachedModel(cache: Cache | undefined, key: string, expected: string): Promise<Response | undefined> {
  if (!cache) return;
  try {
    const hit = await cache.match(key);
    if (hit) {
      const bytes = await hit.arrayBuffer();
      if (await hexSha256(bytes) === expected) return new Response(bytes);
      await cache.delete(key);
    }
  } catch { /* a broken cache falls back to the network */ }
}
/** One download per model across the page, its workers and other tabs: the Web Locks API makes a second fetch wait, then read the first one's cache entry. Without locks the fetches run on their own. */
async function underModelLock<T>(key: string, signal: AbortSignal | null | undefined, run: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as { locks?: { request<R>(name: string, options: { signal?: AbortSignal }, callback: () => Promise<R>): Promise<R> } } | undefined)?.locks;
  return locks ? locks.request(`vision-model:${key}`, signal ? { signal } : {}, run) : run();
}
/** The model's bytes, from the cache or the network. Both routes check the pinned SHA-256; a cached copy that fails it is dropped and fetched again. */
export async function fetchModelChecked(input: RequestInfo | URL, expected: string, init?: RequestInit): Promise<Response> {
  // The page passes absolute urls and the worker relative ones: both name one cache entry and one lock.
  const cache = await openModelCache(), key = `${absoluteUrl(input)}#${expected}`;
  const hit = await cachedModel(cache, key, expected);
  if (hit) return hit;
  return underModelLock(key, init?.signal, async () => {
    // A download that finished while this one waited for the lock is in the cache now.
    const stored = await cachedModel(cache, key, expected);
    if (stored) return stored;
    const response = await fetch(input, init);
    if (!response.ok) return response;
    const bytes = await response.arrayBuffer();
    if (await hexSha256(bytes) !== expected) throw new Error(`Model checksum mismatch: ${String(input)}`);
    // Stored only after the check, and never allowed to fail the load. The lock is held until it is stored.
    if (cache) await cache.put(key, new Response(bytes.slice(0))).catch(() => {});
    return new Response(bytes);
  });
}
/** Lobby warm-up: download and verify the models the reader will need, so the first card read does not wait for them. Errors are ignored.
 *  Skipped on Save-Data connections (the reader still fetches on demand). A model already stored under its url and hash is not fetched again; the reader rechecks its hash on use. */
export async function warmModelCache(profile: GameProfile, gpu = typeof navigator !== 'undefined' && 'gpu' in navigator): Promise<void> {
  if ((globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData) return;
  const variants = (m: { webgpu?: ModelVariant }) => gpu && m.webgpu ? [m.webgpu, ...(m.webgpu.fp32 ? [m.webgpu.fp32] : [])] : [];
  const models = [profile.detector, profile.embedding].flatMap(m => [{ url: m.url, sha256: m.sha256 }, ...variants(m)]);
  await warmModels(models);
}
/** Lobby warm-up for the Hybrid reader: its two models and four data files (about 32 MB). The same rules as warmModelCache. */
export async function warmHybridCache(): Promise<void> {
  if ((globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData) return;
  const { HYBRID_ASSETS, duelSightModel, lightModel } = await import('./hybrid-models');
  await warmModels([...Object.values(HYBRID_ASSETS), duelSightModel, lightModel].map(m => ({ url: m.url, sha256: m.sha256 })));
}
async function warmModels(models: { url: string; sha256: string }[]): Promise<void> {
  const cache = await openModelCache();
  for (const model of models) {
    try {
      const url = new URL(model.url, globalThis.location?.href).href;
      if (cache && await cache.match(`${url}#${model.sha256}`)) continue;
      await fetchModelChecked(url, model.sha256, { signal: AbortSignal.timeout(120_000) });
    } catch { /* the reader fetches it again when needed */ }
  }
}
