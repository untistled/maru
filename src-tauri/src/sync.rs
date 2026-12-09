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
const COMPACT_THRESHOLD_BYTES: u64 = 256 * 1024;
const COMPACT_MIN_ENTRIES: u64 = 64;
const YJS_DIR: &str = ".maru/yjs";
const MAX_BLOB_BYTES: usize = 16 * 1024 * 1024;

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
    pub shared_generation: u64,
    #[serde(default)]
    pub last_compact_seq: u64,
    #[serde(default)]
    pub last_shared_compact_seq: u64,
    #[serde(default)]
    pub checkpoint_at: Option<String>,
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
    pub shared_generation: u64,
    pub checkpoint_at: Option<String>,
    pub offsets: HashMap<String, u64>,
    pub last_push_at: Option<String>,
    pub last_pull_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCompactResult {
    pub outbox_entries: usize,
    pub shared_entries: usize,
    pub generation: u64,
    pub outbox_bytes: u64,
    pub shared_bytes: u64,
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

fn valid_log_key(key: &str) -> bool {
    if valid_id(key) {
        return true;
    }

    key.rsplit_once("-g")
        .map(|(device, generation)| valid_id(device) && generation.parse::<u64>().is_ok())
        .unwrap_or(false)
}

fn latest_own_generation(updates: &Path, device_id: &str) -> u64 {
    fs::read_dir(updates)
        .ok()
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok().map(|entry| entry.path()))
                .filter_map(|path| parse_log_file(&path))
                .filter(|log| log.device_id == device_id)
                .map(|log| log.generation)
                .max()
                .unwrap_or(0)
        })
        .unwrap_or(0)
}

fn shared_log_name(device_id: &str, generation: u64) -> String {
    if generation == 0 {
        format!("{device_id}.log")
    } else {
        format!("{device_id}-g{generation}.log")
    }
}

#[derive(Debug, Clone)]
struct LogFile {
    device_id: String,
    generation: u64,
    key: String,
    path: PathBuf,
}

fn parse_log_file(path: &Path) -> Option<LogFile> {
    if path.extension().and_then(|value| value.to_str()) != Some("log") {
        return None;
    }

    let stem = path.file_stem()?.to_str()?.to_string();

    if valid_id(&stem) {
        return Some(LogFile {
            device_id: stem.clone(),
            generation: 0,
            key: stem,
            path: path.to_path_buf(),
        });
    }

    let (device_id, generation) = stem.rsplit_once("-g")?;
    let generation = generation.parse::<u64>().ok()?;

    if !valid_id(device_id) {
        return None;
    }

    Some(LogFile {
        device_id: device_id.to_string(),
        generation,
        key: stem,
        path: path.to_path_buf(),
    })
}

/// Full Yjs state for every persisted doc. A checkpoint is merge-safe: it is
/// just `encodeStateAsUpdate`, never a replacement snapshot.
fn checkpoint_lines(root: &Path, start_seq: u64) -> Result<(u64, Vec<(u64, String)>), String> {
    let directory = root.join(YJS_DIR);
    let mut files: Vec<PathBuf> = match fs::read_dir(&directory) {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("bin"))
            .collect(),
        Err(_) => return Ok((start_seq, Vec::new())),
    };

    files.sort_by_key(|path| {
        let name = path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or_default();

        if name == "meta" {
            String::new()
        } else {
            name.to_string()
        }
    });

    let at = now();
    let mut seq = start_seq;
    let mut lines = Vec::new();

    for path in files {
        let Some(name) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };

        if name != "meta" && !valid_id(name) {
            continue;
        }

        let Ok(bytes) = fs::read(&path) else {
            continue;
        };

        if bytes.is_empty() {
            continue;
        }

        let hash = update_hash(&bytes);
        let entry = json!({
            "seq": seq,
            "at": at,
            "doc": name,
            "kind": "checkpoint",
            "hash": hash,
            "data": BASE64.encode(&bytes),
        });
        let line = serde_json::to_string(&entry).map_err(|error| error.to_string())?;
        lines.push((seq, line));

        if start_seq > 0 {
            seq += 1;
        }
    }

    Ok((seq, lines))
}

