import { report } from "@yugidraft/shared/observability";
import { duelFxClock } from "../fx-clock";
import * as THREE from "three";
import { battleSeekMs, joinBattleClock } from "../battle-clock";
import { ArtStore } from "./art";
import { pixelRatioFor } from "./coords";
import { EFFECTS } from "./effects";
import type { FxEnv, FxInstance } from "./effects/base";
import { PostPass } from "./post";
import { FxKit, type ShaderName } from "./kit";
import type { Fx3dApi, Fx3dPalette, Fx3dPlayId, FxRequest } from "./types";
import { deckMasterFactory, warmDeckMaster } from "./effects/deckmaster-summon";

/**
 * The WebGL overlay: one transparent canvas over the whole board, an orthographic camera in CSS
 * pixels (see coords.ts), and a render loop that runs only while an effect is playing. This is the
 * only module that owns a renderer; it is loaded on demand (see loader.ts).
 */

const PIXEL_RATIO_CAP = 1.5;
/** Frame time (ms, smoothed) above which the canvas drops to lower quality once. */
const SLOW_FRAME_MS = 26;
const SLOW_FRAMES_BEFORE_DROP = 24;
const LOW_QUALITY = 0.6;
/** No effect may run longer than this, whatever its own duration says. */
const HARD_LIMIT_MS = 6000;
/** How far past its end an effect may run when frames stall before the timer ends it. */
const BACKSTOP_SLACK_MS = 600;
/** The page board never moves more than this far, whatever an effect asks for. */
const SHAKE_MAX_PX = 26;
const SHAKE_MAX_RAD = 0.03;
/** The element the page shake moves (the board). */
const FIELD_SELECTOR = "[data-duel-field]";

type Running = {
  instance: FxInstance;
  start: number;
  resolve: () => void;
  /** Wall-clock backstop: rAF does not run in a hidden tab, and the callers await this effect. */
  timer: number;
  /** Movement scale from the shake preference (0 = no board shake). */
  shake: number;
};

export type Fx3dEngineOptions = {
  /** Called when the canvas becomes unusable (context lost) or usable again. */
  onStatus?: (ready: boolean) => void;
};

export class Fx3dEngine implements Fx3dApi {
  /** Startup compilation completes before the loader publishes this engine. */
  warmed: Promise<void>;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly group = new THREE.Group();
  private readonly camera = new THREE.OrthographicCamera(0, 1, 1, 0, -1000, 1000);
  private readonly kit = new FxKit();
  private readonly art = new ArtStore((texture) => {
    if (this.ready) this.renderer.initTexture(texture);
  });
  private readonly post: PostPass;
  /** The board element the shake moves, and its inline transform before the shake. */
  private shaken: { el: HTMLElement; transform: string } | null = null;
  private readonly observer: ResizeObserver | null;
  private readonly running = new Set<Running>();
  private view = { w: 1, h: 1 };
  private raf = 0;
  private lost = false;
  private disposed = false;
  private warming = true;
  private quality = 1;
  private tilt = 0;
  private palette: Fx3dPalette = "v1";
  private slowFrames = 0;
  private smoothed = 16;
  private last = 0;

