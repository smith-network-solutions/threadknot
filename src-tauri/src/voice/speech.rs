//! Client-side speech: dictation recorded by the *client's* microphone, and
//! read-aloud played through the *client's* speakers.
//!
//! Voice Parlay (`session.rs`) and ffmpeg dictation both use the serving
//! machine's own mic and speakers, which is why they are owner-only. These
//! requests touch neither. The client uploads a finished clip and gets text
//! back, or sends text and gets MP3 back to decode and play itself. So they
//! work from a phone, the mobile app's WebView, or any browser, for any
//! principal allowed to drive chats. The ElevenLabs key still never leaves
//! this machine.
//!
//! Read-aloud is two requests so audio starts quickly:
//! `speech.plan` sanitizes the whole reply once (code fences can't be split
//! safely chunk by chunk) and returns speakable chunks; the client then calls
//! `speech.synthesize` per chunk, fetching the next while the current plays.

use super::chunker::Chunker;
use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use serde_json::{json, Value};

/// The first chunk is kept short so the first audio arrives fast.
const FIRST_CHUNK_MAX: usize = 240;
/// Later chunks are merged up to this, trading request count for latency the
/// listener no longer notices (the next chunk is fetched during playback).
const CHUNK_MAX: usize = 900;
/// Upper bound on one `speech.synthesize`; plan chunks always fit.
const SYNTH_MAX_CHARS: usize = 2_000;
/// A runaway reply should not quietly spend a month of credits. Past this,
/// read-aloud stops and says so.
const READ_MAX_CHARS: usize = 6_000;
const TRUNCATED_NOTICE: &str = "That's as much as I'll read aloud. The rest is on screen.";

/// `hello.speech`: what this server can do for a client that brings its own
/// mic and speakers.
pub fn capability(state: &crate::server::ServerState) -> Value {
    let key = state.voice.api_key();
    let transcribe_hint = state.dictation.upload_unavailable(key.is_some());
    let speak_hint = speak_unavailable(&state.voice);
    json!({
        "transcribe": transcribe_hint.is_none(),
        "transcribeHint": transcribe_hint,
        "speak": speak_hint.is_none(),
        "speakHint": speak_hint,
    })
}

fn speak_unavailable(voice: &super::Voice) -> Option<String> {
    if voice.api_key().is_none() {
        return Some("Add an ElevenLabs API key in Settings → Voice to hear replies".into());
    }
    if voice.config().voice_id.trim().is_empty() {
        return Some("Pick a voice in Settings → Voice to hear replies".into());
    }
    None
}

/// Dispatch for `speech.*`. Gated on the `threads` capability by server.rs.
pub async fn handle(state: &crate::server::ServerState, kind: &str, p: &Value) -> Result<Value> {
    let str_field = |name: &str| p.get(name).and_then(Value::as_str);
    match kind {
        "speech.transcribe" => {
            let encoded = str_field("audio").context("missing audio")?;
            let mime = str_field("mime").unwrap_or("application/octet-stream");
            let audio = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| anyhow!("the recording was not valid base64"))?;
            let key = state.voice.api_key();
            let text = state
                .dictation
                .transcribe_upload(audio, mime, key.as_deref())
                .await?;
            Ok(json!({ "text": text }))
        }
        "speech.plan" => {
            let text = str_field("text").context("missing text")?;
            Ok(json!({ "chunks": plan(text) }))
        }
        "speech.synthesize" => {
            let text = str_field("text").context("missing text")?.trim();
            anyhow::ensure!(!text.is_empty(), "nothing to say");
            anyhow::ensure!(
                text.chars().count() <= SYNTH_MAX_CHARS,
                "that passage is too long to synthesize at once"
            );
            if let Some(hint) = speak_unavailable(&state.voice) {
                anyhow::bail!(hint);
            }
            let key = state.voice.api_key().context("No ElevenLabs API key saved")?;
            let config = state.voice.config();
            let started = std::time::Instant::now();
            let audio = super::eleven::synthesize_mp3(
                &key,
                &config.voice_id,
                &config.model_id,
                text,
                &config.voice_settings,
            )
            .await?;
            let elapsed = started.elapsed().as_millis() as u64;
            state.voice.record_tts_metric(
                "read-aloud",
                str_field("threadId").unwrap_or(""),
                &config.voice_id,
                &config.model_id,
                text.chars().count() as u64,
                elapsed,
                elapsed,
            );
            Ok(json!({
                "audio": base64::engine::general_purpose::STANDARD.encode(audio),
                "mime": "audio/mpeg",
            }))
        }
        _ => Err(anyhow!("unknown request: {kind}")),
    }
}

/// Sanitize a finished reply into speakable chunks: the voice session's own
/// chunker (markdown stripped, code replaced by a one-time notice), then
/// regrouped into fewer, larger requests behind a short opener.
pub fn plan(text: &str) -> Vec<String> {
    let mut chunker = Chunker::default();
    let mut pieces = chunker.push_message(text);
    pieces.extend(chunker.finish());

    let mut out: Vec<String> = Vec::new();
    let mut total = 0usize;
    for piece in pieces {
        let piece = piece.trim();
        if piece.is_empty() {
            continue;
        }
        // +1 for the space a merge may add, so the cap holds on the output.
        let len = piece.chars().count() + 1;
        if total + len > READ_MAX_CHARS {
            out.push(TRUNCATED_NOTICE.to_string());
            return out;
        }
        total += len;
        // The opener grows only to FIRST_CHUNK_MAX; once a second chunk
        // exists, the newest one grows to CHUNK_MAX.
        let limit = if out.len() == 1 { FIRST_CHUNK_MAX } else { CHUNK_MAX };
        match out.last_mut() {
            Some(last) if last.chars().count() + len <= limit => {
                last.push(' ');
                last.push_str(piece);
            }
            _ => out.push(piece.to_string()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_strips_code_and_keeps_text() {
        let chunks = plan("Here is the fix.\n\n```rust\nfn main() {}\n```\n\nIt builds now.");
        let joined = chunks.join(" ");
        assert!(joined.contains("Here is the fix"));
        assert!(joined.contains("It builds now"));
        assert!(!joined.contains("fn main"));
    }

    #[test]
    fn plan_keeps_every_chunk_within_the_synth_limit() {
        let sentence = "This sentence is here to make the reply long enough to split. ";
        let chunks = plan(&sentence.repeat(60));
        assert!(chunks.len() > 2);
        assert!(chunks[0].chars().count() <= FIRST_CHUNK_MAX + 100);
        assert!(chunks.iter().all(|c| c.chars().count() <= SYNTH_MAX_CHARS));
    }

    #[test]
    fn plan_caps_runaway_replies() {
        let sentence = "Another sentence that keeps going and going without end. ";
        let chunks = plan(&sentence.repeat(400));
        let total: usize = chunks.iter().map(|c| c.chars().count()).sum();
        assert!(total <= READ_MAX_CHARS + TRUNCATED_NOTICE.len());
        assert_eq!(chunks.last().map(String::as_str), Some(TRUNCATED_NOTICE));
    }

    #[test]
    fn plan_of_nothing_is_empty() {
        assert!(plan("   ").is_empty());
    }
}
