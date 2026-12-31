export { createRecognizer, loadHybridCatalog } from './client';
export { warmModelCache, warmHybridCache } from './model-cache';
export {fitToMat} from './client';
export {fitMat,matFitCalibration,proposeMatGrid} from './mat-fit';
export type {MatFitResult,MatFitOptions} from './mat-fit';
export { relatedPriors, VoicePrior } from './context-prior';
export type { RelatedCards } from './context-prior';
export type { Recognizer, RecognizerConfig, AIReading } from './client';
export { yugioh } from './games/yugioh';
export type { GameProfile, ConfidenceThresholds, RecognitionTier, EmbeddingModelSpec, RecognizeOptions, RecognitionPriors, RecognitionResult, Candidate, IndexMeta, IndexEntry } from './types';

export { hitTestQuad } from './scene';
export type { DetectedQuad, DetectOptions } from './types';
export type { PeekOptions, PeekResult, ReadAllOptions, BoardResult, BoardCard, BoardSide } from './types';

export type { FeedbackSource } from './client';

export {createOwnFeedBuffer} from './frame-buffer';
export {fieldPacerDevice} from './field-pacer';
export {toRemoteRecognitionResult} from './remote-result';
export {catalogCardId,isPhysicalEntry,filterPhysicalIndex,PHYSICAL_INDEX_POLICY} from './physical-index';
export {replayTier} from './decision';
export type {RemoteRecognitionResult} from './remote-result';
export type {RecognitionEvidence} from './types';

export type {RealsetSample,RealsetExport} from './calibration';

export {createFieldWatcher,createHeldCardReader,FIELD_ACTIVITY_WINDOW_MS,FIELD_SET_RETURN_MS} from './field-watcher';
export {fieldGlareChoices} from './field-glare';
export {fieldStackUnder} from './field-stack-memory';
export type {HeldCardEvent,HeldUnsureEvent,HeldCardTrack,FieldWatcher,FieldWatcherOptions,FieldEvent,FieldTiming,FieldTrack,FieldSnapshot,FieldDebug,FieldMetrics,FieldBuffer,KnownFieldCard} from './field-watcher';
export {fieldQuadEnvelope,FIELD_ZONE_PITCH,FIELD_ROW,normalizeZoneSpacing,fieldZoneLayout,DEFAULT_FIELD_ORIENTATION,rotateFieldCalibration,mirrorFieldCalibration,shiftFieldCalibrationRows,swapFieldCalibrationRows,orientFieldFromHands,createFieldCalibration,createTwoCardCalibration,fieldMatPoint,onMat,mapFieldZone,publicPileOutlines,fieldOrientation,fieldZoneLocation,hasExtraMonsterZones,fieldZoneCells,fieldZoneAt,fieldZoneBounds,zoneCellAt,scaleZoneRect,unscaleZoneRect,FIELD_ZONE_LAYOUT,normalizeZones,FIELD_ZONE_IDS,MIN_ZONE_SIZE,fieldQuadPoint,fieldQuadTurn, fieldQuarterTurn,moveFieldQuad,turnFieldQuad,pinchFieldQuad,resizeFieldQuad,flattenFieldCalibration} from './field-zones';
export type {FieldQuadEnvelope,FieldHandle,FieldZone,ZoneRect,ZoneOverrides,FieldZoneCell,FieldCalibration,FieldFormat,FieldOrientation,PlayerSide} from './field-zones';

export {createFieldIdentityGallery} from './field-gallery';
export type {FieldIdentityGallery,FieldIdentityEntry} from './field-gallery';

export {classifyFaceState,isLikelyFaceDown,createFaceStateHysteresis} from './face-state';
export type {FaceState,FaceStateResult,FaceStateEmbedding,FaceStateOptions} from './face-state';

export type {PrepareOptions, FractionalBox, ModelVariant} from './types';

export type { BackendStatus, WebGpuDiagnostics } from './types';

export {CLIP_VERSION,CLIP_EXTENSION,writeZip,readZip,parseClip,buildClipEntries,matCropRect,rebaseCalibration,slimEvent,slimResult,EMPTY_TRUTH} from './clip-format';
export type {ClipSession,ClipEvent,ClipFrameMeta,ClipTruth,ClipTruthEvent,ClipTruthKind,ClipTruthSide,ClipTruthPlace,ClipBundle,ClipRecorderStats,ClipRect,SlimFieldEvent,SlimRecognitionResult} from './clip-format';
export {createClipRecorder,createBrowserFrameEncoder} from './clip-recorder';
export type {ClipRecorder,ClipRecorderOptions,ClipContext,FrameEncoder,EncodedFrame} from './clip-recorder';
export {replayClip,recordedRecognizer,scoreReplay,draftTruth,gateAgainstBaseline,formatMetricsTable,percentile,isArrival,isDeparture,onField} from './clip-replay';
export type {ReplayResult,ReplayEvent,ReplayRead,ReplayOptions,ReplayMetrics} from './clip-replay';

export type { CardReader, ReaderDiagnostics } from './types';
export {DEFAULT_SET_GUARDS,newSetCardMemory,ignoreSetRegion} from './set-card-evidence';
export type {SetGuards,SetEvidence,SetDecision,SetCardMemory} from './set-card-evidence';
export {pickZoneTier} from './zone-events';
export type {GrayFrame,ZoneTier,TierProbe} from './zone-events';
export {createZoneInstant} from './zone-instant';
export {createTapPreread,tapFieldPresence} from './tap-preread';
export {createFieldAnalyzer} from './field-motion';
export {fieldCenter} from './field-zones';
export {isCovered} from './board';
export type {ZoneInstant,ZoneInstantOptions,ZoneInstantRead,ZoneInstantStats} from './zone-instant';
export {ZONE_PREVIEW_TOPIC,ZONE_PREVIEW_TTL_MS,previewForZone,encodePreview,decodePreview,createPreviewBoard} from './zone-peer';
export type {ZonePreview,PreviewKind} from './zone-peer';
