import { ProctorUI, defaultStrings, type StepSpec } from './ui.js';
import type { CheckResult, Clip, ProctorConfig, ProctorContext, ProctorEvent, ProctorEventType, ProctorReport, Severity, Snapshot } from './types.js';
import { mjpegMp4 } from './clip.js';
import { resolveSettings, type ProctorSettings } from './settings.js';
import { loadFaceCounter, loadPoseFinder, framing, type FaceCounter, type PoseFinder } from './face.js';
import type { Progress } from './ui.js';

export type { Candidate, CheckResult, Clip, ConsentInfo, TestInfo, FaceDetectionOptions, ProctorConfig, ProctorContext, ProctorEvent, ProctorEventType, ProctorReport, Severity, Snapshot } from './types.js';
export { defaultSettings, type ProctorSettings } from './settings.js';
export { loadFaceCounter, faceDefaults, loadPoseFinder, poseDefaults, framing, type FaceCounter, type PoseFinder, type PoseLandmark } from './face.js';
export { defaultStrings } from './ui.js';
export { clipFrames, mjpegMp4 } from './clip.js';

type PauseReason = 'fullscreen' | 'screen' | 'camera' | 'display';
type Outcome = { ok: true } | { ok: false; error: string; fix: string };
type Listener = (event: ProctorEvent) => void;

/** The ProctorKit service. Override with `apiBase` to use your own backend. */
const DEFAULT_API = 'https://proctorkit.com/api';

const PAUSE_ORDER: PauseReason[] = ['display', 'camera', 'screen', 'fullscreen'];
const CLIPBOARD = ['copy', 'cut', 'paste', 'contextmenu'] as const;

/** Creates a proctor for one test session. Nothing is requested or recorded until `runChecks()` is called. */
/** A route on the backend's endpoint. A query on the endpoint (such as a region hint) is kept on every route. */
export function routeUrl(endpoint: string, path: string, query = ''): string {
  const i = endpoint.indexOf('?');
  const base = (i < 0 ? endpoint : endpoint.slice(0, i)).replace(/\/$/, '');
  const q = [i < 0 ? '' : endpoint.slice(i + 1), query].filter(Boolean).join('&');
  return `${base}${path}${q ? '?' + q : ''}`;
}

export function createProctor(config: ProctorConfig = {}): Proctor {
  return new Proctor(config);
}

export class Proctor {
  private readonly need: { camera: boolean; screenShare: boolean; fullscreen: boolean; singleDisplay: boolean };
  private intervalSec: number;
  /** Every timing and threshold in use; see settings.ts. */
  private set: ProctorSettings;
  private readonly tile: 'never' | 'setup' | 'always';
  private readonly s: Record<string, string>;
  private ui: ProctorUI | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private events: ProctorEvent[] = [];
  private context: ProctorContext;

  private cam: MediaStream | null = null;
  private scr: MediaStream | null = null;
  private camV: HTMLVideoElement | null = null;
  private scrV: HTMLVideoElement | null = null;
  private consented = false;
  private running = false;
  private startedAt = 0;
  private endedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private displayTimer: ReturnType<typeof setInterval> | null = null;

  private pauses = new Map<PauseReason, number>();
  private pausedSince = 0;
  private pausedMs = 0;
  private leftAt = 0;
  // focus is inside a frame on the page (an embedded form, video or editor); polled, since the page hears nothing from inside it
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private awayMs = 0;
  private awayShot: ReturnType<typeof setTimeout> | null = null;
  private questionSince = 0;
  private longReturn: { at: number; awayMs: number } | null = null;
  private pointerLeftAt = 0;
  private lastBackAt = 0;

  private camSig: Uint8Array | null = null;
  private camSigAt = 0;
  private sameFrames = 1;
  private frozenReported = false;

  private faces: FaceCounter | null = null;
  private faceSeen = false;
  // framing: head and shoulders in the picture, with room below the shoulders
  private pose: PoseFinder | null = null;
  // the face and pose models start downloading as soon as the checks begin, while the candidate allows the camera
  private facesP: Promise<unknown> | null = null;
  private poseP: Promise<unknown> | null = null;
  private faceErr: unknown = null;
  private poseErr: unknown = null;
  private framed = false;
  private poseBusy = false;
  private tightSince = 0;
  private framingPrompted = false;
  private framingReported = false;
  private faceTimer: ReturnType<typeof setInterval> | null = null;
  private faceBusy = false;
  private noFaceSince = 0;
  private absent = false;
  private prompted = false;
  private noticeText = '';
  private coveredSince = 0;
  private coverReported = false;
  private lumCanvas: HTMLCanvasElement | null = null;
  private fastFace: ReturnType<typeof setTimeout> | 0 = 0;
  private manyFaces = 0;

