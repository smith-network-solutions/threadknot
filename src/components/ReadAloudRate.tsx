import { readAloud, useReadAloud } from "../lib/speech";

/** Read-aloud speed: tap to step 1x → 1.25x → … → 3x → 1x. Applies to the
 *  reply already playing, mid-sentence, and sticks for later ones. */
export function ReadAloudRate({ className = "" }: { className?: string }) {
  const { rate } = useReadAloud();
  const label = `${rate}×`;
  return (
    <button
      type="button"
      className={`read-rate ${className}`.trim()}
      title={`Reading at ${label}. Tap for faster`}
      aria-label={`Reading speed ${label}. Tap to change`}
      onClick={(e) => {
        e.stopPropagation();
        readAloud.cycleRate();
      }}
    >
      {label}
    </button>
  );
}