fn write_outbox_lines(root: &Path, device_id: &str, lines: &[(u64, String)]) -> Result<(), String> {
    let path = outbox_path(root, device_id)?;

    if lines.is_empty() {
        return atomic_write(&path, b"");
    }

    let mut content = String::new();

    for (_, line) in lines {
        content.push_str(line);
        content.push('\n');
    }

    atomic_write(&path, content.as_bytes())
}

fn append_hashes(state: &mut SyncState, lines: &[(u64, String)]) {
    for (_, line) in lines {
        if let Ok(value) = serde_json::from_str::<Value>(line)
            && let Some(hash) = value.get("hash").and_then(Value::as_str)
        {
            state.hashes.push(hash.to_string());
        }
    }

    if state.hashes.len() > MAX_HASHES {
        let keep = state.hashes.len() - MAX_HASHES;
        state.hashes.drain(0..keep);
    }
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

fn read_pending_outbox_lines(
    root: &Path,
    device_id: &str,
    pushed_seq: u64,
) -> Result<Vec<(u64, String)>, String> {
    let path = outbox_path(root, device_id)?;

    if !path.exists() {
        return Ok(Vec::new());
    }

    let text = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let mut lines = Vec::new();

    for line in text.lines().filter(|line| !line.trim().is_empty()) {
        match serde_json::from_str::<Value>(line) {
            Ok(value) => {
                let seq = value.get("seq").and_then(Value::as_u64).unwrap_or(0);

                if seq > pushed_seq {
                    lines.push((seq, line.to_string()));
                }
            }
            Err(error) => log::warn!("Skipping malformed outbox line: {error}"),
        }
    }

    Ok(lines)
}

/// Replaces the outbox with full-state checkpoints. The caller must flush
/// meta/node `.bin` files first; otherwise a pending update could be dropped.
pub(crate) fn compact_outbox_at(root: &Path, device_id: &str) -> Result<usize, String> {
    let mut state = read_state_for(root, device_id);

    if state.local_seq > 0 && state.last_compact_seq == state.local_seq {
        return Ok(0);
    }

    let (_, lines) = checkpoint_lines(root, state.local_seq + 1)?;

    if lines.is_empty() {
        return Ok(0);
    }

    write_outbox_lines(root, device_id, &lines)?;

    let max_seq = lines
        .iter()
        .map(|(seq, _)| *seq)
        .max()
        .unwrap_or(state.local_seq);
    state.local_seq = state.local_seq.max(max_seq);
    append_hashes(&mut state, &lines);
    state.last_compact_seq = state.local_seq;
    write_state_at(root, &state)?;

    Ok(lines.len())
}

fn compact_shared_log_at(root: &Path, target_dir: &Path, device_id: &str) -> Result<usize, String> {
    let mut state = read_state_for(root, device_id);
    let vault_id = ensure_vault_id_at(root)?;
    let updates = target_dir.join(vault_id).join("updates");
    fs::create_dir_all(&updates).map_err(|error| error.to_string())?;

    let pending = read_pending_outbox_lines(root, device_id, state.pushed_seq)?;
    let (_, checkpoints) = checkpoint_lines(root, 0)?;

    if checkpoints.is_empty() && pending.is_empty() {
        return Ok(0);
    }

    if pending.is_empty()
        && state.checkpoint_at.is_some()
        && state.last_shared_compact_seq == state.local_seq
    {
        return Ok(0);
    }

    let generation = latest_own_generation(&updates, device_id).max(state.shared_generation) + 1;
    let target = updates.join(shared_log_name(device_id, generation));
    let mut content = String::new();

    for (_, line) in &checkpoints {
        content.push_str(line);
        content.push('\n');
    }

    for (_, line) in &pending {
        content.push_str(line);
        content.push('\n');
    }

    atomic_write(&target, content.as_bytes())?;

    for entry in fs::read_dir(&updates).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();

        if let Some(log) = parse_log_file(&path)
            && log.device_id == device_id
            && path != target
        {
            let _ = fs::remove_file(&path);
        }
    }

    // Everything pending is inside the new generation now.
    atomic_write(&outbox_path(root, device_id)?, b"")?;

    state.shared_generation = generation;
    state.pushed_seq = state.local_seq;
    state.last_shared_compact_seq = state.local_seq;
    state.last_compact_seq = state.local_seq;
    state.checkpoint_at = Some(now());
    state.last_push_at = Some(now());
    state.last_error = None;
    append_hashes(&mut state, &checkpoints);
    write_state_at(root, &state)?;

    Ok(checkpoints.len() + pending.len())
}

