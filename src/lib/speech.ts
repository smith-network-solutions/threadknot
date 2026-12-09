// Client-side speech: record THIS device's mic for dictation, and play reply
// audio through THIS device's speakers for read-aloud.
//
// The server holds the ElevenLabs key and does the conversions
// (`speech.transcribe`, `speech.plan`, `speech.synthesize`); this module owns
// the device side. It runs in a phone browser, the mobile app's WKWebView /
// Android WebView, and any desktop browser. The Tauri desktop shell can't
// record (WebKitGTK ships getUserMedia off), so its composer keeps the
// server-side ffmpeg recorder; playback works there too.
//
// Playback goes through Web Audio (`decodeAudioData` + a buffer source), not
// an <audio> element. That sidesteps the webview CSP's media-src, and on iOS
// an AudioContext unlocked by one tap can keep playing later replies that
// arrive with no gesture, which an <audio> element can't.

import { useSyncExternalStore } from "react";
import type { RequestMap, RequestType } from "./protocol";

type Request = <K extends RequestType>(
  type: K,
  payload: RequestMap[K]["payload"],
) => Promise<RequestMap[K]["data"]>;

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// ---- Recording ---------------------------------------------------------------

/** Containers in preference order. Chrome/Android record WebM/Opus, Safari and
 *  WKWebView only MP4/AAC. The server accepts all of them. */
const RECORDER_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

/** Shorter than this can't hold a word; matches the server's dictation rule. */
export const MIN_CLIP_MS = 400;

/** Why this client can't record its own mic, or null when it can. The Tauri
 *  shell is excluded on purpose: it records via the server instead. */
export function browserRecordingBlocker(): string | null {
  if (typeof window === "undefined" || isTauri()) return "not a browser";
  if (!window.isSecureContext) {
    return "Browsers only allow the microphone over https: open Threadknot through its https address to dictate";
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    return "This browser can't record audio";
  }
  return null;
}

export interface Clip {
  base64: string;
  mime: string;
  ms: number;
}

/** One dictation take from this device's microphone. */
export class BrowserRecorder {
  private chunks: Blob[] = [];
  private readonly startedAt = Date.now();

  private constructor(
    private readonly stream: MediaStream,
    private readonly recorder: MediaRecorder,
  ) {
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
  }

  /** Ask for the mic (the first time, this is the permission prompt) and start. */
  static async start(): Promise<BrowserRecorder> {
    const blocker = browserRecordingBlocker();
    if (blocker) throw new Error(blocker);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw new Error("Microphone access was denied. Allow it for Threadknot to dictate.");
      }
      if (name === "NotFoundError") throw new Error("No microphone found on this device.");
      throw e instanceof Error ? e : new Error(String(e));
    }
    const mimeType = RECORDER_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      throw e instanceof Error ? e : new Error(String(e));
    }
    const take = new BrowserRecorder(stream, recorder);
    // A timeslice keeps data flowing, so a stop right after start still yields bytes.
    recorder.start(1000);
    return take;
  }

  /** Finish the take. Resolves to null when it was too short to hold a word. */
  async stop(): Promise<Clip | null> {
    const ms = Date.now() - this.startedAt;
    const done = new Promise<void>((resolve) => {
      this.recorder.onstop = () => resolve();
    });
    if (this.recorder.state !== "inactive") this.recorder.stop();
    await done;
    this.release();
    if (ms < MIN_CLIP_MS || this.chunks.length === 0) return null;
    const mime = (this.recorder.mimeType || this.chunks[0]?.type || "audio/webm").trim();
    const blob = new Blob(this.chunks, { type: mime });
    return { base64: await blobToBase64(blob), mime, ms };
  }

  /** Throw the take away. */
  cancel(): void {
    this.recorder.onstop = null;
    this.recorder.ondataavailable = null;
    if (this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        // already stopping
      }
    }
    this.release();
  }

  /** Free the mic. On iOS this also matters for playback: while a capture
   *  track is live, audio routes to the quiet earpiece instead of the speaker. */
  private release(): void {
    this.stream.getTracks().forEach((t) => t.stop());
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("could not read the recording"));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(blob);
  });
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// ---- Read-aloud --------------------------------------------------------------

const ENABLED_KEY = "threadknot.readAloud";
const CLAIM_KEY = "threadknot.readAloud.claim";

export interface ReadAloudState {
  /** This device reads finished replies aloud. Per device, not per server. */
  enabled: boolean;
  speaking: boolean;
  error: string | null;
}

type AudioCtor = typeof AudioContext;

