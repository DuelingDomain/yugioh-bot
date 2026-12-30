import type {FieldIdentityEntry} from './field-gallery';
/** Data-only contracts: another game can supply these without changing the engine. */
/** Independent evidence for a calibrated field action. Times use the watcher clock. */
export interface FieldActionEvidence {
  basis: 'zoom' | 'pixel';
  settledAt?: number;
  emptyProofAt?: number;
}
export interface Point { x: number; y: number }
export interface FractionalBox { x: number; y: number; w: number; h: number }
export interface ConfidenceThresholds {
  score: number; margin: number; floor: number;
  second?: { score: number; margin: number }; cardBackMargin?: number;
}
export type RecognitionTier = 'sure' | 'not sure' | 'low match';
/** A WebGPU graph. `url` is half precision (needs shader-f16) unless `precision` is 'fp32'; `fp32` is the float32 graph for adapters without shader-f16 or a half-precision graph that fails. */
export interface ModelVariant { url: string; sha256: string; precision?: 'fp16' | 'fp32'; fp32?: { url: string; sha256: string } }
export interface WebGpuDiagnostics {
  navigatorGpu: boolean; secureContext: boolean; worker: boolean;
  adapter?: Record<string, string | boolean>; features?: string[];
  limits?: Record<string, number>; deviceLimits?: Record<string, number>;
  attempts: string[]; modelPath?: string;
}
export interface BackendStatus {
  backend: 'webgpu' | 'wasm'; fallbackReason?: string;
  readerNote?: string;
  /** Active reader engine when Hybrid is selected: 'current' when compatibility/fallback routes to legacy DINOv2, 'hybrid' when DuelSight/Light is active. */
  activeReader?: CardReader;
  /** Why Hybrid is currently delegating to Current (e.g. 'whole-card references', 'saved corrections'). */
  compatibilityReason?: string;
  models: { model: string; backend: 'webgpu' | 'wasm'; fallbackReason?: string; gpu?: WebGpuDiagnostics }[];
}
export interface IdentityEmbedding { values:number[]; space:'art-box'|'whole-card'; modelId?:string }
export interface PrepareOptions { priors?: RecognitionPriors; sessionGallery?: {cardId:string;embedding:IdentityEmbedding}[] }
export interface EmbeddingModelSpec {
  /** Only new readers opt in; untagged references belong to the current reader. */
  referenceTag?: string;
  preprocessing?: 'full128';
  cropSizeRounding?: boolean;
  /** Parity-checked alternate weights; does not change index identity. */
  webgpu?: ModelVariant;
  /** Output check for the half-precision WebGPU graph: the float32 graph's L2-normalised vector for the fixed check input (gpu-check.ts), and the lowest cosine a WebGPU run may have with it. */
  gpuCheck?: { reference: readonly number[]; minCosine: number };
  thresholds: ConfidenceThresholds; maxBatch?: number;
  id: string; url: string; sha256: string; inputSize: number; dim: number;
  inputName: string; outputName: string; pooling: 'none' | 'cls';
  mean: [number, number, number]; std: [number, number, number];
}
export interface GameProfile {
  id: string;
  card: { width: number; height: number; warpWidth: number; warpHeight: number };
  artWindow: FractionalBox;
  /** Optional alternative windows (e.g. full-art variants); all use the same artwork index. */
  alternateArtWindows?: FractionalBox[];
  fullArtIndex?: { indexUrl: string; metaUrl: string };
  cardBack: { cardId: string; imageUrl: string };
  /** Border sample windows avoid art, text and sleeves. RGB prototypes are conservative hints. */
  frameClasses: { id: string; rgb: [number, number, number] }[];
  borderSamples: FractionalBox[];
  textBoxColor?: [number, number, number];
  indexUrl: string; metaUrl: string;
  thresholdsUrl?:string;
  embedding: EmbeddingModelSpec;
  detector: { url: string; sha256: string; longSide: number; webgpu?: ModelVariant };
  /** Missed detection: card height as a fraction of frame height. */
  fallbackHeight: number;
}
export interface RecognitionPriors {
  decklist?: string[]; seen?: string[]; voiceMentioned?: string[];
  /** Epoch time, checked when ranking so a queued read cannot revive an expired hint. */
  voiceExpiresAt?: number;
  related?: { cardId: string; reason: string }[];
  /** Cards the table's banlist forbids. The no-list closed sets leave them out unless they were already confirmed in this duel. */
  forbidden?: string[];
  /** Explicit caller restriction; inferred border colour remains a soft filter. */
  frameClasses?: string[];
  /** With a decklist: read only its cards, plus `seen` cards, session gallery cards, tokens and the card back. Off-list cards are never proposed. */
  closed?: boolean;
}
export interface DetectedQuad { quad: Point[]; kind: 'face-up' | 'face-down'; confidence: number; partial: boolean; covered?: boolean; /** Kept only to hold an existing card (low-score hysteresis or the shadow-lifted pass); never starts a new card. */ kept?: boolean; /** Kept only because it sits in a calibrated Deck/Extra cell (pile floor); may score below the pile floor (debug probe). */ pile?: boolean; /** A face-down outline below minConfidence kept because it sits in a calibrated field zone cell (light sleeves score low); the watcher also needs a sleeve colour unlike the mat. */ cell?: boolean; /** Outline synthesized by the watcher from a flat plain sleeve the detector cannot see; only the Set evidence path may use it. */ blind?: boolean }
/** Detector call options for the field watcher. `keep`: outlines of cards already on the field (their low-score outlines stay). `piles`: calibrated Deck/Extra cells (a stack there keeps a lower-score outline). `cells`: calibrated field zone cells (a face-down card there keeps a lower-score outline). */
export interface DetectOptions { /** Input is a native-resolution cell crop. Run one 448 px pass and return crop-relative card outlines. */ zoom?: boolean; /** Live plausible tracks eligible for shadow rescue; defaults to keep. */ shadowKeep?: Point[][]; /** false: skip the second, shadow-lifted pass for lost known cards (the watcher saw no shadow and its retry timer is not due). */ shadowPass?: boolean; region?: FractionalBox; /** With `region`: also look for a sideways card behind a weak face-up outline (whole-frame passes always do). */ turned?: boolean; keep?: Point[][]; piles?: Point[][]; cells?: Point[][] }
export type BoardSide = 'near' | 'far';
export interface PeekOptions { card: DetectedQuad; cards?: DetectedQuad[]; priors?: RecognitionPriors; gallery?:readonly FieldIdentityEntry[]; signal?: AbortSignal }
export interface PeekResult {
  cardId?: string; name: string | null; tier: RecognitionTier; faceDown: boolean; covered: boolean;
}
export interface BoardCard extends PeekResult { outline: DetectedQuad; index: number; side: BoardSide; error?: string }
export interface ReadAllOptions { cards?: DetectedQuad[]; priors?: RecognitionPriors; gallery?:readonly FieldIdentityEntry[]; signal?: AbortSignal }
export interface BoardResult { near: BoardCard[]; far: BoardCard[]; timingsMs: { detect: number; total: number } }