  private clipBuf: Record<'webcam' | 'screen', { window: number; w: number; h: number; context: ProctorContext; frames: { ms: number; bytes: Uint8Array }[] } | null> = { webcam: null, screen: null };
  private clipTimer: ReturnType<typeof setTimeout> | null = null;
  private clipUploads: Clip[] = [];
  private clipUploading = 0;
  private uploads: Snapshot[] = [];
  private uploading = 0;
  private outbox: ProctorEvent[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private cloud: { endpoint: string; sessionToken: string } | null;
  private consent: NonNullable<ProctorConfig['consent']>;
  /** The session this proctor reports to, once known. */
  sessionId: string | null = null;

  constructor(private readonly config: ProctorConfig = {}) {
    const r = config.require || {};
    this.need = { camera: r.camera !== false, screenShare: r.screenShare !== false, fullscreen: r.fullscreen !== false, singleDisplay: r.singleDisplay !== false };
    this.set = resolveSettings(config.settings, config.snapshots ? config.snapshots.intervalSec : undefined);
    this.intervalSec = config.snapshots === false ? 0 : this.set.snapshotIntervalSec;
    this.tile = config.cameraTile === false || config.ui === 'headless' ? 'never' : config.cameraTile === true || !this.set.hideCameraAfterSetup ? 'always' : 'setup';
    this.s = { ...defaultStrings };
    for (const [k, v] of Object.entries(config.strings || {})) if (typeof v === 'string') this.s[k] = v;
    // with a page key every session belongs to a named person; without one the host decides
    if (config.key && (!config.candidate?.id || !config.candidate?.name)) throw new Error('[ProctorKit] candidate.id and candidate.name are required with a key, for example createProctor({ key, candidate: { id: user.id, name: user.name, email: user.email } }).');
    this.context = { ...(config.candidate ? { candidateId: config.candidate.id } : {}), ...(config.context || {}) };
    this.cloud = config.cloud ?? null;
    this.consent = { ...(config.consent || {}) };
  }

  // ------------------------------------------------------------------ public API

  /**
   * With a page key: opens this candidate's session with the ProctorKit service. Called by runChecks().
   * Fails open: if the key is refused or the service cannot be reached, the test runs with on-device checks only,
   * a `cloud_unavailable` event says why, and the reason is logged to the console for the developer.
   */
  private async connect(): Promise<void> {
    const base = (this.config.apiBase || DEFAULT_API).replace(/\/$/, '');
    try {
      const res = await fetch(`${base}/page/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: this.config.key, candidate: this.config.candidate, test: this.config.test, metadata: this.context }) });
      const body = await res.json().catch(() => ({})) as { sessionId?: string; sessionToken?: string; endpoint?: string; organisation?: string; retentionDays?: number; settings?: Partial<ProctorSettings>; error?: string; code?: string };
      if (!res.ok || !body.sessionToken || !body.endpoint) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { code: body.code || 'unavailable' });
      this.cloud = { endpoint: body.endpoint, sessionToken: body.sessionToken };
      this.sessionId = body.sessionId ?? null;
      if (body.settings) {
        this.set = resolveSettings({ ...body.settings, ...(this.config.settings || {}) }, this.config.snapshots ? this.config.snapshots.intervalSec : undefined);
        if (this.config.snapshots !== false) this.intervalSec = this.set.snapshotIntervalSec;
      }
      this.consent = { organisation: body.organisation, retentionDays: body.retentionDays, ...(this.config.consent || {}) };
      this.emit('cloud_connected', 'info', { sessionId: this.sessionId });
    } catch (e) {
      const err = e as Error & { code?: string };
      console.warn(`[ProctorKit] Running without the ProctorKit service: ${err.message}`);
      this.emit('cloud_unavailable', 'warn', { code: err.code || 'network', message: err.message });
    }
  }

  /** Listen for one event type, or `'*'` for all. Returns a function that removes the listener. */
  on(type: ProctorEventType | '*', listener: Listener): () => void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
    return () => { this.listeners.get(type)?.delete(listener); };
  }

  /** Merge values into the context attached to every later event and snapshot, for example `{ questionId: 'Q07' }`. */
  setContext(patch: ProctorContext): void {
    if (this.running && 'questionId' in patch && patch.questionId !== this.context.questionId) {
      const now = Date.now();
      // left the test, came back, and moved on almost at once: reported against the question just answered
      if (this.longReturn && now - this.longReturn.at <= this.set.fastAnswerSec * 1000) {
        this.emit('answer_after_focus_loss', 'warn', { sinceReturnMs: now - this.longReturn.at, awayMs: this.longReturn.awayMs });
      }
      this.longReturn = null;
      this.questionSince = now;
    }
    this.context = { ...this.context, ...patch };
    if (this.running) this.emit('context_changed', 'info', { ...patch });
  }

  /** Which required browser features are missing. Does not prompt the candidate. */
  support(): { ok: boolean; missing: string[] } {
    const missing: string[] = [];
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (this.need.camera && !md?.getUserMedia) missing.push('camera');
    if (this.need.screenShare && !md?.getDisplayMedia) missing.push('screen-share');
    if (this.need.fullscreen && typeof document.documentElement.requestFullscreen !== 'function') missing.push('fullscreen');
    return { ok: missing.length === 0, missing };
  }

  /**
   * Runs the system check: browser support, single display, camera, entire-screen share, consent.
   * With the default UI it shows each step and resolves once all pass. In headless mode it tries
   * each requirement once and reports the first that fails; call it from a click handler.
   */
  async runChecks(): Promise<CheckResult> {
    const headless = this.config.ui === 'headless';
    if (this.config.key && !this.cloud) await this.connect();
    this.preload();
    const sup = this.support();
    if (!sup.ok) {
      this.emit('unsupported', 'high', { missing: sup.missing });
      if (!headless) void this.view().block(this.s.unsupported);
      return { ok: false, reason: 'unsupported', missing: sup.missing };
    }
    while (this.need.singleDisplay && extraDisplay()) {
      this.emit('extra_display', 'warn', { phase: 'checks' });
      if (headless) return { ok: false, reason: 'extra_display' };
      await this.view().block(this.s.extraDisplay, this.s.checkAgain);
    }
    if (headless) {
      if (this.need.camera && !live(this.cam) && !(await this.requestCamera()).ok) return { ok: false, reason: 'camera' };
      if (!(await this.prepareFaceDetection()).ok) return { ok: false, reason: this.faceSeen && this.framingWanted() && !this.framed ? 'framing' : 'face_detection' };
      if (this.need.screenShare && !live(this.scr) && !(await this.requestScreenShare()).ok) return { ok: false, reason: 'screen_share' };
      return this.consented ? { ok: true } : { ok: false, reason: 'consent' };
    }
    const ui = this.view();
    const steps: StepSpec[] = [];
    if (this.need.camera && !(live(this.cam) && this.faceReady())) steps.push({ id: 'camera', title: this.s.cameraTitle, render: (b, done) => ui.actionStep(b, this.s.cameraBody, this.s.cameraButton, async (progress) => { const r = live(this.cam) ? { ok: true as const } : await this.requestCamera(); return r.ok ? this.prepareFaceDetection(progress) : r; }, done) });
    if (this.need.screenShare && !live(this.scr)) steps.push({ id: 'screen', title: this.s.screenTitle, render: (b, done) => ui.actionStep(b, this.s.screenBody, this.s.screenButton, () => this.requestScreenShare(), done) });
    if (!this.consented) steps.push({ id: 'consent', title: this.s.consentTitle, render: (b, done) => ui.consentStep(b, this.consentFacts(), () => { this.giveConsent(); done(); }) });
    if (steps.length) await ui.runSteps(steps);
    return { ok: true };
  }

  /** Asks for the camera. Safe to call again after a failure or when the camera was lost. */
  async requestCamera(): Promise<Outcome> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 } }, audio: false });
      this.cam = stream;
      stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (this.cam === stream) this.onCameraLost(); });
      if (this.camV) { this.camV.srcObject = stream; void this.camV.play().catch(noop); }
      if (this.running ? this.tile === 'always' : this.tile !== 'never') this.view().showCamera(stream, !this.running);
      this.checkCameraName(stream);
      this.camSig = null; this.sameFrames = 1; this.frozenReported = false;
      this.emit(this.running ? 'camera_restored' : 'check_passed', 'info', this.running ? undefined : { check: 'camera' });
      return { ok: true };
    } catch (e) {
      this.emit('check_failed', 'info', { check: 'camera', error: errName(e) });
      return { ok: false, error: this.s.cameraError, fix: this.s.cameraFix };
    }
  }

  private faceWanted(): boolean { return this.need.camera && this.config.faceDetection !== false; }
  private faceReady(): boolean { return !this.faceWanted() || (this.faceSeen && (this.framed || !this.framingWanted())); }
  /** Framing needs the face check, and the pose model (or the host's own `pose`). A host's own `detect` alone means no model. */
  private framingWanted(): boolean {
    const fd = this.config.faceDetection;
    return this.faceWanted() && this.set.framingCheck && !(fd && typeof fd.detect === 'function' && typeof fd.pose !== 'function');
  }

  /** Starts downloading the face and pose models in the background. Safe to call more than once. */
  private preload(): void {
    if (!this.faceWanted()) return;
    const opts = this.config.faceDetection || {};
    this.facesP ||= loadFaceCounter(opts).then((f) => { this.faces = f; }, (e) => { this.faceErr = e; this.facesP = null; });
    if (this.framingWanted()) this.poseP ||= loadPoseFinder(opts).then((p) => { this.pose = p; }, (e) => { this.poseErr = e; });
  }

  /**
   * A prerequisite when face detection is on: loads the on-device face detector and waits until the
   * candidate's face is in view, then (with the framing check) until the head and both shoulders are in the
   * picture. The test cannot start until this passes. Call after `requestCamera()`.
   *
   * With `onProgress` it checks live: it reports what it is doing and what the candidate should change, and
   * returns as soon as everything is right, with no time limit (while the camera stays on). Without it, it gives
   * up after `faceSetupWaitSec` and returns what to fix.
   */
  async prepareFaceDetection(onProgress?: Progress): Promise<Outcome> {
    if (this.faceReady()) return { ok: true };
    if (!live(this.cam)) return { ok: false, error: this.s.cameraError, fix: this.s.cameraFix };
    this.preload();
    if (!this.faces) {
      onProgress?.({ text: this.s.loadingCheck, tone: 'wait' });
      await this.facesP;
      if (!this.faces) {
        this.emit('check_failed', 'info', { check: 'face_detection', error: errName(this.faceErr) });
        return { ok: false, error: this.s.faceLoadError, fix: this.s.faceLoadFix };
      }
    }
    const video = this.camV || (this.camV = feed(this.cam!));
    if (!this.faceSeen) {
      onProgress?.({ text: this.s.lookingForFace, tone: 'wait' });
      const began = Date.now(), until = began + this.set.faceSetupWaitSec * 1000;
      while (live(this.cam) && (onProgress || Date.now() < until)) {
        try { if (video.videoWidth && (await this.faces.count(video)) >= 1) { this.faceSeen = true; break; } } catch { /* try again */ }
        // a moment to find the face first, then say what to change
        if (onProgress && Date.now() - began > 1500) onProgress({ text: this.brightness(video) < 45 ? this.s.darkLive : this.s.noFaceLive, tone: 'fix' });
        await new Promise((r) => setTimeout(r, 300));
      }
      if (!this.faceSeen) {
        this.emit('check_failed', 'info', { check: 'face_visible' });
        return { ok: false, error: this.s.noFaceError, fix: this.s.noFaceFix };
      }
    }
    if (!this.faceReady()) {
      const r = await this.checkFraming(video, onProgress);
      if (!r.ok) return r;
    }
    this.emit('check_passed', 'info', { check: 'face_detection' });
    return { ok: true };
  }

  /**
   * Setup: the head and both shoulders must be in the picture, with some room below the shoulders, for two
   * checks in a row. A pose model that fails to load does not block the test (the check is skipped and logged).
   * When no body is found at all, the candidate is let through rather than blocked: dark clothes or dim light.
   * With `onProgress` it checks live until the framing is right; without it, it gives up after `faceSetupWaitSec`.
   */
  private async checkFraming(video: HTMLVideoElement, onProgress?: Progress): Promise<Outcome> {
    if (!this.pose) {
      onProgress?.({ text: this.s.loadingCheck, tone: 'wait' });
      await this.poseP;
      if (!this.pose) {
        this.emit('check_failed', 'info', { check: 'framing_model', error: errName(this.poseErr) });
        this.framed = true;
        return { ok: true };
      }
    }
    onProgress?.({ text: this.s.checkingFraming, tone: 'wait' });
    const until = Date.now() + this.set.faceSetupWaitSec * 1000;
    let good = 0, seenTight = false;
    while (live(this.cam) && (onProgress || Date.now() < until)) {
      let st: 'ok' | 'tight' | 'unknown' = 'unknown';
      try { if (video.videoWidth) st = framing(await this.pose.find(video), this.set.shoulderGapRatio, video.videoWidth / video.videoHeight); } catch { /* try again */ }
      if (st === 'tight') {
        seenTight = true; good = 0;
        onProgress?.({ text: this.brightness(video) < 45 ? this.s.darkLive : this.s.framingLive, tone: 'fix' });
      } else if (++good >= 2) { this.framed = true; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!this.framed && !seenTight && live(this.cam)) this.framed = true; // never judged as cut off: do not block
    if (!this.framed) {
      const dark = this.brightness(video) < 45;
      this.emit('check_failed', 'info', { check: 'framing', dark });
      return dark ? { ok: false, error: this.s.darkError, fix: this.s.darkFix } : { ok: false, error: this.s.framingError, fix: this.s.framingFix };
    }
    this.emit('check_passed', 'info', { check: 'framing' });
    return { ok: true };
  }

  /** Asks the candidate to share their entire screen. Rejects a window or tab share. Must be called from a click. */
  async requestScreenShare(): Promise<Outcome> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'monitor' } as MediaTrackConstraints, audio: false });
    } catch (e) {
      this.emit('check_failed', 'info', { check: 'screen_share', error: errName(e) });
      return { ok: false, error: this.s.screenCancelled, fix: this.s.screenBody };
    }
    const track = stream.getVideoTracks()[0];
    const surface = (track?.getSettings?.() as { displaySurface?: string } | undefined)?.displaySurface;
    if (surface && surface !== 'monitor') {
      stream.getTracks().forEach((t) => t.stop());
      this.emit('check_failed', 'info', { check: 'screen_share', surface });
      return { ok: false, error: this.s.screenWrongSurface, fix: this.s.screenBody };
    }
    if (!surface) this.emit('screen_surface_unverified', 'warn'); // browser does not report what was shared
    this.scr = stream;
    track?.addEventListener('ended', () => { if (this.scr === stream) this.onScreenLost(); });
    // the capture element must follow the new stream, or later screen frames come from the dead one
    if (this.scrV) { this.scrV.srcObject = stream; void this.scrV.play().catch(noop); }
    this.emit(this.running ? 'screen_share_resumed' : 'check_passed', 'info', this.running ? undefined : { check: 'screen_share' });
    return { ok: true };
  }

  /** Record that the candidate agreed to the consent notice. The default UI calls this itself. */
  giveConsent(): void {
    if (this.consented) return;
    this.consented = true;
    this.emit('consent_given', 'info', { retentionDays: this.consent.retentionDays ?? null });
  }

  /** True when every required stream is live and consent was given. */
  ready(): boolean {
    return this.consented && (!this.need.camera || live(this.cam)) && this.faceReady() && (!this.need.screenShare || live(this.scr));
  }

  /** Starts guarding and recording. Call it when the first question appears, after `runChecks()` passed. */
  start(): boolean {
    if (this.running) return true;
    if (!this.ready()) { console.warn('[proctorkit] start() called before the checks passed; call runChecks() first.'); return false; }
    this.running = true;
    this.startedAt = Date.now();
    this.endedAt = 0;
    this.emit('started', 'info', { require: this.need, intervalSec: this.intervalSec });
    this.checkVirtualMachine();

    if (this.cam && !this.camV) this.camV = feed(this.cam);
    if (this.scr) this.scrV = feed(this.scr);
    this.questionSince = this.startedAt;
    if (this.cam && this.tile === 'always') this.view().showCamera(this.cam);
    else this.ui?.hideCamera();

    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('focus', this.onFocus);
    window.addEventListener('pagehide', this.onPageHide);
    document.documentElement.addEventListener('mouseleave', this.onPointerLeft);
    document.documentElement.addEventListener('mouseenter', this.onPointerBack);
    if (this.config.blockClipboard !== false) CLIPBOARD.forEach((t) => document.addEventListener(t, this.onClipboard, true));
    // the candidate may already be typing in an embedded form, so no blur will come when they switch apps
    if (this.inPageFrame()) this.frameTimer = setInterval(this.checkFrame, 250);
    if (this.need.singleDisplay) this.displayTimer = setInterval(this.checkDisplay, 3000);
    if (this.intervalSec) {
      setTimeout(() => this.tick(), 1500); // first frames once the streams are producing
      this.schedule();
    }
    if (this.clipSec()) this.scheduleClip(1500);
    if (this.faces) this.faceTimer = setInterval(() => void this.faceCheck(), this.set.faceCheckIntervalSec * 1000);
    if (this.cloud) this.flushTimer = setInterval(() => void this.flushEvents(), 5000);

    if (this.need.fullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => this.pause('fullscreen'));
    }
    this.checkDisplay();
    return true;
  }

  /** Stops everything, releases the camera and screen, and returns the session report. */
  stop(): ProctorReport {
    if (this.running) {
      // the last, partial half minute becomes a clip before the streams stop
      void this.flushClip('webcam'); void this.flushClip('screen');
      if (this.leftAt) this.onBack();
      if (this.pausedSince) { this.pausedMs += Date.now() - this.pausedSince; this.pausedSince = 0; }
      this.emit('stopped', 'info');
      this.running = false;
      this.endedAt = Date.now();
    }
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('focus', this.onFocus);
    window.removeEventListener('pagehide', this.onPageHide);
    document.documentElement.removeEventListener('mouseleave', this.onPointerLeft);
    document.documentElement.removeEventListener('mouseenter', this.onPointerBack);
    CLIPBOARD.forEach((t) => document.removeEventListener(t, this.onClipboard, true));
    for (const t of [this.displayTimer, this.flushTimer, this.faceTimer, this.frameTimer]) if (t) clearInterval(t);
    this.frameTimer = null;
    if (this.fastFace) { clearTimeout(this.fastFace); this.fastFace = 0; }
    for (const t of [this.timer, this.awayShot, this.clipTimer]) if (t) clearTimeout(t);
    this.timer = this.clipTimer = this.displayTimer = this.flushTimer = this.awayShot = this.faceTimer = null;
    this.faces?.close(); this.faces = null; this.faceSeen = false;
    this.pose?.close(); this.pose = null; this.facesP = this.poseP = null; this.framed = false; this.tightSince = 0; this.framingPrompted = false; this.framingReported = false;
    this.noFaceSince = 0; this.absent = false; this.manyFaces = 0; this.pointerLeftAt = 0; this.longReturn = null;
    const cam = this.cam, scr = this.scr;
    this.cam = this.scr = this.camV = this.scrV = null; // cleared first so the 'ended' handlers do not treat this as a loss
    for (const st of [cam, scr]) st?.getTracks().forEach((t) => t.stop());
    this.pauses.clear();
    this.ui?.destroy(); this.ui = null;
    if (this.need.fullscreen && document.fullscreenElement) void document.exitFullscreen().catch(noop);
    void this.flushEvents(true);
    return this.getReport();
  }

  /** True while the system check or a pause overlay blocks the test. Freeze your own timers while this is true. */
  isBlocked(): boolean {
    return this.pauses.size > 0 || !!this.ui?.covering;
  }

  /**
   * Milliseconds the candidate has actually had for the test: time since `start()`, minus every pause.
   * Drive your countdown from this and it stops by itself while the test is paused.
   */
  activeMs(): number {
    if (!this.startedAt) return 0;
    const end = this.endedAt || Date.now();
    const paused = this.pausedMs + (this.pausedSince ? end - this.pausedSince : 0);
    return Math.max(0, end - this.startedAt - paused);
  }

  /** Why the test is paused right now, most important first. Empty when it is not paused. */
  pausedFor(): PauseReason[] {
    return PAUSE_ORDER.filter((r) => this.pauses.has(r));
  }

  /** Tries to fix one pause reason (headless hosts call this from their own button). */
  async retry(reason: PauseReason): Promise<boolean> {
    let ok = false;
    if (reason === 'fullscreen') ok = await document.documentElement.requestFullscreen().then(() => true, () => !!document.fullscreenElement);
    else if (reason === 'screen') ok = (await this.requestScreenShare()).ok;
    else if (reason === 'camera') ok = (await this.requestCamera()).ok;
    else ok = !extraDisplay();
    if (ok) this.unpause(reason);
    return ok;
  }

  /** The session so far: totals, counts per event type, and every event. */
  getReport(): ProctorReport {
    const counts: Partial<Record<ProctorEventType, number>> = {};
    for (const e of this.events) counts[e.type] = (counts[e.type] || 0) + 1;
    const end = this.endedAt || (this.running ? Date.now() : 0);
    return {
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      endedAt: this.endedAt ? new Date(this.endedAt).toISOString() : null,
      durationMs: this.startedAt && end ? end - this.startedAt : 0,
      pausedMs: this.pausedMs + (this.pausedSince ? Date.now() - this.pausedSince : 0),
      awayMs: this.awayMs,
      context: { ...this.context },
      counts,
      events: this.events.slice(),
    };
  }

  // ------------------------------------------------------------------ internals

  private view(): ProctorUI {
    if (!this.ui) this.ui = new ProctorUI(this.s, this.config.theme || 'auto');
    return this.ui;
  }

  private consentFacts(): [string, string][] {
    const c = this.consent;
    const org = c.organisation || this.s.organisationFallback;
    // the consent notice states how often a picture is taken, which with clips is the clip cadence
    const every = this.clipSec() || this.intervalSec;
    const fill = (t: string) => t.replace('{organisation}', org).replace('{interval}', String(every)).replace('{days}', String(c.retentionDays ?? 90));
    const what = !(this.intervalSec && (this.need.camera || this.need.screenShare)) ? this.s.consentWhatNoSnapshots : this.clipSec() ? this.s.consentWhatVideo : this.s.consentWhat;
    return [[this.s.labelWhat, fill(what)], [this.s.labelWhy, fill(this.set.automatedChecks ? this.s.consentWhyChecks : this.s.consentWhy)], [this.s.labelKept, fill(c.retentionDays == null ? this.s.consentKeptByHost : this.s.consentKept)], [this.s.labelSeenBy, c.seenBy || fill(this.s.consentSeenBy)]];
  }

  private emit(type: ProctorEventType, severity: Severity, data?: Record<string, unknown>): ProctorEvent {
    const now = Date.now();
    const event: ProctorEvent = { type, at: new Date(now).toISOString(), ms: this.running && this.startedAt ? now - this.startedAt : 0, severity, context: { ...this.context } };
    if (data) event.data = data;
    this.events.push(event);
    if (this.cloud) { this.outbox.push(event); if (this.outbox.length > 500) this.outbox.shift(); }
    try { this.config.onEvent?.(event); } catch (e) { console.error('[proctorkit] onEvent threw', e); }
    for (const key of [type, '*']) for (const fn of this.listeners.get(key) || []) { try { fn(event); } catch (e) { console.error('[proctorkit] listener threw', e); } }
    return event;
  }

  private pause(reason: PauseReason): void {
    if (!this.running || this.pauses.has(reason)) return;
    const first = this.pauses.size === 0;
    this.pauses.set(reason, Date.now());
    if (first) { this.pausedSince = Date.now(); if (this.leftAt) this.leftAt = 0; }
    this.emit('paused', 'info', { reason });
    this.snap('event');
    this.showPause();
  }

  private unpause(reason: PauseReason): void {
    if (!this.pauses.delete(reason)) return;
    if (this.pauses.size === 0) {
      const ms = Date.now() - this.pausedSince;
      this.pausedMs += ms; this.pausedSince = 0;
      this.ui?.hidePause();
      this.emit('resumed', 'info', { pausedMs: ms });
      // leaving full screen often happens while fixing something else; put it back
      if (this.need.fullscreen && !document.fullscreenElement) this.pause('fullscreen');
    } else this.showPause();
  }

  private showPause(): void {
    if (this.config.ui === 'headless') return;
    const reason = this.pausedFor()[0];
    if (!reason) return;
    const text: Record<PauseReason, [string, string]> = {
      fullscreen: [this.s.pauseFullscreen, this.s.pauseFullscreenButton],
      screen: [this.s.pauseScreen, this.s.pauseScreenButton],
      camera: [this.s.pauseCamera, this.s.pauseCameraButton],
      display: [this.s.pauseDisplay, this.s.pauseDisplayButton],
    };
    this.view().showPause(text[reason][0], text[reason][1], () => void this.retry(reason));
  }

  private onFullscreenChange = (): void => {
    if (!this.need.fullscreen) return;
    if (document.fullscreenElement) this.unpause('fullscreen');
    else if (this.running) { this.emit('fullscreen_exit', 'warn'); this.pause('fullscreen'); }
  };

  private onScreenLost(): void {
    if (!this.running) return;
    this.emit('screen_share_stopped', 'high');
    if (this.need.screenShare) this.pause('screen');
  }

  private onCameraLost(): void {
    if (!this.running) return;
    this.emit('camera_lost', 'high');
    if (this.tile === 'always') this.ui?.showCamera(null);
    if (this.need.camera) this.pause('camera');
  }

  private checkDisplay = (): void => {
    if (!this.running || !this.need.singleDisplay) return;
    if (extraDisplay()) { if (!this.pauses.has('display')) { this.emit('extra_display', 'high', { phase: 'test' }); this.pause('display'); } }
    else this.unpause('display');
  };

  // the tab is closed, reloaded or navigated away while the test runs: say so before the page goes
  private onPageHide = (): void => { if (!this.running) return; this.emit('page_closed', 'warn'); void this.flushEvents(true); };
  private onVisibility = (): void => { if (document.hidden) this.onLeft(); else if (!this.frameTimer || document.hasFocus()) this.onBack(); };

  // The window loses focus both when the candidate leaves and when they click into a frame on the page,
  // such as an embedded Google Form. Once the focus has settled, a frame that has it counts as the page.
  private onBlur = (): void => {
    if (!this.running) return;
    const at = Date.now();
    setTimeout(() => {
      if (!this.running || this.leftAt || this.frameTimer) return;
      if (this.inPageFrame()) this.frameTimer = setInterval(this.checkFrame, 250);
      else this.onLeft(at);
    }, 0);
  };

  private onFocus = (): void => { this.stopFrameWatch(); this.onBack(); };

  /** The page's own frame has the focus, and the browser window has it too. A frame an extension adds is not the page. */
  private inPageFrame(): boolean {
    const el = document.activeElement;
    if (!this.set.framesArePage || !(el instanceof HTMLIFrameElement) || !document.hasFocus()) return false;
    let scheme = 'about:';
    try { if (el.src) scheme = new URL(el.src, location.href).protocol; } catch { return false; }
    return scheme === 'https:' || scheme === 'http:' || scheme === 'about:';
  }

  // While the focus is inside a frame the page gets no event when the candidate switches to another app,
  // so ask the browser whether this window still has the focus.
  private checkFrame = (): void => {
    if (!this.running) return this.stopFrameWatch();
    if (!document.hasFocus()) { this.onLeft(); return; }
    if (document.activeElement instanceof HTMLIFrameElement) { if (this.leftAt && !document.hidden) this.onBack(); return; }
    this.stopFrameWatch(); // back on the page itself: its own focus event takes over
  };

  private stopFrameWatch(): void {
    if (this.frameTimer) { clearInterval(this.frameTimer); this.frameTimer = null; }
  }

  private onLeft = (at = Date.now()): void => {
    // our own overlays and the browser's permission prompts take focus; that is not the candidate leaving
    if (!this.running || this.leftAt || this.isBlocked()) return;
    this.leftAt = at;
    this.awayShot = setTimeout(() => { if (this.leftAt) { this.emit('focus_lost', 'warn', { sinceQuestionMs: this.leftAt - this.questionSince }); this.snap('event'); } }, this.set.minFocusLossMs);
  };

  private onBack = (): void => {
    if (!this.leftAt) return;
    const ms = Date.now() - this.leftAt;
    this.leftAt = 0;
    if (this.awayShot) { clearTimeout(this.awayShot); this.awayShot = null; }
    this.lastBackAt = Date.now();
    if (ms < this.set.minFocusLossMs) return;
    this.awayMs += ms;
    const long = ms >= this.set.longFocusLossSec * 1000;
    if (long) this.longReturn = { at: this.lastBackAt, awayMs: ms };
    this.emit('focus_returned', long ? 'warn' : 'info', { awayMs: ms });
    this.snap('event');
  };

  // The pointer leaving a full-screen page while the page keeps focus usually means it is over another
  // window drawn on top. A focus loss is reported by its own events, so those cases are skipped here.
  private onPointerLeft = (): void => {
    if (this.running && !this.leftAt && !this.isBlocked()) this.pointerLeftAt = Date.now();
  };

  private onPointerBack = (): void => {
    const left = this.pointerLeftAt;
    this.pointerLeftAt = 0;
    if (!left || !this.running || this.leftAt || this.lastBackAt >= left) return;
    const ms = Date.now() - left;
    if (ms >= this.set.pointerAwayMinMs) this.emit('pointer_left_page', 'info', { awayMs: ms });
  };

  /** A software camera can replay a recording. The name is the only sign a browser gives. */
  private checkCameraName(stream: MediaStream): void {
    const label = (stream.getVideoTracks()[0]?.label || '').toLowerCase();
    const hit = label && this.set.virtualCameraNames.find((n) => n && label.includes(n));
    if (hit) this.emit('virtual_camera', 'high', { label: label.slice(0, 80) });
  }

  /** A browser inside a virtual machine (VMware, VirtualBox, Parallels, QEMU) draws with the machine's virtual graphics card, and WebGL names it. Reported once, as worth a look: anything open on the real computer is out of sight. */
  private checkVirtualMachine(): void {
    const name = graphicsRenderer().toLowerCase();
    const hit = name && this.set.virtualMachineNames.find((n) => n && name.includes(n));
    if (hit) this.emit('virtual_machine', 'warn', { renderer: name.slice(0, 120) });
  }

  /** A real sensor never produces two identical frames; a still image or a covered, clamped feed does. */
  private checkFrozen(canvas: HTMLCanvasElement, reason: Snapshot['reason']): void {
    const now = Date.now();
    if (reason !== 'interval' || now - this.camSigAt < 1500) return;
    let px: Uint8ClampedArray;
    try { px = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data; } catch { return; }
    const sig = new Uint8Array(Math.ceil(px.length / 53));
    for (let i = 0, j = 0; i < px.length; i += 53, j++) sig[j] = px[i];
    const prev = this.camSig;
    const same = !!prev && prev.length === sig.length && sig.every((v, i) => v === prev[i]);
    this.camSig = sig; this.camSigAt = now;
    if (!same) { this.sameFrames = 1; this.frozenReported = false; return; }
    this.sameFrames++;
    if (this.sameFrames >= this.set.frozenFeedFrames && !this.frozenReported) {
      this.frozenReported = true;
      this.emit('camera_frozen', 'high', { frames: this.sameFrames });
    }
  }

  private schedule(): void {
    if (!this.running || !this.intervalSec) return;
    const wait = this.intervalSec + (Math.random() * 2 - 1) * this.set.snapshotJitterSec;
    this.timer = setTimeout(() => { this.tick(); this.schedule(); }, Math.max(1, wait) * 1000);
  }

  // ---- on-device face count. It prompts the candidate and times extra frames; it raises no flag about
  // other people. Whether someone else is present is decided by the checks on the uploaded frames.

  private async faceCheck(): Promise<void> {
    const video = this.camV;
    if (!this.running || this.faceBusy || !this.faces) return;
    if (this.pauses.size || !video || !video.videoWidth || !live(this.cam)) { this.noFaceSince = 0; this.manyFaces = 0; if (this.prompted) { this.prompted = false; this.noticeText = ''; this.ui?.hideNotice(); } return; }
    this.faceBusy = true;
    let n: number;
    try { n = await this.faces.count(video); } catch { return; } finally { this.faceBusy = false; }
    if (!this.running) return;
    const now = Date.now();
    if (n === 0) {
      if (!this.noFaceSince) this.noFaceSince = now;
      const gone = now - this.noFaceSince;
      // no face and nothing to see: a finger or tape over the lens (or a very dark room)
      const covered = this.lensCovered(video);
      if (covered) {
        if (!this.coveredSince) this.coveredSince = now;
        if (!this.coverReported && now - this.coveredSince >= this.set.coverReportSec * 1000) {
          this.coverReported = true;
          this.emit('camera_blocked', 'high', { seconds: Math.round((now - this.coveredSince) / 1000) });
          this.snap('event');
        }
      } else this.endCover(now);
      // remind early, report late: a candidate who moves back within a few seconds is only reminded
      if (gone >= this.set.absencePromptSec * 1000 || this.coverReported) {
        const text = covered ? this.s.coverPrompt : this.s.absencePrompt;
        this.prompted = true;
        if (this.config.ui !== 'headless' && this.noticeText !== text) { this.noticeText = text; this.view().showNotice(text, 'warn'); }
      }
      // a covered lens is reported as such, not again as an absent face
      if (!this.absent && !this.coverReported && gone >= Math.max(this.set.absencePromptSec, this.set.absenceReportSec) * 1000) {
        this.absent = true;
        this.emit('no_face', 'warn', { seconds: Math.round(gone / 1000) });
        this.snap('event');
      }
      // while the candidate is out of view, look twice a second, so the reminder clears as soon as they are back
      if (!this.fastFace) this.fastFace = setTimeout(() => { this.fastFace = 0; void this.faceCheck(); }, Math.min(500, this.set.faceCheckIntervalSec * 1000));
    } else {
      if (n === 1 && this.pose && this.framingWanted()) void this.framingCheck(video);
      if (this.absent) { this.emit('face_returned', 'info', { awayMs: now - this.noFaceSince }); this.snap('event'); }
      this.endCover(now);
      if (this.prompted) { this.ui?.hideNotice(); this.noticeText = ''; }
      this.noFaceSince = 0; this.absent = false; this.prompted = false;
    }
    // a second face is not reported from here: an extra frame is taken so the moment gets checked
    if (n >= 2) { this.manyFaces++; if (this.manyFaces === this.set.multipleFacesChecks) this.snap('event'); }
    else this.manyFaces = 0;
  }

  // ---- framing during the test: remind early, report late, like an absent face. Only judged while one face is in view.
  private async framingCheck(video: HTMLVideoElement): Promise<void> {
    if (!this.pose || this.poseBusy) return;
    this.poseBusy = true;
    let points;
    try { points = await this.pose.find(video); } catch { return; } finally { this.poseBusy = false; }
    if (!this.running || this.pauses.size) return;
    const now = Date.now();
    const st = framing(points, this.set.shoulderGapRatio, video.videoWidth / Math.max(1, video.videoHeight));
    if (st === 'ok') { this.endFraming(now); return; }
    if (st !== 'tight') return;
    if (!this.tightSince) this.tightSince = now;
    const t = now - this.tightSince;
    if (t >= this.set.framingPromptSec * 1000 && !this.prompted && this.config.ui !== 'headless' && this.noticeText !== this.s.framingPrompt) {
      this.framingPrompted = true; this.noticeText = this.s.framingPrompt; this.view().showNotice(this.s.framingPrompt, 'info');
    }
    if (!this.framingReported && t >= Math.max(this.set.framingPromptSec, this.set.framingReportSec) * 1000) {
      this.framingReported = true;
      this.emit('framing_lost', 'warn', { seconds: Math.round(t / 1000) });
      this.snap('event');
    }
  }

  private endFraming(now: number): void {
    if (this.framingReported) this.emit('framing_returned', 'info', { tightMs: now - this.tightSince });
    if (this.framingPrompted && !this.prompted) { this.ui?.hideNotice(); this.noticeText = ''; }
    this.tightSince = 0; this.framingPrompted = false; this.framingReported = false;
  }

  /** Average brightness of the camera picture, 0 to 255 (255 when it cannot be measured, so nothing is blocked). */
  private brightness(video: HTMLVideoElement): number {
    try {
      const c = (this.lumCanvas ||= document.createElement('canvas'));
      c.width = 16; c.height = 12;
      const g = c.getContext('2d', { willReadFrequently: true })!;
      g.drawImage(video, 0, 0, 16, 12);
      const px = g.getImageData(0, 0, 16, 12).data;
      let sum = 0;
      for (let i = 0; i < px.length; i += 4) sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      return sum / (16 * 12);
    } catch { return 255; }
  }

  private endCover(now: number): void {
    if (this.coverReported) this.emit('camera_uncovered', 'info', { coveredMs: now - this.coveredSince });
    this.coveredSince = 0; this.coverReported = false;
  }

  /** A covered lens leaves almost no detail (neighbouring pixels nearly equal) on a dark picture, or on the red
   *  glow of light through a fingertip. Measured on real frames shrunk to 16x12: covered 5 to 7.5, every real
   *  scene 31 or more. Brightness or redness is also required, so a plain, evenly lit wall is not "covered". */
  private lensCovered(video: HTMLVideoElement): boolean {
    try {
      const W = 16, H = 12;
      const c = (this.lumCanvas ||= document.createElement('canvas'));
      c.width = W; c.height = H;
      const g = c.getContext('2d', { willReadFrequently: true })!;
      g.drawImage(video, 0, 0, W, H);
      const px = g.getImageData(0, 0, W, H).data;
      const y = new Float32Array(W * H);
      let r = 0, gr = 0, sum = 0;
      for (let i = 0, j = 0; i < px.length; i += 4, j++) { y[j] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; sum += y[j]; r += px[i]; gr += px[i + 1]; }
      let d = 0;
      for (let row = 0; row < H; row++) for (let col = 0; col < W; col++) {
        const k = row * W + col;
        if (col + 1 < W) d += Math.abs(y[k + 1] - y[k]) / ((W - 1) * H);
        if (row + 1 < H) d += Math.abs(y[k + W] - y[k]) / (W * (H - 1));
      }
      const mean = sum / (W * H), red = r / Math.max(1, gr);
      return d < 12 && (mean < 70 || red > 1.6);
    } catch { return false; }
  }

  private onClipboard = (e: Event): void => {
    e.preventDefault();
    this.emit(`${e.type}_blocked` as ProctorEventType, 'info', { target: (e.target as Element | null)?.tagName?.toLowerCase() });
  };

  private tick(): void {
    if (!this.running || this.pauses.size) return;
    this.snap('interval');
  }

  private snap(reason: Snapshot['reason']): void {
    if (!this.intervalSec) return;
    for (const [kind, video, edge] of [['webcam', this.camV, 600], ['screen', this.scrV, 1200]] as const) {
      if (!video || !video.videoWidth || !live(video.srcObject as MediaStream | null)) continue;
      let dataUrl: string;
      try {
        const k = edge / Math.max(video.videoWidth, video.videoHeight);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(video.videoWidth * k); canvas.height = Math.round(video.videoHeight * k);
        canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
        dataUrl = canvas.toDataURL('image/jpeg', 0.6);
        if (kind === 'webcam') this.checkFrozen(canvas, reason);
      } catch { continue; }
      const ev = this.emit('snapshot', 'info', { kind, reason, bytes: Math.round(dataUrl.length * 0.75) });
      const shot: Snapshot = { kind, dataUrl, reason, at: ev.at, ms: ev.ms, context: ev.context };
      try { this.config.onSnapshot?.(shot); } catch (e) { console.error('[proctorkit] onSnapshot threw', e); }
      if (this.cloud) this.queueUpload(shot);
    }
  }

  // ---- clips: a frame every couple of seconds per stream, packed into one MP4 per half minute

  /** Seconds between clip frames, or 0 when clips are off or nobody would receive them. */
  private clipSec(): number {
    if (this.config.clips === false || this.config.snapshots === false) return 0;
    if (!this.cloud && !this.config.onClip && !this.config.key) return 0;
    const c = this.config.clips;
    return (c && c.frameSec) || this.set.clipFrameSec;
  }
  private clipWindowMs(): number { const c = this.config.clips; return ((c && c.windowSec) || this.set.clipWindowSec) * 1000; }

  private scheduleClip(first?: number): void {
    const sec = this.clipSec();
    if (!this.running || !sec) return;
    const wait = first ?? Math.max(0.5, sec + (Math.random() * 2 - 1) * this.set.clipJitterSec) * 1000;
    this.clipTimer = setTimeout(() => { void this.clipFrame(); this.scheduleClip(); }, wait);
  }

  private async clipFrame(): Promise<void> {
    if (!this.running || this.pauses.size) return;
    const ms = Date.now() - this.startedAt, win = Math.floor(ms / this.clipWindowMs());
    const context = { ...this.context };
    for (const [kind, video, edge] of [['webcam', this.camV, 600], ['screen', this.scrV, 1200]] as const) {
      if (!video || !video.videoWidth || !live(video.srcObject as MediaStream | null)) continue;
      let bytes: Uint8Array, w: number, h: number;
      try {
        const k = edge / Math.max(video.videoWidth, video.videoHeight);
        const canvas = document.createElement('canvas');
        w = canvas.width = Math.round(video.videoWidth * k); h = canvas.height = Math.round(video.videoHeight * k);
        canvas.getContext('2d')!.drawImage(video, 0, 0, w, h);
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.6));
        if (!blob) continue;
        bytes = new Uint8Array(await blob.arrayBuffer());
      } catch { continue; }
      const buf = this.clipBuf[kind];
      // a clip holds one half minute and one picture size; a new window or a resized screen starts a new clip
      if (buf && (buf.window !== win || buf.w !== w || buf.h !== h)) await this.flushClip(kind);
      const cur = this.clipBuf[kind] || (this.clipBuf[kind] = { window: win, w, h, context, frames: [] });
      cur.frames.push({ ms, bytes });
    }
  }

  private async flushClip(kind: 'webcam' | 'screen'): Promise<void> {
    const buf = this.clipBuf[kind];
    this.clipBuf[kind] = null;
    if (!buf || !buf.frames.length) return;
    let mp4: Uint8Array;
    try { mp4 = mjpegMp4(buf.frames.map((f) => f.bytes)).mp4; } catch { return; }
    const clip: Clip = { kind, startMs: buf.frames[0].ms, endMs: buf.frames[buf.frames.length - 1].ms, frames: buf.frames.length, mp4: new Blob([mp4 as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }), context: buf.context };
    this.emit('clip', 'info', { kind, startMs: clip.startMs, endMs: clip.endMs, frames: clip.frames, bytes: mp4.length });
    try { this.config.onClip?.(clip); } catch (e) { console.error('[proctorkit] onClip threw', e); }
    if (this.cloud) { this.clipUploads.push(clip); if (this.clipUploads.length > 8) { this.clipUploads.shift(); this.emit('clip_upload_failed', 'warn', { dropped: true }); } this.pumpClips(); }
  }

  private pumpClips(): void {
    const cloud = this.cloud;
    while (cloud && this.clipUploading < 1 && this.clipUploads.length) {
      const clip = this.clipUploads.shift()!;
      this.clipUploading++;
      const q = new URLSearchParams({ kind: clip.kind, startMs: String(clip.startMs), endMs: String(clip.endMs), frames: String(clip.frames), context: JSON.stringify(clip.context) });
      void this.send(routeUrl(cloud.endpoint, '/clip', String(q)), { method: 'POST', headers: { 'Content-Type': 'video/mp4', 'X-PK-Token': cloud.sessionToken }, body: clip.mp4 }, 3)
        .then((ok) => { if (!ok) this.emit('clip_upload_failed', 'warn', { kind: clip.kind, startMs: clip.startMs }); })
        .finally(() => { this.clipUploading--; this.pumpClips(); });
    }
  }

  // ---- optional backend. Failures never stop the test: frames are retried, then dropped and logged.

  private queueUpload(shot: Snapshot): void {
    this.uploads.push(shot);
    if (this.uploads.length > 20) { this.uploads.shift(); this.emit('snapshot_upload_failed', 'warn', { dropped: true }); }
    this.pump();
  }

  private pump(): void {
    const cloud = this.cloud;
    while (cloud && this.uploading < 2 && this.uploads.length) {
      const shot = this.uploads.shift()!;
      this.uploading++;
      void this.post(routeUrl(cloud.endpoint, '/snapshot'), { token: cloud.sessionToken, kind: shot.kind, image: shot.dataUrl, reason: shot.reason, at: shot.at, ms: shot.ms, context: shot.context, page: { title: document.title, host: location.host } }, 3)
        .then((ok) => { if (!ok) this.emit('snapshot_upload_failed', 'warn', { kind: shot.kind, ms: shot.ms }); })
        .finally(() => { this.uploading--; this.pump(); });
    }
  }

  private async flushEvents(final = false): Promise<void> {
    const cloud = this.cloud;
    if (!cloud || !this.outbox.length) return;
    const batch = this.outbox.splice(0, 200);
    const ok = await this.post(routeUrl(cloud.endpoint, '/events'), { token: cloud.sessionToken, events: batch }, final ? 1 : 2, final);
    if (!ok && !final) this.outbox.unshift(...batch);
  }

  private post(url: string, body: unknown, attempts: number, keepalive = false): Promise<boolean> {
    return this.send(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive }, attempts);
  }

  private async send(url: string, init: RequestInit, attempts: number): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetch(url, init);
        if (res.ok) return true;
        if (res.status >= 400 && res.status < 500 && res.status !== 429) return false; // retrying will not help
      } catch { /* network error: retry */ }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1000 * 3 ** i));
    }
    return false;
  }
}

const noop = (): void => { /* ignored on purpose */ };
const live = (s: MediaStream | null): boolean => !!s && s.getVideoTracks().some((t) => t.readyState === 'live');
const errName = (e: unknown): string => (e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : 'Error');
/** The graphics card's name as WebGL reports it, or '' when the browser hides it. */
function graphicsRenderer(): string {
  try {
    const gl = document.createElement('canvas').getContext('webgl') as WebGLRenderingContext | null;
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const parts = ext ? [gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)] : [gl.getParameter(gl.VENDOR), gl.getParameter(gl.RENDERER)];
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return parts.filter((p) => typeof p === 'string').join(' ');
  } catch { return ''; }
}
const extraDisplay = (): boolean => (typeof screen !== 'undefined' && (screen as Screen & { isExtended?: boolean }).isExtended) === true;

function feed(stream: MediaStream): HTMLVideoElement {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.srcObject = stream;
  void v.play().catch(noop);
  return v;
}
