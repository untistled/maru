use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State};

use crate::vault::{VaultState, active_root, atomic_write, meta_path, read_json, valid_id};

const CROCKFORD: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SYNC_DIR: &str = ".maru/sync";
const STATE_FILE: &str = "state.json";
const MAX_UPDATE_BYTES: usize = 8 * 1024 * 1024;
// A line carries base64, which is ~4/3 of the decoded limit, plus JSON keys.
const MAX_CHUNK_BYTES: u64 = 16 * 1024 * 1024;
const MAX_HASHES: usize = 512;

static ID_SEQ: AtomicU64 = AtomicU64::new(0);

/// Local identifier generator. We only need collision resistance inside one
/// install, not a standard ULID parser; the shape matches the frontend's ids.
pub(crate) fn new_id() -> String {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };

    feed(&elapsed.as_nanos().to_le_bytes());
    feed(&std::process::id().to_le_bytes());
    feed(&seq.to_le_bytes());

    format!(
        "{}{}",
        encode_base32(elapsed.as_millis(), 10),
        encode_base32(u128::from(hash), 16)
    )
}

fn encode_base32(mut value: u128, length: usize) -> String {
    let mut characters = vec!['0'; length];

    for index in (0..length).rev() {
        characters[index] = CROCKFORD.as_bytes()[(value % 32) as usize] as char;
        value /= 32;
    }

    characters.into_iter().collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub local_seq: u64,
    #[serde(default)]
    pub pushed_seq: u64,
    #[serde(default)]
    pub offsets: HashMap<String, u64>,
    #[serde(default)]
    pub hashes: Vec<String>,
    #[serde(default)]
    pub last_push_at: Option<String>,
    #[serde(default)]
    pub last_pull_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncIdentity {
    pub vault_id: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAppendResult {
    pub seq: u64,
    pub appended: bool,
    pub pending: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushResult {
    pub pushed: usize,
    pub pending: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncChunk {
    pub device_id: String,
    pub start: u64,
    pub next_offset: u64,
    pub data: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAck {
    pub device_id: String,
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub vault_id: String,
    pub device_id: String,
    pub local_seq: u64,
    pub pushed_seq: u64,
    pub pending: u64,
    pub offsets: HashMap<String, u64>,
    pub last_push_at: Option<String>,
    pub last_pull_at: Option<String>,
    pub last_error: Option<String>,
}

fn sync_dir(root: &Path) -> PathBuf {
    root.join(SYNC_DIR)
}

fn state_path(root: &Path) -> PathBuf {
    sync_dir(root).join(STATE_FILE)
}

fn outbox_path(root: &Path, device_id: &str) -> Result<PathBuf, String> {
    if !valid_id(device_id) {
        return Err(format!("Invalid device id: {device_id}"));
    }

    Ok(sync_dir(root).join(format!("{device_id}.log")))
}

pub(crate) fn ensure_vault_id_at(root: &Path) -> Result<String, String> {
    let path = meta_path(root);
    let mut meta = read_json(&path).unwrap_or_else(|_| json!({ "version": 1 }));

    if let Some(vault_id) = meta.get("vaultId").and_then(Value::as_str)
        && valid_id(vault_id)
    {
        return Ok(vault_id.to_string());
    }

    let vault_id = new_id();
    meta["vaultId"] = Value::String(vault_id.clone());

    if meta.get("version").is_none() {
        meta["version"] = json!(1);
    }

    let bytes = serde_json::to_vec_pretty(&meta).map_err(|error| error.to_string())?;
    atomic_write(&path, &bytes)?;

    Ok(vault_id)
}

pub(crate) fn ensure_device_id_at(path: &Path) -> Result<String, String> {
    let mut meta = read_json(path).unwrap_or_else(|_| json!({}));

    if let Some(device_id) = meta.get("deviceId").and_then(Value::as_str)
        && valid_id(device_id)
    {
        return Ok(device_id.to_string());
    }

    let device_id = new_id();
    meta["deviceId"] = Value::String(device_id.clone());

    let bytes = serde_json::to_vec_pretty(&meta).map_err(|error| error.to_string())?;
    atomic_write(path, &bytes)?;

    Ok(device_id)
}

fn read_state_at(root: &Path) -> SyncState {
    read_json(&state_path(root))
        .ok()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default()
}

/// Copying a vault also copies `.maru/sync`; a new installation must not
/// inherit the old device's sequence numbers or offsets.
fn read_state_for(root: &Path, device_id: &str) -> SyncState {
    let mut state = read_state_at(root);

    if !state.device_id.is_empty() && state.device_id != device_id {
        state = SyncState::default();
        state.device_id = device_id.to_string();

        if let Err(error) = write_state_at(root, &state) {
            log::warn!("Could not reset sync state for a new device: {error}");
        }
    }

    state
}

fn write_state_at(root: &Path, state: &SyncState) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?;
    atomic_write(&state_path(root), &bytes)
}

fn update_hash(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;

    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }

    format!("{hash:016x}")
}

fn validate_doc(doc: &str) -> Result<(), String> {
    if doc == "meta" || valid_id(doc) {
        return Ok(());
    }

    Err(format!("Invalid sync document: {doc}"))
}

fn validate_kind(kind: &str) -> Result<(), String> {
    if matches!(kind, "update" | "seed" | "snapshot") {
        return Ok(());
    }

    Err(format!("Unknown sync entry kind: {kind}"))
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub(crate) fn append_update_at(
    root: &Path,
    doc: &str,
    kind: &str,
    data: &str,
    device_id: &str,
) -> Result<SyncAppendResult, String> {
    validate_doc(doc)?;
    validate_kind(kind)?;

    let bytes = BASE64
        .decode(data.as_bytes())
        .map_err(|error| format!("Invalid sync payload: {error}"))?;

    if bytes.is_empty() {
        return Err("Sync payload is empty".to_string());
    }

    if bytes.len() > MAX_UPDATE_BYTES {
        return Err("Sync payload is too large".to_string());
    }

    let path = outbox_path(root, device_id)?;
    let mut state = read_state_for(root, device_id);
    let hash = update_hash(&bytes);

    if state.hashes.iter().any(|candidate| candidate == &hash) {
        return Ok(SyncAppendResult {
            seq: state.local_seq,
            appended: false,
            pending: state.local_seq.saturating_sub(state.pushed_seq),
        });
    }

    state.device_id = device_id.to_string();
    state.local_seq += 1;
    let seq = state.local_seq;

    let entry = json!({
        "seq": seq,
        "at": now(),
        "doc": doc,
        "kind": kind,
        "hash": hash,
        "data": data,
    });
    let line = serde_json::to_string(&entry).map_err(|error| error.to_string())?;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    file.write_all(format!("{line}\n").as_bytes())
        .map_err(|error| error.to_string())?;
    file.flush().map_err(|error| error.to_string())?;
    file.sync_data().map_err(|error| error.to_string())?;

    state.hashes.push(hash);

    if state.hashes.len() > MAX_HASHES {
        let keep = state.hashes.len() - MAX_HASHES;
        state.hashes.drain(0..keep);
    }

    write_state_at(root, &state)?;

    Ok(SyncAppendResult {
        seq,
        appended: true,
        pending: state.local_seq.saturating_sub(state.pushed_seq),
    })
}

pub(crate) fn push_updates_at(
    root: &Path,
    target_dir: &Path,
    device_id: &str,
) -> Result<SyncPushResult, String> {
    if !valid_id(device_id) {
        return Err(format!("Invalid device id: {device_id}"));
    }

    let mut state = read_state_for(root, device_id);
    let path = outbox_path(root, device_id)?;

    if !path.exists() {
        return Ok(SyncPushResult {
            pushed: 0,
            pending: 0,
        });
    }

    let text = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let mut lines: Vec<(u64, String)> = Vec::new();

    for line in text.lines().filter(|line| !line.trim().is_empty()) {
        match serde_json::from_str::<Value>(line) {
            Ok(value) => {
                let seq = value.get("seq").and_then(Value::as_u64).unwrap_or(0);

                if seq > state.pushed_seq {
                    lines.push((seq, line.to_string()));
                }
            }
            Err(error) => log::warn!("Skipping malformed outbox line: {error}"),
        }
    }

    if lines.is_empty() {
        return Ok(SyncPushResult {
            pushed: 0,
            pending: state.local_seq.saturating_sub(state.pushed_seq),
        });
    }

    let vault_id = ensure_vault_id_at(root)?;
    let updates = target_dir.join(vault_id).join("updates");
    fs::create_dir_all(&updates).map_err(|error| error.to_string())?;
    let target = updates.join(format!("{device_id}.log"));

    let result = (|| -> Result<usize, String> {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&target)
            .map_err(|error| error.to_string())?;

        for (_, line) in &lines {
            file.write_all(format!("{line}\n").as_bytes())
                .map_err(|error| error.to_string())?;
        }

        file.flush().map_err(|error| error.to_string())?;
        file.sync_data().map_err(|error| error.to_string())?;
        Ok(lines.len())
    })();

    match result {
        Ok(pushed) => {
            let max_seq = lines.iter().map(|(seq, _)| *seq).max().unwrap_or(0);
            state.pushed_seq = state.pushed_seq.max(max_seq);
            state.last_push_at = Some(now());
            state.last_error = None;
            write_state_at(root, &state)?;

            Ok(SyncPushResult {
                pushed,
                pending: state.local_seq.saturating_sub(state.pushed_seq),
            })
        }
        Err(error) => {
            state.last_error = Some(error.clone());
            let _ = write_state_at(root, &state);
            Err(error)
        }
    }
}

pub(crate) fn pull_chunks_at(
    root: &Path,
    source_dir: &Path,
    device_id: &str,
) -> Result<Vec<SyncChunk>, String> {
    if !valid_id(device_id) {
        return Err(format!("Invalid device id: {device_id}"));
    }

    let vault_id = ensure_vault_id_at(root)?;
    let updates = source_dir.join(vault_id).join("updates");

    if !updates.exists() {
        return Ok(Vec::new());
    }

    let state = read_state_for(root, device_id);
    let mut chunks = Vec::new();
    let mut entries: Vec<PathBuf> = fs::read_dir(&updates)
        .map_err(|error| error.to_string())?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("log"))
        .collect();
    entries.sort();

    for path in entries {
        let remote = path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();

        if remote == device_id || !valid_id(&remote) {
            continue;
        }

        let length = fs::metadata(&path)
            .map_err(|error| error.to_string())?
            .len();
        let mut start = state.offsets.get(&remote).copied().unwrap_or(0);

        if start > length {
            start = 0;
        }

        if start == length {
            continue;
        }

        let mut file = fs::File::open(&path).map_err(|error| error.to_string())?;
        file.seek(SeekFrom::Start(start))
            .map_err(|error| error.to_string())?;

        let limit = MAX_CHUNK_BYTES.min(length - start);
        let mut buffer = Vec::with_capacity(limit as usize);
        file.take(limit)
            .read_to_end(&mut buffer)
            .map_err(|error| error.to_string())?;

        let Some(last_newline) = buffer.iter().rposition(|byte| *byte == b'\n') else {
            continue;
        };

        chunks.push(SyncChunk {
            device_id: remote,
            start,
            next_offset: start + last_newline as u64 + 1,
            data: String::from_utf8_lossy(&buffer[..=last_newline]).into_owned(),
        });
    }

    Ok(chunks)
}

pub(crate) fn ack_offsets_at(root: &Path, acks: &[SyncAck]) -> Result<(), String> {
    let mut state = read_state_at(root);

    for ack in acks {
        if !valid_id(&ack.device_id) {
            return Err(format!("Invalid device id: {}", ack.device_id));
        }

        let current = state.offsets.get(&ack.device_id).copied().unwrap_or(0);
        state
            .offsets
            .insert(ack.device_id.clone(), current.max(ack.offset));
    }

    state.last_pull_at = Some(now());
    write_state_at(root, &state)
}

pub(crate) fn status_at(root: &Path, device_id: &str) -> Result<SyncStatus, String> {
    let state = read_state_for(root, device_id);
    Ok(SyncStatus {
        vault_id: ensure_vault_id_at(root)?,
        device_id: device_id.to_string(),
        local_seq: state.local_seq,
        pushed_seq: state.pushed_seq,
        pending: state.local_seq.saturating_sub(state.pushed_seq),
        offsets: state.offsets,
        last_push_at: state.last_push_at,
        last_pull_at: state.last_pull_at,
        last_error: state.last_error,
    })
}

#[tauri::command]
pub fn sync_identity(app: AppHandle, state: State<'_, VaultState>) -> Result<SyncIdentity, String> {
    let root = active_root(&state)?;
    let vault_id = ensure_vault_id_at(&root)?;
    let config = app
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&config).map_err(|error| error.to_string())?;
    let device_id = ensure_device_id_at(&config.join("device.json"))?;

    Ok(SyncIdentity {
        vault_id,
        device_id,
    })
}

#[tauri::command]
pub fn sync_append(
    doc: String,
    kind: String,
    data: String,
    device_id: String,
    state: State<'_, VaultState>,
) -> Result<SyncAppendResult, String> {
    let root = active_root(&state)?;
    append_update_at(&root, &doc, &kind, &data, &device_id)
}

#[tauri::command]
pub fn sync_push(
    sync_dir: String,
    device_id: String,
    state: State<'_, VaultState>,
) -> Result<SyncPushResult, String> {
    let root = active_root(&state)?;
    push_updates_at(&root, Path::new(&sync_dir), &device_id)
}

#[tauri::command]
pub fn sync_pull(
    sync_dir: String,
    device_id: String,
    state: State<'_, VaultState>,
) -> Result<Vec<SyncChunk>, String> {
    let root = active_root(&state)?;
    pull_chunks_at(&root, Path::new(&sync_dir), &device_id)
}

#[tauri::command]
pub fn sync_ack(acks: Vec<SyncAck>, state: State<'_, VaultState>) -> Result<(), String> {
    let root = active_root(&state)?;
    ack_offsets_at(&root, &acks)
}

#[tauri::command]
pub fn sync_status(device_id: String, state: State<'_, VaultState>) -> Result<SyncStatus, String> {
    let root = active_root(&state)?;
    status_at(&root, &device_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::create_vault_at;

    fn base64(bytes: &[u8]) -> String {
        BASE64.encode(bytes)
    }

    fn test_device() -> String {
        new_id()
    }

    #[test]
    fn generates_valid_ids() {
        let first = new_id();
        let second = new_id();

        assert!(valid_id(&first));
        assert!(valid_id(&second));
        assert_ne!(first, second);
    }

    #[test]
    fn creates_a_stable_vault_id() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let first = ensure_vault_id_at(&root).unwrap();
        let second = ensure_vault_id_at(&root).unwrap();

        assert!(valid_id(&first));
        assert_eq!(first, second);
        assert_eq!(read_json(&meta_path(&root)).unwrap()["vaultId"], first);
    }

    #[test]
    fn appends_dedupes_and_pushes_updates() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();

        let first = append_update_at(&root, "meta", "update", &base64(b"one"), &device).unwrap();
        assert!(first.appended);
        assert_eq!(first.seq, 1);

        let duplicate =
            append_update_at(&root, "meta", "update", &base64(b"one"), &device).unwrap();
        assert!(!duplicate.appended);
        assert_eq!(duplicate.seq, 1);

        let second = append_update_at(&root, "meta", "update", &base64(b"two"), &device).unwrap();
        assert_eq!(second.seq, 2);
        assert_eq!(second.pending, 2);

        let target = temp.path().join("sync");
        let pushed = push_updates_at(&root, &target, &device).unwrap();
        assert_eq!(pushed.pushed, 2);
        assert_eq!(pushed.pending, 0);

        let vault_id = ensure_vault_id_at(&root).unwrap();
        let remote = target
            .join(vault_id)
            .join("updates")
            .join(format!("{device}.log"));
        let lines: Vec<String> = fs::read_to_string(remote)
            .unwrap()
            .lines()
            .map(ToString::to_string)
            .collect();
        assert_eq!(lines.len(), 2);

        let pushed_again = push_updates_at(&root, &target, &device).unwrap();
        assert_eq!(pushed_again.pushed, 0);
    }

    #[test]
    fn pulls_only_complete_new_lines() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let local = test_device();
        let remote = test_device();
        let vault_id = ensure_vault_id_at(&root).unwrap();
        let source = temp.path().join("sync");
        let updates = source.join(&vault_id).join("updates");
        fs::create_dir_all(&updates).unwrap();
        let path = updates.join(format!("{remote}.log"));

        fs::write(&path, "{\"seq\":1}\n{\"seq\":2").unwrap();

        let chunks = pull_chunks_at(&root, &source, &local).unwrap();
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].data, "{\"seq\":1}\n");
        assert_eq!(chunks[0].next_offset, 10);

        fs::write(&path, "{\"seq\":1}\n{\"seq\":2}\n").unwrap();

        let chunks = pull_chunks_at(&root, &source, &local).unwrap();
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].data, "{\"seq\":1}\n{\"seq\":2}\n");

        ack_offsets_at(
            &root,
            &[SyncAck {
                device_id: remote.clone(),
                offset: chunks[0].next_offset,
            }],
        )
        .unwrap();

        assert!(pull_chunks_at(&root, &source, &local).unwrap().is_empty());

        // Offsets are durable.
        assert_eq!(read_state_at(&root).offsets.get(&remote).copied(), Some(20));
    }

    #[test]
    fn reports_pending_and_offsets() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();

        append_update_at(&root, "meta", "snapshot", &base64(b"state"), &device).unwrap();

        let status = status_at(&root, &device).unwrap();
        assert_eq!(status.local_seq, 1);
        assert_eq!(status.pending, 1);
        assert!(status.last_push_at.is_none());
    }

    #[test]
    fn resets_state_when_the_vault_moves_to_a_new_device() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let first = test_device();
        let second = test_device();

        append_update_at(&root, "meta", "update", &base64(b"one"), &first).unwrap();
        assert_eq!(status_at(&root, &first).unwrap().local_seq, 1);

        let status = status_at(&root, &second).unwrap();
        assert_eq!(status.device_id, second);
        assert_eq!(status.local_seq, 0);
        assert_eq!(status.pending, 0);
        assert!(status.offsets.is_empty());
    }

    #[test]
    fn rejects_invalid_sync_entries() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();

        assert!(append_update_at(&root, "../evil", "update", &base64(b"x"), &device).is_err());
        assert!(append_update_at(&root, "meta", "unknown", &base64(b"x"), &device).is_err());
        assert!(append_update_at(&root, "meta", "update", "not base64!?", &device).is_err());
    }
}
