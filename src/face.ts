// On-device face counting. The model runs in the candidate's browser; no frame leaves the page for it.
// The MediaPipe runtime and model are loaded only when a test starts, from the URLs below or the host's own.
import type { FaceDetectionOptions } from './types.js';

const VERSION = '1.2.3';
export const faceDefaults = {
  moduleUrl: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}/vision_bundle.mjs`,
  wasmUrl: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}/wasm`,
  modelUrl: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
};

export interface FaceCounter {
  /** Number of faces in the current video frame. */
  count(video: HTMLVideoElement): number | Promise<number>;
  close(): void;
}

type Detector = { detectForVideo(v: HTMLVideoElement, t: number): { detections: unknown[] }; close(): void };
type Landmarker = { detectForVideo(v: HTMLVideoElement, t: number): { landmarks?: PoseLandmark[][] }; close(): void };
type Vision = {
  FilesetResolver: { forVisionTasks(url: string): Promise<unknown> };
  FaceDetector: { createFromOptions(fileset: unknown, o: unknown): Promise<Detector> };
  PoseLandmarker: { createFromOptions(fileset: unknown, o: unknown): Promise<Landmarker> };
};

// The one place the MediaPipe module is imported (the build puts bundler-ignore markers on this single import).
// The URL is only known at run time, so bundlers must leave it alone.
function vision(moduleUrl: string): Promise<Vision> {
  return import(/* webpackIgnore: true */ /* @vite-ignore */ moduleUrl) as Promise<Vision>;
}

export async function loadFaceCounter(opts: FaceDetectionOptions = {}): Promise<FaceCounter> {
  if (typeof opts.detect === 'function') { const detect = opts.detect; return { count: (v) => detect(v), close: () => { /* host-owned */ } }; }
  const lib = await vision(opts.moduleUrl || faceDefaults.moduleUrl);
  const fileset = await lib.FilesetResolver.forVisionTasks(opts.wasmUrl || faceDefaults.wasmUrl);
  const detector = await lib.FaceDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: opts.modelUrl || faceDefaults.modelUrl, delegate: 'CPU' },
    runningMode: 'VIDEO',
    minDetectionConfidence: opts.minConfidence ?? 0.5,
  });
  let last = 0;
  return {
    count: (video) => { const t = Math.max(last + 1, performance.now()); last = t; return detector.detectForVideo(video, t).detections.length; },
    close: () => { try { detector.close(); } catch { /* already closed */ } },
  };
}

// ---- framing: head and shoulders in the picture, with some room below the shoulders. Body points come from
// MediaPipe's pose model, on the device like the face check. Its model file is fetched only when framing is on.
export const poseDefaults = {
  modelUrl: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
};

/** A body point in the video frame: x and y run from 0 to 1 across the picture, and can fall outside it when
 *  the model places a point it cannot see (a shoulder below the bottom edge). */
export interface PoseLandmark { x: number; y: number; visibility?: number }

export interface PoseFinder {
  /** The 33 body points of the person in the frame (MediaPipe order), or null when no body is found. */
  find(video: HTMLVideoElement): PoseLandmark[] | null | Promise<PoseLandmark[] | null>;
  close(): void;
}

export async function loadPoseFinder(opts: FaceDetectionOptions = {}): Promise<PoseFinder> {
  if (typeof opts.pose === 'function') { const pose = opts.pose; return { find: (v) => pose(v), close: () => { /* host-owned */ } }; }
  const lib = await vision(opts.moduleUrl || faceDefaults.moduleUrl);
  const fileset = await lib.FilesetResolver.forVisionTasks(opts.wasmUrl || faceDefaults.wasmUrl);
  const lm = await lib.PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: opts.poseModelUrl || poseDefaults.modelUrl, delegate: 'CPU' },
    runningMode: 'VIDEO',
    numPoses: 1,
  });
  let last = 0;
  return {
    find: (video) => { const t = Math.max(last + 1, performance.now()); last = t; return lm.detectForVideo(video, t).landmarks?.[0] ?? null; },
    close: () => { try { lm.close(); } catch { /* already closed */ } },
  };
}

/**
 * Is the candidate framed well? `ok`: both shoulders inside the picture with room below them of at least
 * `gapRatio` times the shoulder width. `tight`: a shoulder is cut off at a side or the bottom, or there is no room
 * below. `unknown`: no body found. Judged by where the model places the shoulders, not by how sure it is, so dark
 * clothes or a dim room (low certainty, shoulders placed inside the picture) still pass.
 * `aspect` is the frame's width divided by its height, so the room below is measured the same on any camera.
 */
export function framing(points: PoseLandmark[] | null, gapRatio: number, aspect: number): 'ok' | 'tight' | 'unknown' {
  const l = points?.[11], r = points?.[12];
  if (!l || !r || ![l.x, l.y, r.x, r.y].every(isFinite)) return 'unknown';
  const width = Math.abs(l.x - r.x);
  if (width < 0.05) return 'unknown'; // side-on or a bad read: do not judge
  const room = gapRatio * width * (aspect > 0 ? aspect : 4 / 3);
  const edge = 0.01;
  const inside = Math.min(l.x, r.x) >= edge && Math.max(l.x, r.x) <= 1 - edge && Math.max(l.y, r.y) + room <= 1;
  return inside ? 'ok' : 'tight';
}
