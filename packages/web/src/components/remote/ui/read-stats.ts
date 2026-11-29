import { emptyReadCounts, type ReadCounts, type ReadOutcome, type ReadStats } from "@/lib/remote/read-stats";
import { recognitionBackendNow, recognitionCpuReason } from "./recognition-backend";

/** Counts of how this browser's card reads ended, by the seat whose card was read. Cheap: a few integers, no images. */
const counts = new Map<number, ReadCounts>();
export function noteRead(seat: number, outcome: ReadOutcome) {
  const row = counts.get(seat) ?? emptyReadCounts();
  row[outcome] += 1; counts.set(seat, row);
}
const where = (backend: string | undefined): "gpu" | "cpu" | "none" => backend === "webgpu" ? "gpu" : backend ? "cpu" : "none";
/** The reader, the backend of each part and the counts since the last call. Null when nothing was read. */
export function takeReadStats(): ReadStats | null {
  if (!counts.size) return null;
  const state = recognitionBackendNow();
  const viewed: Record<string, ReadCounts> = {};
  for (const [seat, row] of counts) viewed[String(seat)] = row;
  counts.clear();
  const detector = state.parts.find(part => part.part === "detector"), matcher = state.parts.find(part => part.part === "matcher");
  const reasons = state.parts.map(part => part.reason).filter(Boolean);
  const fallback = reasons.length ? reasons.join("; ") : state.backend === "wasm" && state.mode !== "cpu" ? recognitionCpuReason(state) : "";
  return { reader: state.reader, mode: state.mode, detector: where(detector?.backend ?? state.backend ?? undefined), matcher: where(matcher?.backend ?? state.backend ?? undefined), fallback, viewed };
}
const FLUSH_MS = 30_000;
/** Sends the counts now and every 30 s while the table is open. The reporter is the stop function; a failed send drops the counts. A 404 means the server has read stats off: the browser sends nothing more. */
export function startReadStats(slug: string): () => void {
  let off = false;
  const send = () => {
    if (off) return;
    const stats = takeReadStats(); if (!stats) return;
    void fetch(`/api/remote/${encodeURIComponent(slug)}/read-stats`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(stats), keepalive: true })
      .then(response => { if (response.status === 404) { off = true; counts.clear(); } }, () => undefined);
  };
  const timer = setInterval(send, FLUSH_MS);
  return () => { clearInterval(timer); send(); };
}
