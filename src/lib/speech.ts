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
// Playback goes through one reused <audio> element fed blob: URLs, not Web
// Audio: an element can change speed mid-sentence while keeping pitch
// (`preservesPitch`), where a Web Audio buffer source turns 2x into a
// chipmunk. On iOS Safari the element is unlocked by playing a silent clip
// inside the tap that turns read-aloud on (or a play button); after that it
// may play later replies with no gesture. The desktop webview's CSP lists
// `blob:` in media-src for this.

import { useSyncExternalStore } from "react";
import type { RequestMap, RequestType } from "./protocol";

type Request = <K extends RequestType>(
  type: K,
  payload: RequestMap[K]["payload"],
) => Promise<RequestMap[K]["data"]>;

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// ---- iOS audio session -------------------------------------------------------

type SessionType = "auto" | "playback" | "play-and-record";

/** iOS 16.4+ WebKit's `navigator.audioSession`. Read-aloud wants "playback"
 *  (loudspeaker, ignores the silent switch), but that category refuses mic
 *  capture: getUserMedia then fails with "AudioSession category is not
 *  compatible with audio capture". So recording switches to
 *  "play-and-record" for the take and hands back afterwards. */
function setSessionType(type: SessionType): void {
  if (typeof navigator === "undefined") return;
  const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
  if (!session || session.type === type) return;
  try {
    session.type = type;
  } catch {
    // read-only on some builds
  }
}

/** Takes currently holding the mic. Read-aloud stays quiet while any is live:
 *  switching to "playback" mid-take would kill the capture, and the reply
 *  would be transcribed anyway. */
let liveTakes = 0;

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

  private released = false;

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
    readAloud.stop();
    setSessionType("play-and-record");
    liveTakes += 1;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      endTake();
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
      endTake();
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
    if (this.released) return;
    this.released = true;
    this.stream.getTracks().forEach((t) => t.stop());
    endTake();
  }
}

/** One take let go of the mic; the last one out restores the session. */
function endTake(): void {
  liveTakes = Math.max(0, liveTakes - 1);
  if (liveTakes === 0) setSessionType(readAloud.enabled ? "playback" : "auto");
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
  /** `speechKey` of the reply being read, so its play button can show stop. */
  playing: string | null;
  /** Playback speed, per device. Changeable while a reply is playing. */
  rate: number;
  error: string | null;
}

/** Identifies one reply's text in one thread. The auto read-aloud and a
 *  message's play button derive the same key from the same text, so the
 *  button shows "stop" whichever of them started it. */