pub(crate) fn compact_sync_at(
    root: &Path,
    target_dir: Option<&Path>,
    device_id: &str,
    force: bool,
) -> Result<SyncCompactResult, String> {
    let state = read_state_for(root, device_id);
    let outbox_file = outbox_path(root, device_id)?;
    let outbox_bytes = fs::metadata(&outbox_file)
        .map(|meta| meta.len())
        .unwrap_or(0);
    let outbox_ready = force
        || (outbox_bytes >= COMPACT_THRESHOLD_BYTES
            && state.local_seq.saturating_sub(state.last_compact_seq) >= COMPACT_MIN_ENTRIES);
    let mut outbox_entries = 0;
    let mut shared_entries = 0;
    let mut shared_bytes = 0;

    if let Some(target_dir) = target_dir {
        let vault_id = ensure_vault_id_at(root)?;
        let updates = target_dir.join(vault_id).join("updates");
        let generation = latest_own_generation(&updates, device_id).max(state.shared_generation);
        let shared_file = updates.join(shared_log_name(device_id, generation));
        shared_bytes = fs::metadata(&shared_file)
            .map(|meta| meta.len())
            .unwrap_or(0);
        let shared_ready = force
            || (shared_bytes >= COMPACT_THRESHOLD_BYTES
                && state
                    .local_seq
                    .saturating_sub(state.last_shared_compact_seq)
                    >= COMPACT_MIN_ENTRIES);

        if shared_ready {
            shared_entries = compact_shared_log_at(root, target_dir, device_id)?;
            let latest = read_state_for(root, device_id);
            let shared_file = updates.join(shared_log_name(device_id, latest.shared_generation));
            shared_bytes = fs::metadata(shared_file)
                .map(|meta| meta.len())
                .unwrap_or(0);
        } else if outbox_ready {
            outbox_entries = compact_outbox_at(root, device_id)?;
        }
    } else if outbox_ready {
        outbox_entries = compact_outbox_at(root, device_id)?;
    }

    let outbox_bytes = fs::metadata(outbox_file)
        .map(|meta| meta.len())
        .unwrap_or(0);

    Ok(SyncCompactResult {
        outbox_entries,
        shared_entries,
        generation: read_state_for(root, device_id).shared_generation,
        outbox_bytes,
        shared_bytes,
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

    let lines = read_pending_outbox_lines(root, device_id, state.pushed_seq)?;

    if lines.is_empty() {
        return Ok(SyncPushResult {
            pushed: 0,
            pending: state.local_seq.saturating_sub(state.pushed_seq),
        });
    }

    let vault_id = ensure_vault_id_at(root)?;
    let updates = target_dir.join(vault_id).join("updates");
    fs::create_dir_all(&updates).map_err(|error| error.to_string())?;
    let generation = latest_own_generation(&updates, device_id).max(state.shared_generation);
    let target = updates.join(shared_log_name(device_id, generation));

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
            state.shared_generation = generation;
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
    let mut latest: HashMap<String, LogFile> = HashMap::new();

    for entry in fs::read_dir(&updates).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();
        let Some(log) = parse_log_file(&path) else {
            continue;
        };

        if log.device_id == device_id {
            continue;
        }

        match latest.get(&log.device_id) {
            Some(current) if current.generation >= log.generation => {}
            _ => {
                latest.insert(log.device_id.clone(), log);
            }
        }
    }

    let mut logs: Vec<LogFile> = latest.into_values().collect();
    logs.sort_by(|left, right| left.device_id.cmp(&right.device_id));
    let mut chunks = Vec::new();

    for log in logs {
        let length = fs::metadata(&log.path)
            .map_err(|error| error.to_string())?
            .len();
        let mut start = state.offsets.get(&log.key).copied().unwrap_or(0);

        if start > length {
            start = 0;
        }

        if start == length {
            continue;
        }

        let mut file = fs::File::open(&log.path).map_err(|error| error.to_string())?;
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
            device_id: log.key,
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
        if !valid_log_key(&ack.device_id) {
            return Err(format!("Invalid sync log key: {}", ack.device_id));
        }

        let current = state.offsets.get(&ack.device_id).copied().unwrap_or(0);
        state
            .offsets
            .insert(ack.device_id.clone(), current.max(ack.offset));
    }

    state.last_pull_at = Some(now());
    write_state_at(root, &state)
}

pub(crate) fn valid_blob_hash(hash: &str) -> bool {
    hash.len() >= 8
        && hash.len() <= 128
        && hash
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

pub(crate) fn put_blob_at(
    root: &Path,
    target_dir: &Path,
    hash: &str,
    data: &str,
) -> Result<bool, String> {
    if !valid_blob_hash(hash) {
        return Err(format!("Invalid blob hash: {hash}"));
    }

    let bytes = BASE64
        .decode(data.as_bytes())
        .map_err(|error| format!("Invalid blob payload: {error}"))?;

    if bytes.len() > MAX_BLOB_BYTES {
        return Err("Blob is too large".to_string());
    }

    let vault_id = ensure_vault_id_at(root)?;
    let directory = target_dir.join(vault_id).join("blobs");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let path = directory.join(hash);

    if path.exists() {
        return Ok(false);
    }

    atomic_write(&path, &bytes)?;
    Ok(true)
}

pub(crate) fn get_blob_at(
    root: &Path,
    target_dir: &Path,
    hash: &str,
) -> Result<Option<String>, String> {
    if !valid_blob_hash(hash) {
        return Err(format!("Invalid blob hash: {hash}"));
    }

    let vault_id = ensure_vault_id_at(root)?;
    let path = target_dir.join(vault_id).join("blobs").join(hash);

    match fs::read(path) {
        Ok(bytes) => Ok(Some(BASE64.encode(bytes))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn join_vault_at(
    root: &Path,
    target_dir: &Path,
    vault_id: &str,
    device_id: &str,
) -> Result<(), String> {
    if !valid_id(vault_id) {
        return Err(format!("Invalid vault id: {vault_id}"));
    }

    if !crate::vault::list_node_ids_at(root)?.is_empty() {
        return Err("Only an empty vault can join an existing sync vault".to_string());
    }

    if !target_dir.join(vault_id).join("updates").exists() {
        return Err(format!("Sync vault not found: {vault_id}"));
    }

    let path = meta_path(root);
    let mut meta = read_json(&path).unwrap_or_else(|_| json!({ "version": 1 }));
    meta["vaultId"] = Value::String(vault_id.to_string());
    atomic_write(
        &path,
        &serde_json::to_vec_pretty(&meta).map_err(|error| error.to_string())?,
    )?;

    let yjs = root.join(YJS_DIR);

    if yjs.exists() {
        for entry in fs::read_dir(&yjs).map_err(|error| error.to_string())? {
            let path = entry.map_err(|error| error.to_string())?.path();

            if path.extension().and_then(|value| value.to_str()) == Some("bin") {
                let _ = fs::remove_file(path);
            }
        }
    }

    atomic_write(&outbox_path(root, device_id)?, b"")?;
    write_state_at(
        root,
        &SyncState {
            device_id: device_id.to_string(),
            ..SyncState::default()
        },
    )
}

pub(crate) fn reset_sync_at(root: &Path, device_id: &str) -> Result<(), String> {
    let current = read_state_for(root, device_id);
    let state = SyncState {
        device_id: device_id.to_string(),
        shared_generation: current.shared_generation,
        ..SyncState::default()
    };

    atomic_write(&outbox_path(root, device_id)?, b"")?;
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
        shared_generation: state.shared_generation,
        checkpoint_at: state.checkpoint_at,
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

#[tauri::command]
pub fn sync_compact(
    sync_dir: Option<String>,
    device_id: String,
    force: Option<bool>,
    state: State<'_, VaultState>,
) -> Result<SyncCompactResult, String> {
    let root = active_root(&state)?;
    let target = sync_dir.as_deref().map(Path::new);

    compact_sync_at(&root, target, &device_id, force.unwrap_or(false))
}

#[tauri::command]
pub fn sync_reset(device_id: String, state: State<'_, VaultState>) -> Result<(), String> {
    let root = active_root(&state)?;
    reset_sync_at(&root, &device_id)
}

#[tauri::command]
pub fn sync_join(
    sync_dir: String,
    vault_id: String,
    device_id: String,
    state: State<'_, VaultState>,
) -> Result<(), String> {
    let root = active_root(&state)?;
    join_vault_at(&root, Path::new(&sync_dir), &vault_id, &device_id)
}

#[tauri::command]
pub fn sync_blob_put(
    sync_dir: String,
    hash: String,
    data: String,
    state: State<'_, VaultState>,
) -> Result<bool, String> {
    let root = active_root(&state)?;
    put_blob_at(&root, Path::new(&sync_dir), &hash, &data)
}

#[tauri::command]
pub fn sync_blob_get(
    sync_dir: String,
    hash: String,
    state: State<'_, VaultState>,
) -> Result<Option<String>, String> {
    let root = active_root(&state)?;
    get_blob_at(&root, Path::new(&sync_dir), &hash)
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

    fn write_yjs(root: &Path, name: &str, bytes: &[u8]) {
        let directory = root.join(YJS_DIR);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join(format!("{name}.bin")), bytes).unwrap();
    }

    #[test]
    fn compacts_the_outbox_into_checkpoints() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();
        let node = new_id();

        write_yjs(&root, "meta", b"meta-state");
        write_yjs(&root, &node, b"node-state");
        append_update_at(&root, "meta", "update", &base64(b"one"), &device).unwrap();
        append_update_at(&root, "meta", "update", &base64(b"two"), &device).unwrap();

        let count = compact_outbox_at(&root, &device).unwrap();
        assert_eq!(count, 2);

        let outbox = fs::read_to_string(outbox_path(&root, &device).unwrap()).unwrap();
        let entries: Vec<Value> = outbox
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();

        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|entry| entry["kind"] == "checkpoint"));
        assert_eq!(entries[0]["doc"], "meta");
        assert_eq!(entries[1]["doc"], node);
        assert_eq!(read_state_at(&root).local_seq, 4);
        assert_eq!(status_at(&root, &device).unwrap().pending, 4);
    }

    #[test]
    fn compacts_the_shared_log_into_a_new_generation() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();
        let other = test_device();
        let node = new_id();
        let target = temp.path().join("sync");

        write_yjs(&root, "meta", b"meta-state");
        write_yjs(&root, &node, b"node-state");
        append_update_at(&root, "meta", "update", &base64(b"one"), &device).unwrap();
        push_updates_at(&root, &target, &device).unwrap();
        append_update_at(&root, "meta", "update", &base64(b"two"), &device).unwrap();

        let result = compact_sync_at(&root, Some(&target), &device, true).unwrap();
        assert_eq!(result.generation, 1);
        assert!(result.shared_entries >= 3);
        assert_eq!(result.outbox_bytes, 0);

        let vault_id = ensure_vault_id_at(&root).unwrap();
        let updates = target.join(vault_id).join("updates");
        let files: Vec<String> = fs::read_dir(&updates)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files, vec![format!("{device}-g1.log")]);

        let state = read_state_at(&root);
        assert_eq!(state.shared_generation, 1);
        assert_eq!(state.pushed_seq, state.local_seq);

        let chunks = pull_chunks_at(&root, &target, &other).unwrap();
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].device_id, format!("{device}-g1"));
        assert!(chunks[0].data.contains("\"kind\":\"checkpoint\""));

        ack_offsets_at(
            &root,
            &[SyncAck {
                device_id: chunks[0].device_id.clone(),
                offset: chunks[0].next_offset,
            }],
        )
        .unwrap();
        assert!(pull_chunks_at(&root, &target, &other).unwrap().is_empty());
    }

    #[test]
    fn pulls_only_the_latest_generation() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let local = test_device();
        let remote = test_device();
        let vault_id = ensure_vault_id_at(&root).unwrap();
        let source = temp.path().join("sync");
        let updates = source.join(vault_id).join("updates");
        fs::create_dir_all(&updates).unwrap();

        fs::write(updates.join(format!("{remote}.log")), "gen0\n").unwrap();
        fs::write(updates.join(format!("{remote}-g2.log")), "gen2\n").unwrap();

        let chunks = pull_chunks_at(&root, &source, &local).unwrap();
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].device_id, format!("{remote}-g2"));
        assert_eq!(chunks[0].data, "gen2\n");

        ack_offsets_at(
            &root,
            &[SyncAck {
                device_id: chunks[0].device_id.clone(),
                offset: chunks[0].next_offset,
            }],
        )
        .unwrap();
        assert!(pull_chunks_at(&root, &source, &local).unwrap().is_empty());
    }

    #[test]
    fn resumes_the_latest_own_generation_even_without_state() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();
        let target = temp.path().join("sync");
        let vault_id = ensure_vault_id_at(&root).unwrap();
        let updates = target.join(vault_id).join("updates");
        fs::create_dir_all(&updates).unwrap();
        fs::write(updates.join(format!("{device}-g3.log")), "").unwrap();

        append_update_at(&root, "meta", "update", &base64(b"one"), &device).unwrap();
        push_updates_at(&root, &target, &device).unwrap();

        assert!(!updates.join(format!("{device}.log")).exists());
        assert!(
            fs::read_to_string(updates.join(format!("{device}-g3.log")))
                .unwrap()
                .contains("\"seq\":1")
        );
        assert_eq!(read_state_at(&root).shared_generation, 3);
    }

    #[test]
    fn resets_the_outbox_without_forgetting_the_generation() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let device = test_device();

        append_update_at(&root, "meta", "update", &base64(b"one"), &device).unwrap();
        let mut state = read_state_at(&root);
        state.shared_generation = 4;
        state.offsets.insert("remote".to_string(), 9);
        write_state_at(&root, &state).unwrap();

        reset_sync_at(&root, &device).unwrap();

        let reset = read_state_at(&root);
        assert_eq!(reset.local_seq, 0);
        assert_eq!(reset.pushed_seq, 0);
        assert_eq!(reset.shared_generation, 4);
        assert!(reset.offsets.is_empty());
        assert_eq!(
            fs::read_to_string(outbox_path(&root, &device).unwrap()).unwrap(),
            ""
        );
    }

    #[test]
    fn round_trips_attachment_blobs() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let target = temp.path().join("sync");
        let hash = "abc123def456";

        assert!(put_blob_at(&root, &target, hash, &base64(b"blob-bytes")).unwrap());
        assert!(!put_blob_at(&root, &target, hash, &base64(b"blob-bytes")).unwrap());
        assert_eq!(
            get_blob_at(&root, &target, hash).unwrap(),
            Some(base64(b"blob-bytes"))
        );
        assert!(put_blob_at(&root, &target, "../evil", &base64(b"x")).is_err());
        assert_eq!(get_blob_at(&root, &target, "missing123").unwrap(), None);
    }

    #[test]
    fn joins_an_empty_vault_into_an_existing_sync_vault() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("local")).unwrap();
        let remote = create_vault_at(&temp.path().join("remote")).unwrap();
        let vault_id = ensure_vault_id_at(&remote).unwrap();
        let target = temp.path().join("sync");
        fs::create_dir_all(target.join(&vault_id).join("updates")).unwrap();
        let device = test_device();

        write_yjs(&root, "meta", b"local-empty-meta");
        append_update_at(&root, "meta", "update", &base64(b"old"), &device).unwrap();

        join_vault_at(&root, &target, &vault_id, &device).unwrap();

        assert_eq!(read_json(&meta_path(&root)).unwrap()["vaultId"], vault_id);
        assert!(!root.join(YJS_DIR).join("meta.bin").exists());
        assert_eq!(read_state_at(&root).local_seq, 0);
        assert_eq!(
            fs::read_to_string(outbox_path(&root, &device).unwrap()).unwrap(),
            ""
        );
        assert!(join_vault_at(&root, &target, &vault_id, &device).is_ok());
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