export interface RecognizeOptions {
  /** `high`: the host runs this read before queued ordinary reads (the instant zone path). It never interrupts a read that already runs. */
  priority?: 'high';
  /** Light/glare pre-clean A/B on unsure or glare reads. Default: on; false reads only the raw crop. */
  preclean?: boolean;
  /** Serializable session identities (e.g. fieldGallery.entries()); absent by default. */
  gallery?: readonly FieldIdentityEntry[];
  /** Allow strong unboosted priors.decklist matches to skip catalog search. Default: true. */
  deckFirst?: boolean;
  /** Allow the resting field reader to settle a weak catalog result using a clear registered-deck lead. */
  deckRescue?: boolean;
  /** Minimum unboosted gallery gap (default .02); deck exits require at least .08. */
  earlyExitMargin?: number;
  /** Normalized source region, including neighbouring-card margin; detector uses a 448px crop. */ region?: FractionalBox; /** Consume ImageData buffers instead of copying them. */ transferFrames?: boolean; clickPoint?: Point; k?: number; priors?: RecognitionPriors; card?: DetectedQuad; includeCrop?: boolean; /** Small decision crop only; no AI source retention or feedback collection. */ includeDiagnosticCrop?:boolean; /** Keep AI source pixels in the worker; warp/encode only for an explicit askAI call. */ deferAICrop?:boolean; includeFeedback?: boolean; /** Reuse clean visual evidence for local identity tracking without retaining pixels. */ includeIdentityEmbedding?: boolean; /** Live clicks inspect the single sharpest recent frame. Default: three-frame fusion. */ maxFrames?: 1 | 3; /** Permit a clean upright answer to skip the reverse view, including when retaining raw evidence. */ preferUpright?:boolean; /** Retain raw decision evidence for offline threshold replay. */ includeRaw?: boolean; /** Time (ms) a read should finish in: the pre-cleaned second look is skipped when it would not fit, and the first answer stays as it is. Default 0 (no limit). Several frames count per frame. */ budgetMs?: number; /** Disable temporal and gallery/deck early exits for calibration/motion audits. */ earlyExit?: boolean; /** Feed clicks require an actual detected card. */ regionFallback?: boolean
}
export interface Candidate { cardId: string; score: number; prior?: string }
export interface RecognitionResult {
  reader?: ReaderDiagnostics;
  candidates: Candidate[];
  /** Bounded ranking reason; confidence always uses raw visual evidence. */
  prior?: string;
  /** Normalized outline in the sharpest successfully read frame; absent for fallback crops. */
  detectedCard?: DetectedQuad;
  /** Present only on request; never uploaded automatically. */
  cropJpeg?: string;
  /** Separate high-resolution source warp for explicit AI reads. */
  aiCropJpeg?: string;
  /** Worker-scoped handle to at most six retained AI sources (64 MiB total). Never uploaded. */
  aiCropToken?:string;
  aiCandidateNames?: string[];
  aiWarpedCard?: { width: number; height: number; data: Uint8ClampedArray | Uint8Array };
  raw?: RecognitionEvidence;
  /** Core-only pixels; worker converts to JPEG and removes these. */
  warpedCard?: { width: number; height: number; data: Uint8ClampedArray | Uint8Array };
  feedback?: { embedding:number[];gameId:string;modelId:string;modelSha256:string;indexVersion:string;layoutKey:string;space:'art-box'|'whole-card';deltaVersion:string };
  /** Opt-in clean visual reference for local tracking; never uploaded or broadcast automatically. */
  identityEmbedding?: IdentityEmbedding;
  tier: RecognitionTier;
  quality: { searchSource?: 'deck' | 'dynamic' | 'likely' | 'gallery' | 'catalog'; sharpness: number; detected: boolean; cornersFound: boolean; framesUsed: number; selectedFrameIndices: number[]; frameClass?: string; fallback: boolean; fullArt?: boolean; fullArtReferences?: number; partial?: boolean; covered?: boolean; confusionChecked?:boolean; faceDown?:boolean; framesAgree?:boolean; notInDecklist?:boolean; /** Closed read only: a card outside the list matched clearly better than every listed card. The tier is capped at not sure and that card is never named. */ decklistVeto?:boolean; hypothesis?: 'art-box' | 'whole-card' };
  timingsMs: { sharpness: number; detect: number; warp: number; embed: number; search: number; total: number; queue?:number; pixels?:number; encode?:number; worker?:number; roundTrip?:number; /** Embedder split (profile): tensor preprocess, session run incl. output readback, and how many crops ran. */ embedPreprocess?:number; embedRun?:number; embedCount?:number; /** Main thread: frame clone before transfer, and postMessage→reply wait outside the worker. */ clone?:number; transfer?:number; /** Light/glare pre-clean (Debug line): crop cost, glare %, 1 when the clean crop won, applied RGB gains. */ precleanMs?:number; precleanGlare?:number; precleanGlareBlobs?:number; precleanShadow?:number; precleanUsed?:number; precleanGainR?:number; precleanGainG?:number; precleanGainB?:number };
  backend: 'webgpu' | 'wasm';
  /** Light/glare pre-clean report for the Debug line: glare share, applied RGB gains and which crop won. */
  preclean?: { on: boolean; glare?: number; shadow?: number; gains?: [number, number, number]; ms?: number; used: 'raw' | 'clean'; rawScore?: number; cleanScore?: number };
  /** Worker diagnostics; absent when the core pipeline is used directly. */
  runtime?: { crossOriginIsolated: boolean; wasmThreads: number; simd: boolean };
}
export type CardReader = 'current' | 'hybrid';
export interface ReaderStageDiagnostics { score:number; runnerUp:number; margin:number; ms:number }
export interface ReaderDiagnostics {
  selected:'hybrid'; stage:'first'|'second'|'fallback'; model:string; reason?:string;
  first?:ReaderStageDiagnostics; second?:ReaderStageDiagnostics; ms:number;
}
export interface IndexEntry { cardId: string; passcode: number; name: string; imageId?: number; frameClass?: string; imageUrl?: string; thumbnailUrl?: string }
export interface IndexMeta { version: 1; /** A restricted copy reports the version of the index it was cut from, so feedback still matches the published index. */ parentVersion?: string; gameId?: string; layoutKey?: string; modelId: string; modelSha256: string; indexSha256?: string; dim: number; count: number; dtype: 'float32' | 'int8'; quant?: 'float32' | 'int8'; builtAt?: string; entries: IndexEntry[]; generatedAt?: string; catalog?: string }
export interface LoadedIndex { meta: IndexMeta; vectors: Float32Array | Int8Array }

/** Scores before thresholds, with all non-threshold safety decisions frozen. */
export interface RecognitionEvidence {
  visual: Candidate[]; ranked?:Candidate[]; winnerId?: string; cardBackId: string; blocked: string[];
  frames: { frameIndex:number; hypotheses?:Candidate[][]; clean:Candidate[]; ranked:Candidate[]; deck:Candidate[]; faceDown:boolean; eligible:boolean }[];
  thresholds: ConfidenceThresholds; modelId:string; modelSha256:string; indexVersion:string; layoutKey:string; learningVersion:string;
  priors?:RecognitionPriors; earlyExit:boolean;
  /** Set when the answer came from a closed set (deck list, cards confirmed in this duel, cards related to them) and passed its accept bar. */
  closedSet?:'deck'|'dynamic'|'likely';
  /** Unboosted deck-only scores used to admit a weak field read. */
  deckRescue?:Candidate[];
}