export function speechKey(threadId: string, text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${threadId}:${text.length}:${(h >>> 0).toString(36)}`;
}

/** Speeds the rate chip steps through. Pitch is preserved at every step. */
export const READ_RATES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;
const RATE_KEY = "threadknot.readAloud.rate";

class ReadAloud {
  private state: ReadAloudState = {
    enabled: readEnabled(),
    speaking: false,
    playing: null,
    rate: readRate(),
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private request: Request | null = null;
  /** One element for every reply. On iOS Safari an element that has played
   *  once inside a tap may play again later without one, so the same
   *  element is reused rather than a new one per chunk. */
  private el: HTMLAudioElement | null = null;
  /** Resolves the chunk that is playing now; `cut` calls it to end the wait. */
  private finishCurrent: (() => void) | null = null;
  /** Bumped by every speak/stop; stale async work checks it and bails. */
  private generation = 0;

  constructor() {
    if (typeof window === "undefined") return;
    // Another window on this device flipped the toggle or the speed.
    window.addEventListener("storage", (e) => {
      if (e.key === ENABLED_KEY) this.set({ enabled: readEnabled() });
      if (e.key === RATE_KEY) this.applyRate(readRate());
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
    else {
      this.stop();
      if (liveTakes === 0) setSessionType("auto");
    }
    this.set({ enabled: on, error: null });
  }

  /** Next speed step, wrapping back to 1x. Takes effect mid-sentence. */
  cycleRate(): void {
    const i = READ_RATES.indexOf(this.state.rate as (typeof READ_RATES)[number]);
    const next = READ_RATES[(i + 1) % READ_RATES.length];
    try {
      localStorage.setItem(RATE_KEY, String(next));
    } catch {
      // won't persist; still applies now
    }
    this.applyRate(next);
  }

  private applyRate(rate: number): void {
    if (this.el) setElementRate(this.el, rate);
    this.set({ rate });
  }

  /** Auto mode: read a finished reply aloud if the mode is on. */
  async speak(text: string, threadId: string): Promise<void> {
    if (!this.state.enabled) return;
    await this.run(text, threadId);
  }

  /** A message's play button: read this reply now, mode on or off. Tapping
   *  the reply that is already playing stops it instead. Must run inside the
   *  tap, which is the gesture that unlocks audio on phones. */
  toggleReply(text: string, threadId: string): void {
    if (this.state.playing === speechKey(threadId, text)) {
      this.stop();
      return;
    }
    if (liveTakes > 0) {
      this.set({ error: "Finish dictating first" });
      return;
    }
    this.unlock();
    void this.run(text, threadId);
  }

  /** Read a reply aloud, cutting off anything already playing. */
  private async run(text: string, threadId: string): Promise<void> {
    const request = this.request;
    if (!request || !text.trim() || liveTakes > 0) return;
    const gen = this.cut();
    // iOS 16.4+: "playback" ignores the silent switch and keeps output on the
    // loudspeaker after the mic was used, like a podcast app. Set per reply,
    // not once, because a dictation take switches it away in between.
    setSessionType("playback");
    const el = this.element();
    if (!el) {
      this.set({ error: "This browser can't play audio" });
      return;
    }
    this.set({ speaking: true, playing: speechKey(threadId, text), error: null });
    const urls: string[] = [];
    try {
      const { chunks } = await request("speech.plan", { text });
      if (gen !== this.generation || chunks.length === 0) return;
      const fetchChunk = (i: number) =>
        request("speech.synthesize", { text: chunks[i], threadId }).then(({ audio, mime }) => {
          const url = URL.createObjectURL(new Blob([base64ToArrayBuffer(audio)], { type: mime || "audio/mpeg" }));
          urls.push(url);
          return url;
        });
      // Pipeline: chunk i+1 synthesizes while chunk i plays.
      let next = fetchChunk(0);
      for (let i = 0; i < chunks.length; i++) {
        const url = await next;
        if (gen !== this.generation) return;
        if (i + 1 < chunks.length) {
          next = fetchChunk(i + 1);
          // Surfaced by the await on the next lap; don't let it go unhandled meanwhile.
          next.catch(() => undefined);
        }
        await this.play(el, url, gen);
        if (gen !== this.generation) return;
      }
    } catch (e) {
      if (gen === this.generation) this.set({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (gen === this.generation) this.set({ speaking: false, playing: null });
      // The element may still hold the last URL; revoke after it lets go.
      setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 1000);
    }
  }

  /** Stop the current reply. The mode stays on for the next one. */
  stop(): void {
    this.cut();
    this.set({ speaking: false, playing: null });
  }

  private cut(): number {
    this.generation += 1;
    this.el?.pause();
    const finish = this.finishCurrent;
    this.finishCurrent = null;
    finish?.();
    return this.generation;
  }

  private play(el: HTMLAudioElement, url: string, gen: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (gen !== this.generation) return resolve();
      const done = (err?: Error) => {
        el.onended = null;
        el.onerror = null;
        if (this.finishCurrent === finish) this.finishCurrent = null;
        if (err) reject(err);
        else resolve();
      };
      const finish = () => done();
      this.finishCurrent = finish;
      el.onended = () => done();
      el.onerror = () => done(new Error("could not play the reply audio"));
      el.src = url;
      // Changing src resets playbackRate to the default rate; set both.
      setElementRate(el, this.state.rate);
      el.play().catch((e: unknown) => {
        if (gen !== this.generation) return done();
        const name = e instanceof DOMException ? e.name : "";
        done(
          new Error(
            name === "NotAllowedError"
              ? "this device blocked audio until you tap. Tap the speaker button once to allow it"
              : e instanceof Error ? e.message : String(e),
          ),
        );
      });
    });
  }

  private element(): HTMLAudioElement | null {
    if (this.el) return this.el;
    if (typeof Audio === "undefined") return null;
    const el = new Audio();
    el.preload = "auto";
    setElementRate(el, this.state.rate);
    this.el = el;
    return el;
  }

  /** Inside a tap: play a silent clip on the shared element. That is what
   *  iOS Safari counts as the page being allowed to make sound, for this
   *  element, from now on. */
  private unlock(): void {
    if (liveTakes === 0) setSessionType("playback");
    const el = this.element();
    if (!el || !el.paused) return;
    el.src = silentClipUrl();
    void el.play().catch(() => undefined);
  }

  private set(patch: Partial<ReadAloudState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }
}

/** Faster speech without the chipmunk: keep pitch while changing speed. */
function setElementRate(el: HTMLAudioElement, rate: number): void {
  const pitched = el as HTMLAudioElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
  pitched.preservesPitch = true;
  pitched.webkitPreservesPitch = true;
  pitched.mozPreservesPitch = true;
  el.defaultPlaybackRate = rate;
  el.playbackRate = rate;
}

/** 10 ms of 8 kHz mono silence as a blob: URL, made once. */
let silentUrl: string | null = null;
function silentClipUrl(): string {
  if (silentUrl) return silentUrl;
  const samples = 80;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (o: number, t: string) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, 8000, true); // sample rate
  v.setUint32(28, 16000, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  silentUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  return silentUrl;
}

function readEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

function readRate(): number {
  try {
    const r = Number(typeof localStorage !== "undefined" ? localStorage.getItem(RATE_KEY) : NaN);
    return (READ_RATES as readonly number[]).includes(r) ? r : 1;
  } catch {
    return 1;
  }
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