class ReadAloud {
  private state: ReadAloudState = {
    enabled: readEnabled(),
    speaking: false,
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private request: Request | null = null;
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  /** Bumped by every speak/stop; stale async work checks it and bails. */
  private generation = 0;

  constructor() {
    if (typeof window === "undefined") return;
    // A context suspended by the OS (phone locked, app backgrounded) can only
    // be resumed from a gesture; any tap after coming back will do.
    const revive = () => {
      if (this.state.enabled && this.ctx?.state !== "running") void this.ctx?.resume().catch(() => undefined);
    };
    window.addEventListener("pointerdown", revive, { capture: true, passive: true });
    window.addEventListener("keydown", revive, { capture: true, passive: true });
    // Another window on this device flipped the toggle.
    window.addEventListener("storage", (e) => {
      if (e.key === ENABLED_KEY) this.set({ enabled: readEnabled() });
    });
  }

  /** The connection to send `speech.*` through. App wires it once. */
  attach(request: Request | null): void {
    this.request = request;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  snapshot = (): ReadAloudState => this.state;

  get enabled(): boolean {
    return this.state.enabled;
  }

  /** Must be called from the tap that turns the mode on: that gesture is what
   *  lets iOS/Android play audio later without one. */
  setEnabled(on: boolean): void {
    try {
      localStorage.setItem(ENABLED_KEY, on ? "1" : "0");
    } catch {
      // private mode: the toggle just won't persist
    }
    if (on) this.unlock();
    else this.stop();
    this.set({ enabled: on, error: null });
  }

  /** Read a finished reply aloud, cutting off anything already playing. */
  async speak(text: string, threadId?: string): Promise<void> {
    const request = this.request;
    if (!this.state.enabled || !request || !text.trim()) return;
    const gen = this.cut();
    const ctx = this.ensureContext();
    if (!ctx) {
      this.set({ error: "This browser can't play audio" });
      return;
    }
    if (ctx.state !== "running") await ctx.resume().catch(() => undefined);
    this.set({ speaking: true, error: null });
    try {
      const { chunks } = await request("speech.plan", { text });
      if (gen !== this.generation || chunks.length === 0) return;
      const fetchChunk = (i: number) =>
        request("speech.synthesize", { text: chunks[i], threadId }).then(({ audio }) =>
          decode(ctx, base64ToArrayBuffer(audio)),
        );
      // Pipeline: chunk i+1 synthesizes while chunk i plays.
      let next = fetchChunk(0);
      for (let i = 0; i < chunks.length; i++) {
        const buffer = await next;
        if (gen !== this.generation) return;
        if (i + 1 < chunks.length) {
          next = fetchChunk(i + 1);
          // Surfaced by the await on the next lap; don't let it go unhandled meanwhile.
          next.catch(() => undefined);
        }
        await this.play(ctx, buffer, gen);
        if (gen !== this.generation) return;
      }
    } catch (e) {
      if (gen === this.generation) this.set({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (gen === this.generation) this.set({ speaking: false });
    }
  }

  /** Stop the current reply. The mode stays on for the next one. */
  stop(): void {
    this.cut();
    this.set({ speaking: false });
  }

  private cut(): number {
    this.generation += 1;
    const source = this.source;
    this.source = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // never started
      }
    }
    return this.generation;
  }

  private play(ctx: AudioContext, buffer: AudioBuffer, gen: number): Promise<void> {
    return new Promise((resolve) => {
      if (gen !== this.generation) return resolve();
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.onended = () => {
        if (this.source === source) this.source = null;
        resolve();
      };
      this.source = source;
      source.start();
    });
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx && this.ctx.state !== "closed") return this.ctx;
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    // iOS 16.4+: "playback" ignores the silent switch and keeps output on the
    // loudspeaker after the mic was used, like a podcast app.
    const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (session) {
      try {
        session.type = "playback";
      } catch {
        // read-only on some builds
      }
    }
    this.ctx = new Ctor();
    return this.ctx;
  }

  /** Create/resume the context inside a user gesture and push one silent
   *  frame through it. That is what iOS counts as "the page made sound". */
  private unlock(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    void ctx.resume().catch(() => undefined);
    try {
      const buffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      // harmless: the resume above is the important half
    }
  }

  private set(patch: Partial<ReadAloudState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }
}

function readEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Promise-form decodeAudioData, with the callback form older WebKit needs. */
function decode(ctx: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    const maybe = ctx.decodeAudioData(data, resolve, (e) =>
      reject(e instanceof Error ? e : new Error("could not decode the reply audio")),
    );
    if (maybe && typeof (maybe as Promise<AudioBuffer>).then === "function") {
      (maybe as Promise<AudioBuffer>).then(resolve, reject);
    }
  });
}

export const readAloud = new ReadAloud();

export function useReadAloud(): ReadAloudState {
  return useSyncExternalStore(readAloud.subscribe, readAloud.snapshot, readAloud.snapshot);
}

/** First window on this device to claim a finished turn reads it; the main
 *  window and a solo chat window showing the same thread must not both talk.
 *  Web Locks make the check-and-set atomic across windows where supported. */
export async function claimReply(key: string): Promise<boolean> {
  const check = (): boolean => {
    try {
      if (localStorage.getItem(CLAIM_KEY) === key) return false;
      localStorage.setItem(CLAIM_KEY, key);
    } catch {
      // no storage: every window speaks, which is the old behaviour anyway
    }
    return true;
  };
  const locks = (navigator as unknown as {
    locks?: { request: <T>(name: string, fn: () => T | Promise<T>) => Promise<T> };
  }).locks;
  if (locks?.request) {
    try {
      return await locks.request("threadknot-read-aloud", check);
    } catch {
      return check();
    }
  }
  return check();
}