  constructor(
    private readonly host: HTMLElement,
    private readonly options: Fx3dEngineOptions = {},
  ) {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
      pointerEvents: "none",
      zIndex: "2",
    });
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: false,
      premultipliedAlpha: true,
      powerPreference: "default",
      stencil: false,
      depth: false,
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.autoClear = true;
    this.post = new PostPass(this.renderer);
    this.scene.add(this.group);
    canvas.addEventListener("webglcontextlost", this.onLost);
    canvas.addEventListener("webglcontextrestored", this.onRestored);
    host.appendChild(canvas);
    this.resize();
    this.observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.resize());
    this.observer?.observe(host);
    this.warmed = this.warmBattle();
  }

  get ready(): boolean {
    return !this.lost && !this.disposed && !this.warming;
  }

  /** Applies to effects that start after the call; a running effect keeps the tilt it began with. */
  setTableTilt(deg: number): void {
    this.tilt = Number.isFinite(deg) ? Math.max(-60, Math.min(60, deg)) : 0;
  }

  setPalette(palette: Fx3dPalette): void {
    this.palette = palette === "solid" ? "solid" : "v1";
  }

  prefetchArt(code: number, uploadEarly = false): void {
    if (this.ready) this.art.prefetch(code, uploadEarly);
  }

  play(id: Fx3dPlayId, request: FxRequest, signal?: AbortSignal): Promise<void> {
    if (!this.ready || signal?.aborted) return Promise.resolve();
    const factory = id === "summon:deckmaster" ? (request.deckmaster ? deckMasterFactory : undefined) : EFFECTS[id];
    if (!factory) return Promise.resolve();
    // The host may have been resized since the last frame: measure now, so rectangles land exactly.
    this.resize();
    const env: FxEnv = { kit: this.kit, group: this.group, view: this.view, quality: this.quality, art: this.art, post: this.post.uniforms, tilt: this.tilt, palette: this.palette };
    let instance: FxInstance;
    try {
      instance = factory(env, request);
    } catch (error) {
      report(error, { tags: { operation: "[fx3d] effect failed to start" } });
      return Promise.resolve();
    }
    if (request.artCode) this.art.prefetch(request.artCode);
    const now = duelFxClock.now();
    const start = id === "battle"
      ? request.clock ? joinBattleClock(request.clock, now)
        : now - battleSeekMs(request.startedAt ?? now - (request.skipMs ?? 0), now)
      : now - Math.min(600, Math.max(0, request.skipMs ?? 0));
    const limit = Math.min(instance.durationMs, HARD_LIMIT_MS) - (duelFxClock.now() - start);
    if (limit <= 0) {
      instance.dispose();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const run: Running = { instance, start, resolve, timer: 0, shake: Math.max(0, Math.min(1.6, request.shake ?? 1)) };
      run.timer = duelFxClock.setTimeout(() => {
        this.finish(run);
        if (this.running.size === 0) this.stop();
      }, Math.max(0, limit) + BACKSTOP_SLACK_MS);
      this.running.add(run);
      signal?.addEventListener(
        "abort",
        () => {
          this.finish(run);
          if (this.running.size === 0) {
            this.stop();
            this.draw();
          }
        },
        { once: true },
      );
      this.wake();
    });
  }

  private async warmBattle(): Promise<void> {
    this.warming = true;
    // Borrow one of every battle material, including signatures, shards and both particle modes.
    // Keep their programs in the kit's pools after warm-up so future counters reuse them.
    const names: ShaderName[] = ["ring", "ripple", "glow", "rune", "bolt", "arc", "flame", "haze", "decal", "shard", "sil"];
    const scene = new THREE.Scene();
    const meshes = names.map((name) => ({ name, mesh: this.kit.mesh(name) }));
    const particles = (["add", "solid"] as const).map((kind) => ({ kind, ...this.kit.particles(1, kind) }));
    for (const { mesh } of meshes) scene.add(mesh);
    const releaseDeckMaster = warmDeckMaster(scene);
    for (const { set } of particles) {
      set.points.geometry.setDrawRange(0, 1);
      scene.add(set.points);
    }
    try {
      if (typeof this.renderer.compileAsync === "function") {
        try { await this.renderer.compileAsync(scene, this.camera); }
        catch {
          if (!this.disposed && !this.lost) this.renderer.compile(scene, this.camera);
        }
      } else this.renderer.compile(scene, this.camera);
      if (!this.disposed && !this.lost) this.prepareBattle(scene);
    } catch (error) {
      if (!this.disposed) report(error, { tags: { operation: "[fx3d] battle warm-up failed" } });
    } finally {
      if (!this.disposed) {
        for (const { name, mesh } of meshes) this.kit.releaseMesh(name, mesh);
        for (const { kind, set } of particles) this.kit.releaseParticles(set, kind);
        releaseDeckMaster();
      } else scene.clear();
      this.warming = false;
      if (this.ready) this.options.onStatus?.(true);
    }
  }

  private prepareBattle(scene: THREE.Scene): void {
    const viewport = this.renderer.getViewport(new THREE.Vector4());
    const scissor = this.renderer.getScissor(new THREE.Vector4());
    const scissorTest = this.renderer.getScissorTest();
    try {
      // Use the canvas's output format: an offscreen target generates different shader variants.
      // A one-pixel draw initializes buffers/uniforms, then is cleared before paint.
      this.renderer.setViewport(0, 0, 1, 1);
      this.renderer.setScissor(0, 0, 1, 1);
      this.renderer.setScissorTest(true);
      this.renderer.render(scene, this.camera);
      this.renderer.clear();
    } catch (error) {
      report(error, { tags: { operation: "[fx3d] battle preparation failed" } });
    } finally {
      this.renderer.setViewport(viewport);
      this.renderer.setScissor(scissor);
      this.renderer.setScissorTest(scissorTest);
    }
  }

  cancelAll(): void {
    for (const run of [...this.running]) this.finish(run);
    this.stop();
    if (this.ready) this.draw();
  }

  private finish(run: Running): void {
    if (!this.running.delete(run)) return;
    duelFxClock.clearTimeout(run.timer);
    try {
      run.instance.dispose();
    } catch {
      // the pools drop whatever they still hold on dispose()
    }
    run.resolve();
    if (this.running.size === 0) this.releaseField();
  }

  private wake(): void {
    if (this.raf || this.disposed) return;
    this.last = performance.now();
    this.raf = duelFxClock.requestAnimationFrame(this.frame);
  }

  private stop(): void {
    if (this.raf) duelFxClock.cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private readonly frame = (now: number): void => {
    this.raf = 0;
    if (this.disposed || this.lost) return;
    const real = performance.now();
    const dt = real - this.last;
    this.last = real;
    this.watchSpeed(dt);
    const usesPost = [...this.running].some((run) => run.instance.usesPost);
    if (usesPost) this.post.reset();
    let shakeX = 0;
    let shakeY = 0;
    let shakeRot = 0;
    let postSec = 0;
    for (const run of [...this.running]) {
      const ms = now - run.start;
      if (ms >= run.instance.durationMs || ms >= HARD_LIMIT_MS) {
        this.finish(run);
        continue;
      }
      try {
        const sec = Math.max(0, ms) / 1000;
        run.instance.update(sec);
        if (run.instance.usesPost) postSec = Math.max(postSec, sec);
        if (run.instance.shake && run.shake > 0) {
          const s = run.instance.shake(sec);
          shakeX += s.x * run.shake;
          shakeY += s.y * run.shake;
          shakeRot += s.rot * run.shake;
        }
      } catch (error) {
        report(error, { tags: { operation: "[fx3d] effect failed" } });
        this.finish(run);
      }
    }
    this.applyShake(shakeX, shakeY, shakeRot);
    this.draw(usesPost ? postSec : null);
    // Idle means no frame request at all: the loop restarts on the next play().
    if (this.running.size > 0) this.raf = duelFxClock.requestAnimationFrame(this.frame);
  };

  /** `postSec` is set while an effect draws through the post pass (seconds of that effect), else null. */
  private draw(postSec: number | null = null): void {
    try {
      // Skip the expensive full-viewport FBM/chromatic post-pass when quality has dropped or not in High mode.
      const allowPost = this.quality >= 1 && this.host.closest("[data-quality]")?.getAttribute("data-quality") === "high";
      if (allowPost && postSec != null && this.post.render(this.scene, this.camera, postSec, this.view.w / this.view.h)) return;
      this.renderer.render(this.scene, this.camera);
    } catch (error) {
      report(error, { tags: { operation: "[fx3d] render failed" } });
    }
  }

  /**
   * One shake for the page board (CSS transform on [data-duel-field]) and for the canvas (post uShake),
   * so what the canvas draws stays on the cards below. Only while a running effect asks for it.
   */
  private applyShake(x: number, y: number, rot: number): void {
    const cx = Math.max(-SHAKE_MAX_PX, Math.min(SHAKE_MAX_PX, Number.isFinite(x) ? x : 0));
    const cy = Math.max(-SHAKE_MAX_PX, Math.min(SHAKE_MAX_PX, Number.isFinite(y) ? y : 0));
    const cr = Math.max(-SHAKE_MAX_RAD, Math.min(SHAKE_MAX_RAD, Number.isFinite(rot) ? rot : 0));
    // Canvas: the image moves by (cx, cy) in CSS px, y down. The post pass works in demo units, y up.
    const k = this.post.uniforms.uK.value / Math.max(1, this.view.h);
    this.post.uniforms.uShake.value.set(-cx * k, cy * k, cr);
    if (cx === 0 && cy === 0 && cr === 0) {
      this.releaseField();
      return;
    }
    if (!this.shaken) {
      const el = typeof document === "undefined" ? null : document.querySelector<HTMLElement>(FIELD_SELECTOR);
      if (!el) return;
      this.shaken = { el, transform: el.style.transform };
    }
    this.shaken.el.style.transform = `translate(${cx.toFixed(2)}px, ${cy.toFixed(2)}px) rotate(${cr.toFixed(5)}rad)`;
  }

  private releaseField(): void {
    if (!this.shaken) return;
    this.shaken.el.style.transform = this.shaken.transform;
    this.shaken = null;
  }

  /** One drop to lower quality when frames stay slow: pixel ratio 1 and fewer particles. */
  private watchSpeed(dt: number): void {
    if (this.quality < 1 || dt <= 0 || dt > 250) return;
    this.smoothed = this.smoothed * 0.85 + dt * 0.15;
    this.slowFrames = this.smoothed > SLOW_FRAME_MS ? this.slowFrames + 1 : 0;
    if (this.slowFrames >= SLOW_FRAMES_BEFORE_DROP) {
      this.quality = LOW_QUALITY;
      this.resize();
    }
  }

  private resize(): void {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    const ratio = this.quality < 1 ? 1 : pixelRatioFor(window.devicePixelRatio, PIXEL_RATIO_CAP);
    this.kit.dpr.value = ratio;
    if (w === this.view.w && h === this.view.h && ratio === this.renderer.getPixelRatio()) return;
    this.view.w = w;
    this.view.h = h;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(w, h, false);
    this.camera.left = 0;
    this.camera.right = w;
    this.camera.top = h;
    this.camera.bottom = 0;
    this.camera.updateProjectionMatrix();
  }

  private readonly onLost = (event: Event): void => {
    // Without preventDefault the browser never restores the context.
    event.preventDefault();
    this.lost = true;
    this.stop();
    for (const run of [...this.running]) this.finish(run);
    this.options.onStatus?.(false);
  };

  private readonly onRestored = (): void => {
    this.lost = false;
    this.resize();
    this.warmed = this.warmBattle();
  };

  dispose(): void {
    if (this.disposed) return;
    for (const run of [...this.running]) this.finish(run);
    this.disposed = true;
    this.stop();
    this.observer?.disconnect();
    this.canvas.removeEventListener("webglcontextlost", this.onLost);
    this.canvas.removeEventListener("webglcontextrestored", this.onRestored);
    this.releaseField();
    this.post.dispose();
    this.art.dispose();
    this.kit.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
    this.options.onStatus?.(false);
  }
}

export function createEngine(host: HTMLElement, options?: Fx3dEngineOptions): Fx3dEngine {
  return new Fx3dEngine(host, options);
}
