import { useRef, useState } from "react";
import { PauseIcon, PlayIcon } from "./icons";

/** One thing makes noise at a time: starting a clip pauses whichever was on. */
let playing: HTMLMediaElement | null = null;

function claimSound(el: HTMLMediaElement): void {
  if (playing && playing !== el) playing.pause();
  playing = el;
}

function releaseSound(el: HTMLMediaElement): void {
  if (playing === el) playing = null;
}

function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "–:––";
  const whole = Math.floor(seconds);
  const s = String(whole % 60).padStart(2, "0");
  const m = Math.floor(whole / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Why a media element gave up, in words someone can act on. */
function failureText(el: HTMLMediaElement): string {
  return el.error?.code === MediaError.MEDIA_ERR_NETWORK
    ? "Lost the connection while loading this. Try again."
    : "This file can't play here. It may be missing, damaged, or in a format this device doesn't support.";
}

function toggle(el: HTMLMediaElement | null, onFail: (message: string) => void): void {
  if (!el) return;
  if (!el.paused) {
    el.pause();
    return;
  }
  el.play().catch((reason: unknown) => {
    // A pause or an unmount while the clip was still starting is not a failure.
    if ((reason as DOMException)?.name === "AbortError") return;
    onFail(failureText(el));
  });
}

export function AudioPlayer({
  url,
  name,
  compact = false,
}: {
  url: string;
  name: string;
  /** Composer chip: a play button and the name, no seek bar. */
  compact?: boolean;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const [on, setOn] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(NaN);
  const [failed, setFailed] = useState<string | null>(null);
  const seekable = Number.isFinite(length) && length > 0;

  return (
    <div className={`media-audio${compact ? " compact" : ""}`}>
      <audio
        ref={ref}
        src={url}
        preload="metadata"
        onPlay={(e) => {
          claimSound(e.currentTarget);
          setFailed(null);
          setOn(true);
        }}
        onPause={(e) => {
          releaseSound(e.currentTarget);
          setOn(false);
        }}
        onEnded={() => setOn(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onDurationChange={(e) => setLength(e.currentTarget.duration)}
        onError={(e) => setFailed(failureText(e.currentTarget))}
      />
      <button
        type="button"
        className="media-play"
        onClick={() => toggle(ref.current, setFailed)}
        aria-label={`${on ? "Pause" : "Play"} ${name}`}
        title={on ? "Pause" : "Play"}
      >
        {on ? <PauseIcon size={compact ? 13 : 20} /> : <PlayIcon size={compact ? 13 : 20} />}
      </button>
      <div className="media-audio-body">
        <span className="media-name" title={failed ?? name}>{name}</span>
        {!compact && (failed ? (
          <span className="media-failed">{failed}</span>
        ) : (
          <div className="media-seek">
            <span>{clock(time)}</span>
            <input
              type="range"
              min={0}
              max={seekable ? length : 1}
              step="any"
              value={seekable ? Math.min(time, length) : 0}
              disabled={!seekable}
              aria-label={`Position in ${name}`}
              onChange={(e) => {
                const at = Number(e.target.value);
                if (ref.current) ref.current.currentTime = at;
                setTime(at);
              }}
            />
            <span>{clock(length)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function VideoPlayer({ url, name }: { url: string; name: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  return (
    <div className="artifact-preview-video-wrap media-video">
      <video
        ref={ref}
        className="artifact-preview-video"
        // The fragment makes iOS paint a first frame instead of a black box.
        src={`${url}#t=0.001`}
        controls={started}
        playsInline
        preload="metadata"
        aria-label={`Video: ${name}`}
        onPlay={(e) => {
          claimSound(e.currentTarget);
          setFailed(null);
          setStarted(true);
        }}
        onPause={(e) => releaseSound(e.currentTarget)}
        onLoadedMetadata={(e) =>
          // ProRes and friends: the sound decodes and the picture does not.
          setNote(e.currentTarget.videoWidth === 0 ? "Sound only. The picture is in a format this app can't show." : null)
        }
        onError={(e) => setFailed(failureText(e.currentTarget))}
      />
      {!started && !failed && (
        <button
          type="button"
          className="media-video-start"
          onClick={() => toggle(ref.current, setFailed)}
          aria-label={`Play ${name}`}
          title="Play"
        >
          <span><PlayIcon size={34} /></span>
        </button>
      )}
      {(failed ?? note) && <div className="media-video-note">{failed ?? note}</div>}
    </div>
  );
}
