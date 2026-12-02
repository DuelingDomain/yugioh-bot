/**
 * Keep a background camera page working while another window (Discord) covers it. On Windows Chrome treats a covered
 * window as hidden and slows main-thread timers to once a second, later once a minute. Timers inside a dedicated
 * worker are not slowed like that, so polls and checks tick on time. A held Web Lock keeps Chrome from freezing the tab.
 * An active WebRTC connection (the LiveKit publish) already exempts the page from the strongest timer throttling.
 */
export function workerInterval(tick: () => void, ms: number): () => void {
  let worker: Worker | undefined; let url = "";
  try {
    url = URL.createObjectURL(new Blob([`setInterval(()=>postMessage(0),${Math.max(250, Math.round(ms))});`], { type: "text/javascript" }));
    worker = new Worker(url); worker.onmessage = () => tick();
  } catch {
    // No workers (strict CSP, old browser): a normal timer, which the browser may slow in the background.
    if (url) URL.revokeObjectURL(url);
    const timer = setInterval(tick, ms); return () => clearInterval(timer);
  }
  return () => { worker?.terminate(); URL.revokeObjectURL(url); };
}

/** Holds a Web Lock until the returned function runs. Browsers without Web Locks: nothing to hold. */
export function holdWebLock(name: string): () => void {
  let release: () => void = () => undefined;
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return release;
  const held = new Promise<void>(done => { release = done; });
  void locks.request(name, () => held).catch(() => undefined);
  return () => release();
}
