//! The opt-in, mesh-wide sidebar layout, persisted atomically to
//! `~/.threadknot/shared-layout.json`.
//!
//! One record: the synced subset of a client's sidebar layout (workspace and
//! chat order, chat folders, view options) as an opaque JSON object, stamped
//! with the time and machine of the last write. Machines that opt in replicate
//! it to every peer (`mesh.layoutUpsert`) and the newest stamp wins, exactly
//! like workspace records. The server only checks that the value is a JSON
//! object under a size cap; the client sanitises the shape.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::protocol::now_iso;

/// Hard ceiling on the serialized layout, in bytes.
pub const MAX_LAYOUT_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedLayout {
    pub layout: Value,
    pub updated_at: String,
    pub updated_by: String,
}

pub struct SharedLayoutStore {
    path: PathBuf,
    record: Mutex<Option<SharedLayout>>,
}

fn validate(layout: &Value) -> Result<()> {
    anyhow::ensure!(layout.is_object(), "layout must be a JSON object");
    let bytes = serde_json::to_string(layout)?.len();
    anyhow::ensure!(
        bytes <= MAX_LAYOUT_BYTES,
        "layout is too large ({} KB of {} KB)",
        bytes / 1024,
        MAX_LAYOUT_BYTES / 1024
    );
    Ok(())
}

/// True when `incoming` should replace `current`: newer stamp wins, ties
/// break on the writer's machine id so every machine converges.
fn wins(incoming: &SharedLayout, current: &SharedLayout) -> bool {
    (&incoming.updated_at, &incoming.updated_by) > (&current.updated_at, &current.updated_by)
}

impl SharedLayoutStore {
    pub fn open(dir: &Path) -> Result<Self> {
        let path = dir.join("shared-layout.json");
        // A damaged file must never stop the app from starting: drop it and
        // let the next write (or a peer's resync) replace it.
        let record = if path.exists() {
            let loaded = std::fs::read_to_string(&path)
                .context("read shared-layout.json")
                .and_then(|s| {
                    serde_json::from_str::<SharedLayout>(&s).context("parse shared-layout.json")
                })
                .and_then(|rec| validate(&rec.layout).map(|_| rec));
            match loaded {
                Ok(rec) => Some(rec),
                Err(e) => {
                    tracing::warn!("ignoring unreadable shared-layout.json: {e:#}");
                    None
                }
            }
        } else {
            None
        };
        Ok(Self {
            path,
            record: Mutex::new(record),
        })
    }

    fn flush(&self, rec: &SharedLayout) -> Result<()> {
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(rec)?)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    pub fn get(&self) -> Option<SharedLayout> {
        self.record.lock().unwrap().clone()
    }

    /// A local write: the server stamps time and author.
    pub fn set(&self, layout: Value, machine_id: &str) -> Result<SharedLayout> {
        validate(&layout)?;
        let mut cur = self.record.lock().unwrap();
        let mut updated_at = now_iso();
        // Never stamp at or before what we already hold, even under clock skew
        // against a peer's newer record, or the write would silently lose.
        if let Some(c) = cur.as_ref() {
            if updated_at <= c.updated_at {
                updated_at = bump(&c.updated_at);
            }
        }
        let rec = SharedLayout {
            layout,
            updated_at,
            updated_by: machine_id.to_string(),
        };
        self.flush(&rec)?;
        *cur = Some(rec.clone());
        Ok(rec)
    }

    /// A replicated record from a peer. Returns true when it was accepted.
    pub fn upsert_replica(&self, incoming: SharedLayout) -> Result<bool> {
        validate(&incoming.layout)?;
        let mut cur = self.record.lock().unwrap();
        if let Some(c) = cur.as_ref() {
            if !wins(&incoming, c) {
                return Ok(false);
            }
        }
        self.flush(&incoming)?;
        *cur = Some(incoming);
        Ok(true)
    }
}

/// One millisecond after an ISO stamp, falling back to the stamp itself.
fn bump(iso: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(iso) {
        Ok(t) => (t + chrono::Duration::milliseconds(1))
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        Err(_) => iso.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("tk-shared-layout-{}", crate::protocol::new_id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn rec(at: &str, by: &str) -> SharedLayout {
        SharedLayout {
            layout: json!({ "view": "cards" }),
            updated_at: at.into(),
            updated_by: by.into(),
        }
    }

    #[test]
    fn lww_accepts_newer_rejects_older_and_ties_by_machine() {
        let dir = tmp();
        let s = SharedLayoutStore::open(&dir).unwrap();
        assert!(s.upsert_replica(rec("2026-01-01T00:00:10.000Z", "b")).unwrap());
        assert!(!s.upsert_replica(rec("2026-01-01T00:00:05.000Z", "z")).unwrap());
        assert!(!s.upsert_replica(rec("2026-01-01T00:00:10.000Z", "a")).unwrap());
        assert!(!s.upsert_replica(rec("2026-01-01T00:00:10.000Z", "b")).unwrap());
        assert!(s.upsert_replica(rec("2026-01-01T00:00:10.000Z", "c")).unwrap());
        assert!(s.upsert_replica(rec("2026-01-01T00:00:11.000Z", "a")).unwrap());
        assert_eq!(s.get().unwrap().updated_by, "a");
        // Survives a reopen.
        let again = SharedLayoutStore::open(&dir).unwrap();
        assert_eq!(again.get().unwrap().updated_at, "2026-01-01T00:00:11.000Z");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn local_set_beats_a_future_dated_replica() {
        let dir = tmp();
        let s = SharedLayoutStore::open(&dir).unwrap();
        s.upsert_replica(rec("2999-01-01T00:00:00.000Z", "peer")).unwrap();
        let mine = s.set(json!({ "view": "list" }), "me").unwrap();
        assert!(mine.updated_at > "2999-01-01T00:00:00.000Z".to_string());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_non_object_and_oversize() {
        let dir = tmp();
        let s = SharedLayoutStore::open(&dir).unwrap();
        assert!(s.set(json!([1, 2]), "me").is_err());
        assert!(s.set(json!("x"), "me").is_err());
        let big = json!({ "k": "x".repeat(MAX_LAYOUT_BYTES + 1) });
        assert!(s.set(big.clone(), "me").is_err());
        let mut r = rec("2026-01-01T00:00:00.000Z", "a");
        r.layout = big;
        assert!(s.upsert_replica(r).is_err());
        assert!(s.get().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
