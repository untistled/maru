use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, State};

const CROCKFORD: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GRAPH_FILE: &str = "graph.json";
const JOURNAL_FILE: &str = ".maru/journal/ops.jsonl";
const INDEX_FILE: &str = ".maru/index.sqlite";
const INDEX_SCHEMA: &str = "1";
const NODES_DIR: &str = "nodes";
const META_DIR: &str = ".maru";
const META_FILE: &str = ".maru/vault.json";
const WRITE_IGNORE_WINDOW: Duration = Duration::from_secs(2);

static TX_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct VaultState {
    root: Mutex<Option<PathBuf>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    /// Paths this process just wrote. Watcher events for them are our own echo.
    writes: Arc<Mutex<HashMap<PathBuf, Instant>>>,
    /// Serializes every write transaction in this vault.
    write_lock: Mutex<()>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeSummary {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub updated_at: String,
    pub last_touched_at: String,
    pub file: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultManifest {
    pub root: String,
    pub nodes: Vec<NodeSummary>,
    pub graph: Value,
    pub journal: Vec<Value>,
    pub last_place: Option<Value>,
}

/// The only way to mutate a vault. Every variant is applied inside one
/// journaled transaction (see `apply_ops_at`).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum VaultOp {
    WriteNode { node: Value },
    AddEdge { edge: Value },
    RemoveEdge { id: String },
    SetNodeStatus { id: String, status: String },
    SetThreads { threads: Value },
    SetLastPlace { place: Value },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub tx_id: String,
    pub nodes: Vec<NodeSummary>,
    pub graph: Value,
}

fn next_tx_id() -> String {
    let millis = chrono::Utc::now().timestamp_millis();
    let seq = TX_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("tx-{millis:013}-{seq:06}")
}

fn mark_write(writes: &Mutex<HashMap<PathBuf, Instant>>, path: &Path) {
    if let Ok(mut map) = writes.lock() {
        let now = Instant::now();
        map.retain(|_, at| now.duration_since(*at) < Duration::from_secs(10));
        map.insert(path.to_path_buf(), now);
    }
}

fn is_recent_write(writes: &Mutex<HashMap<PathBuf, Instant>>, path: &Path) -> bool {
    writes
        .lock()
        .map(|map| {
            map.get(path)
                .map(|at| at.elapsed() < WRITE_IGNORE_WINDOW)
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

fn valid_id(id: &str) -> bool {
    id.len() == 26 && id.chars().all(|character| CROCKFORD.contains(character))
}

fn node_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(format!("Invalid node id: {id}"));
    }

    Ok(root.join(NODES_DIR).join(format!("{id}.json")))
}

fn graph_path(root: &Path) -> PathBuf {
    root.join(GRAPH_FILE)
}

fn journal_path(root: &Path) -> PathBuf {
    root.join(JOURNAL_FILE)
}

fn meta_path(root: &Path) -> PathBuf {
    root.join(META_FILE)
}

fn empty_graph() -> Value {
    json!({
      "version": 1,
      "nodes": {},
      "edges": [],
      "views": [],
      "threads": []
    })
}

fn ensure_vault_dirs(root: &Path) -> Result<(), String> {
    for relative in [NODES_DIR, "attachments", ".maru/journal", ".maru/backups"] {
        fs::create_dir_all(root.join(relative)).map_err(|error| error.to_string())?;
    }

    Ok(())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Path has no parent: {}", path.display()))?;

    fs::create_dir_all(parent).map_err(|error| error.to_string())?;

    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    temp.write_all(bytes).map_err(|error| error.to_string())?;
    temp.flush().map_err(|error| error.to_string())?;
    temp.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temp.persist(path)
        .map_err(|error| error.error.to_string())?;

    Ok(())
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    atomic_write(path, &bytes)
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

fn node_title(value: &Value) -> String {
    value
        .get("blocks")
        .and_then(Value::as_array)
        .and_then(|blocks| {
            blocks
                .iter()
                .find(|block| block.get("parentId").map(Value::is_null).unwrap_or(false))
        })
        .and_then(|root| root.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("Untitled")
        .to_string()
}

fn summarize_node(value: &Value, file: &str) -> Option<NodeSummary> {
    let id = value.get("id")?.as_str()?.to_string();

    if !valid_id(&id) {
        return None;
    }

    Some(NodeSummary {
        id,
        title: node_title(value),
        kind: value
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("thought")
            .to_string(),
        status: value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("active")
            .to_string(),
        updated_at: value
            .get("updatedAt")
            .or_else(|| value.get("lastTouchedAt"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        last_touched_at: value
            .get("lastTouchedAt")
            .or_else(|| value.get("updatedAt"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        file: file.to_string(),
    })
}

fn index_path(root: &Path) -> PathBuf {
    root.join(INDEX_FILE)
}

fn open_index(root: &Path) -> Result<Connection, String> {
    let path = index_path(root);

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let conn = Connection::open(&path).map_err(|error| error.to_string())?;

    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
       PRAGMA synchronous = NORMAL;
       CREATE TABLE IF NOT EXISTS meta (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL
       );",
    )
    .map_err(|error| error.to_string())?;

    let version: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = 'schema'", [], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| error.to_string())?;

    if version.as_deref() != Some(INDEX_SCHEMA) {
        conn.execute_batch(
            "DROP TABLE IF EXISTS node_fts;
         DROP TABLE IF EXISTS block_fts;
         CREATE VIRTUAL TABLE node_fts USING fts5(
           node_id UNINDEXED,
           title,
           tokenize = 'trigram'
         );
         CREATE VIRTUAL TABLE block_fts USING fts5(
           node_id UNINDEXED,
           block_id UNINDEXED,
           title UNINDEXED,
           content,
           tokenize = 'trigram'
         );
         DELETE FROM meta WHERE key = 'schema';
         INSERT INTO meta (key, value) VALUES ('schema', '1');",
        )
        .map_err(|error| error.to_string())?;
    }

    Ok(conn)
}

fn index_node(conn: &Connection, node: &Value) -> rusqlite::Result<()> {
    let Some(id) = node.get("id").and_then(Value::as_str) else {
        return Ok(());
    };
    let title = node_title(node);

    conn.execute("DELETE FROM node_fts WHERE node_id = ?1", [id])?;
    conn.execute("DELETE FROM block_fts WHERE node_id = ?1", [id])?;
    conn.execute(
        "INSERT INTO node_fts (node_id, title) VALUES (?1, ?2)",
        params![id, title],
    )?;

    let Some(blocks) = node.get("blocks").and_then(Value::as_array) else {
        return Ok(());
    };

    for block in blocks {
        // The root block is the node title; it is indexed once above.
        if block.get("parentId").map(Value::is_null).unwrap_or(false) {
            continue;
        }

        if block.get("deletedAt").is_some() {
            continue;
        }

        let content = block
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();

        if content.is_empty() {
            continue;
        }

        let block_id = block.get("id").and_then(Value::as_str).unwrap_or_default();

        conn.execute(
            "INSERT INTO block_fts (node_id, block_id, title, content)
       VALUES (?1, ?2, ?3, ?4)",
            params![id, block_id, title, content],
        )?;
    }

    Ok(())
}

pub fn rebuild_index_at(root: &Path) -> Result<(), String> {
    let mut conn = open_index(root)?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;

    tx.execute("DELETE FROM node_fts", [])
        .map_err(|error| error.to_string())?;
    tx.execute("DELETE FROM block_fts", [])
        .map_err(|error| error.to_string())?;

    let directory = root.join(NODES_DIR);

    if directory.exists() {
        for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();

            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }

            match read_json(&path) {
                Ok(value) => {
                    if let Err(error) = index_node(&tx, &value) {
                        log::warn!("Could not index node {}: {error}", path.display());
                    }
                }
                Err(error) => {
                    log::warn!("Skipping node {} while indexing: {error}", path.display())
                }
            }
        }
    }

    tx.commit().map_err(|error| error.to_string())
}

fn update_index_at(root: &Path, node: &Value) {
    match open_index(root)
        .and_then(|conn| index_node(&conn, node).map_err(|error| error.to_string()))
    {
        Ok(()) => {}
        Err(error) => log::warn!("Search index update failed: {error}"),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub node_id: String,
    pub title: String,
    pub block_id: Option<String>,
    pub snippet: String,
    pub title_match: bool,
}

fn truncate_chars(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();

    if value.chars().count() > limit {
        out.push('…');
    }

    out
}

pub fn search_index_at(root: &Path, query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    let query = query.trim();

    if query.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }

    let conn = open_index(root)?;
    let limit = limit.clamp(1, 50);
    // FTS5 trigram needs at least three characters for MATCH; shorter queries
    // (common for Chinese two-character words) fall back to LIKE.
    let use_fts = query.chars().count() >= 3;
    let bound = if use_fts {
        format!("\"{}\"", query.replace('"', "\"\""))
    } else {
        query.to_string()
    };

    let title_sql = if use_fts {
        "SELECT node_id, title FROM node_fts
     WHERE node_fts MATCH ?1 ORDER BY rank LIMIT ?2"
    } else {
        "SELECT node_id, title FROM node_fts
     WHERE title LIKE '%' || ?1 || '%' LIMIT ?2"
    };

    let block_sql = if use_fts {
        "SELECT node_id, block_id, title, content FROM block_fts
     WHERE block_fts MATCH ?1 ORDER BY rank LIMIT ?2"
    } else {
        "SELECT node_id, block_id, title, content FROM block_fts
     WHERE content LIKE '%' || ?1 || '%' LIMIT ?2"
    };

    let mut hits: Vec<SearchHit> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    {
        let mut stmt = conn.prepare(title_sql).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![bound, limit as i64], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?;

        for row in rows {
            let (node_id, title) = row.map_err(|error| error.to_string())?;

            if seen.insert(node_id.clone()) {
                hits.push(SearchHit {
                    node_id,
                    title,
                    block_id: None,
                    snippet: String::new(),
                    title_match: true,
                });
            }
        }
    }

    if hits.len() < limit {
        let mut stmt = conn.prepare(block_sql).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![bound, limit as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?;

        for row in rows {
            let (node_id, block_id, title, content) = row.map_err(|error| error.to_string())?;

            if !seen.insert(node_id.clone()) {
                continue;
            }

            hits.push(SearchHit {
                node_id,
                title,
                block_id: Some(block_id),
                snippet: truncate_chars(content.trim(), 120),
                title_match: false,
            });

            if hits.len() >= limit {
                break;
            }
        }
    }

    hits.truncate(limit);
    Ok(hits)
}

pub fn create_vault_at(path: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(path).map_err(|error| error.to_string())?;
    let root = fs::canonicalize(path).map_err(|error| error.to_string())?;

    if graph_path(&root).exists() {
        return Ok(root);
    }

    ensure_vault_dirs(&root)?;
    write_json(&graph_path(&root), &empty_graph())?;
    if let Err(error) = rebuild_index_at(&root) {
        log::warn!("Could not initialize search index: {error}");
    }

    let name = root
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("Maru Vault");

    let meta = json!({
      "version": 1,
      "name": name,
      "createdAt": chrono::Utc::now().to_rfc3339(),
    });
    write_json(&meta_path(&root), &meta)?;

    Ok(root)
}

pub fn open_vault_at(path: &Path) -> Result<PathBuf, String> {
    let root = fs::canonicalize(path).map_err(|error| error.to_string())?;

    if !graph_path(&root).exists() {
        return Err(format!(
            "Not a Maru vault (missing {}): {}",
            GRAPH_FILE,
            root.display()
        ));
    }

    ensure_vault_dirs(&root)?;
    if let Err(error) = rebuild_index_at(&root) {
        log::warn!("Could not rebuild search index: {error}");
    }
    Ok(root)
}

pub fn list_nodes_at(root: &Path) -> Result<Vec<NodeSummary>, String> {
    let directory = root.join(NODES_DIR);
    if !directory.exists() {
        return Ok(Vec::new());
    }

    let mut nodes = Vec::new();

    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();

        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }

        let file = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();

        match read_json(&path) {
            Ok(value) => match summarize_node(&value, &file) {
                Some(summary) => nodes.push(summary),
                None => log::warn!("Skipping node without a valid id: {}", path.display()),
            },
            Err(error) => log::warn!("Skipping malformed node {}: {error}", path.display()),
        }
    }

    nodes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(nodes)
}

/// Reads the last `limit` journal lines without loading the whole file.
/// Journals are append-only and grow for the life of a vault, so a full
/// `read_to_string` on every manifest refresh would eventually dominate.
fn read_journal_tail(root: &Path, limit: usize) -> Result<Vec<Value>, String> {
    if limit == 0 {
        return Ok(Vec::new());
    }

    let path = journal_path(root);
    if !path.exists() {
        return Ok(Vec::new());
    }

    const CHUNK: u64 = 32 * 1024;

    let mut file = fs::File::open(&path).map_err(|error| error.to_string())?;
    let mut position = file.metadata().map_err(|error| error.to_string())?.len();
    let mut text = String::new();

    while position > 0 && text.lines().filter(|line| !line.trim().is_empty()).count() <= limit {
        let size = CHUNK.min(position);
        position -= size;
        file.seek(SeekFrom::Start(position))
            .map_err(|error| error.to_string())?;

        let mut chunk = vec![0u8; size as usize];
        file.read_exact(&mut chunk)
            .map_err(|error| error.to_string())?;

        // A chunk boundary can split a UTF-8 character. That only ever affects
        // the first line of the buffer, which is dropped below once we have
        // more lines than `limit`.
        let mut combined = String::from_utf8_lossy(&chunk).into_owned();
        combined.push_str(&text);
        text = combined;
    }

    let lines: Vec<&str> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    let start = lines.len().saturating_sub(limit);
    let mut entries = Vec::new();

    for line in &lines[start..] {
        match serde_json::from_str::<Value>(line) {
            Ok(value) => entries.push(value),
            Err(error) => log::warn!("Skipping malformed journal line: {error}"),
        }
    }

    Ok(entries)
}

pub fn manifest_at(root: &Path) -> Result<VaultManifest, String> {
    let graph = read_json(&graph_path(root))?;
    let nodes = list_nodes_at(root)?;
    let journal = read_journal_tail(root, 100)?;
    let last_place = read_json(&meta_path(root))
        .ok()
        .and_then(|meta| meta.get("lastPlace").cloned());

    Ok(VaultManifest {
        root: root.to_string_lossy().to_string(),
        nodes,
        graph,
        journal,
        last_place,
    })
}

pub fn write_node_at(
    root: &Path,
    node: &Value,
    writes: &Mutex<HashMap<PathBuf, Instant>>,
) -> Result<NodeSummary, String> {
    let id = node
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Node is missing its id".to_string())?;

    if !node.get("blocks").map(Value::is_array).unwrap_or(false) {
        return Err("Node is missing its blocks".to_string());
    }

    let path = node_path(root, id)?;
    mark_write(writes, &path);
    write_json(&path, node)?;
    update_index_at(root, node);

    summarize_node(node, &format!("{id}.json"))
        .ok_or_else(|| "Node could not be summarized".to_string())
}

pub fn write_graph_at(
    root: &Path,
    graph: &Value,
    writes: &Mutex<HashMap<PathBuf, Instant>>,
) -> Result<(), String> {
    if graph.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("Unsupported graph version".to_string());
    }

    if !graph.get("edges").map(Value::is_array).unwrap_or(false) {
        return Err("Graph edges must be an array".to_string());
    }

    let path = graph_path(root);
    mark_write(writes, &path);
    write_json(&path, graph)
}

pub fn append_journal_at(root: &Path, entry: &Value) -> Result<(), String> {
    for field in ["id", "type", "at"] {
        if !entry.get(field).map(Value::is_string).unwrap_or(false) {
            return Err(format!("Journal entry is missing {field}"));
        }
    }

    let path = journal_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| error.to_string())?;

    let line = serde_json::to_string(entry).map_err(|error| error.to_string())?;
    file.write_all(format!("{line}\n").as_bytes())
        .map_err(|error| error.to_string())?;
    file.flush().map_err(|error| error.to_string())?;
    file.sync_data().map_err(|error| error.to_string())?;

    Ok(())
}

fn read_journal_at(root: &Path, limit: usize) -> Result<Vec<Value>, String> {
    read_journal_tail(root, limit)
}

fn validate_node_value(node: &Value) -> Result<(), String> {
    let id = node
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Node is missing its id".to_string())?;

    if !valid_id(id) {
        return Err(format!("Invalid node id: {id}"));
    }

    if !node.get("blocks").map(Value::is_array).unwrap_or(false) {
        return Err("Node is missing its blocks".to_string());
    }

    Ok(())
}

fn validate_edge_value(edge: &Value) -> Result<(), String> {
    for field in ["id", "from", "to", "type"] {
        if !edge.get(field).map(Value::is_string).unwrap_or(false) {
            return Err(format!("Edge is missing {field}"));
        }
    }

    for field in ["from", "to"] {
        let id = edge.get(field).and_then(Value::as_str).unwrap_or_default();
        if !valid_id(id) {
            return Err(format!("Invalid edge endpoint: {id}"));
        }
    }

    Ok(())
}

/// Journal entries record intent and order, not document bodies: node files
/// stay the truth for content, so a journal never grows with block text.
fn journal_descriptor(op: &VaultOp) -> Value {
    match op {
        VaultOp::WriteNode { node } => json!({
            "op": "writeNode",
            "id": node.get("id").and_then(Value::as_str).unwrap_or_default(),
            "blocks": node
                .get("blocks")
                .and_then(Value::as_array)
                .map(|blocks| blocks.len())
                .unwrap_or(0),
        }),
        VaultOp::AddEdge { edge } => json!({ "op": "addEdge", "edge": edge }),
        VaultOp::RemoveEdge { id } => json!({ "op": "removeEdge", "id": id }),
        VaultOp::SetNodeStatus { id, status } => {
            json!({ "op": "setNodeStatus", "id": id, "status": status })
        }
        VaultOp::SetThreads { threads } => json!({
            "op": "setThreads",
            "threads": threads.as_array().map(|items| items.len()).unwrap_or(0),
        }),
        VaultOp::SetLastPlace { place } => json!({
            "op": "setLastPlace",
            "focusId": place.get("focusId").and_then(Value::as_str).unwrap_or_default(),
        }),
    }
}

/// The single write path. Order is fixed:
/// lock → journal `tx` (fsynced) → atomic file writes → journal `tx.commit`.
/// A `tx` without a matching commit is what a crash looks like; replay lands
/// in M3, detection lands here.
pub fn apply_ops_at(
    root: &Path,
    label: &str,
    ops: &[VaultOp],
    writes: &Mutex<HashMap<PathBuf, Instant>>,
) -> Result<ApplyResult, String> {
    if ops.is_empty() {
        return Err("apply_ops needs at least one operation".to_string());
    }

    let mut graph = read_json(&graph_path(root))?;
    let mut graph_dirty = false;
    let mut summaries: Vec<NodeSummary> = Vec::new();
    let at = chrono::Utc::now().to_rfc3339();

    // Validate every op before writing the first byte.
    for op in ops {
        match op {
            VaultOp::WriteNode { node } => validate_node_value(node)?,
            VaultOp::AddEdge { edge } => validate_edge_value(edge)?,
            VaultOp::RemoveEdge { id } => {
                if id.is_empty() {
                    return Err("Edge id is required".to_string());
                }
            }
            VaultOp::SetNodeStatus { id, status } => {
                if !valid_id(id) {
                    return Err(format!("Invalid node id: {id}"));
                }
                if !matches!(status.as_str(), "active" | "parked" | "archived") {
                    return Err(format!("Unknown node status: {status}"));
                }
            }
            VaultOp::SetThreads { threads } => {
                if !threads.is_array() {
                    return Err("threads must be an array".to_string());
                }
            }
            VaultOp::SetLastPlace { place } => {
                if !place.is_object() {
                    return Err("lastPlace must be an object".to_string());
                }
            }
        }
    }

    let tx_id = next_tx_id();
    append_journal_at(
        root,
        &json!({
            "id": tx_id,
            "type": "tx",
            "at": at,
            "payload": {
                "label": label,
                "ops": ops.iter().map(journal_descriptor).collect::<Vec<_>>(),
            },
        }),
    )?;

    for op in ops {
        match op {
            VaultOp::WriteNode { node } => {
                summaries.push(write_node_at(root, node, writes)?);
            }
            VaultOp::AddEdge { edge } => {
                let edge_id = edge.get("id").and_then(Value::as_str).unwrap_or_default();
                let exists = graph
                    .get("edges")
                    .and_then(Value::as_array)
                    .map(|edges| {
                        edges.iter().any(|candidate| {
                            candidate.get("id").and_then(Value::as_str) == Some(edge_id)
                        })
                    })
                    .unwrap_or(false);

                if !exists && let Some(edges) = graph.get_mut("edges").and_then(Value::as_array_mut)
                {
                    edges.push(edge.clone());
                    graph_dirty = true;
                }
            }
            VaultOp::RemoveEdge { id } => {
                if let Some(edges) = graph.get_mut("edges").and_then(Value::as_array_mut) {
                    let before = edges.len();
                    edges
                        .retain(|edge| edge.get("id").and_then(Value::as_str) != Some(id.as_str()));

                    if edges.len() != before {
                        graph_dirty = true;
                    }
                }
            }
            VaultOp::SetNodeStatus { id, status } => {
                let path = node_path(root, id)?;
                let mut node = read_json(&path)?;
                node["status"] = Value::String(status.clone());
                node["updatedAt"] = Value::String(at.clone());
                node["lastTouchedAt"] = Value::String(at.clone());

                summaries.push(write_node_at(root, &node, writes)?);
            }
            VaultOp::SetThreads { threads } => {
                graph["threads"] = threads.clone();
                graph_dirty = true;
            }
            VaultOp::SetLastPlace { place } => {
                let path = meta_path(root);
                let mut meta = read_json(&path).unwrap_or_else(|_| json!({ "version": 1 }));
                meta["lastPlace"] = place.clone();

                mark_write(writes, &path);
                write_json(&path, &meta)?;
            }
        }
    }

    if graph_dirty {
        write_graph_at(root, &graph, writes)?;
    }

    append_journal_at(
        root,
        &json!({
            "id": next_tx_id(),
            "type": "tx.commit",
            "at": chrono::Utc::now().to_rfc3339(),
            "payload": { "txId": tx_id },
        }),
    )?;

    Ok(ApplyResult {
        tx_id,
        nodes: summaries,
        graph,
    })
}

fn active_root(state: &State<'_, VaultState>) -> Result<PathBuf, String> {
    let guard = state
        .root
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())?;

    guard.clone().ok_or_else(|| "No vault is open".to_string())
}

fn is_internal(path: &Path) -> bool {
    if path
        .components()
        .any(|component| matches!(component, Component::Normal(value) if value == META_DIR))
    {
        return true;
    }

    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();

    // `tempfile` writes `.tmpXXXXXX` next to the target. Anything matching is
    // our own atomic-write scaffolding, never user content.
    name.starts_with(".tmp") || name.ends_with(".tmp")
}

fn start_watcher(
    app: AppHandle,
    root: &Path,
    writes: Arc<Mutex<HashMap<PathBuf, Instant>>>,
) -> Result<RecommendedWatcher, String> {
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else {
            return;
        };

        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }

        let paths: Vec<String> = event
            .paths
            .iter()
            .filter(|path| !is_internal(path) && !is_recent_write(&writes, path))
            .map(|path| path.to_string_lossy().to_string())
            .collect();

        if paths.is_empty() {
            return;
        }

        let payload = json!({
          "kind": format!("{:?}", event.kind),
          "paths": paths,
        });

        let _ = app.emit("vault://changed", payload);
    })
    .map_err(|error| error.to_string())?;

    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|error| error.to_string())?;

    Ok(watcher)
}

fn activate_vault(
    state: &State<'_, VaultState>,
    app: &AppHandle,
    root: PathBuf,
) -> Result<(), String> {
    {
        let mut watcher = state
            .watcher
            .lock()
            .map_err(|_| "Vault watcher state is poisoned".to_string())?;
        *watcher = None;
    }

    match start_watcher(app.clone(), &root, state.writes.clone()) {
        Ok(watcher) => {
            let mut slot = state
                .watcher
                .lock()
                .map_err(|_| "Vault watcher state is poisoned".to_string())?;
            *slot = Some(watcher);
        }
        Err(error) => {
            log::warn!("Vault watcher could not start: {error}");
        }
    }

    let mut slot = state
        .root
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())?;
    *slot = Some(root);
    Ok(())
}

#[tauri::command]
pub fn create_vault(
    path: String,
    state: State<'_, VaultState>,
    app: AppHandle,
) -> Result<VaultManifest, String> {
    let root = create_vault_at(Path::new(&path))?;
    activate_vault(&state, &app, root.clone())?;
    manifest_at(&root)
}

#[tauri::command]
pub fn open_vault(
    path: String,
    state: State<'_, VaultState>,
    app: AppHandle,
) -> Result<VaultManifest, String> {
    let root = open_vault_at(Path::new(&path))?;
    activate_vault(&state, &app, root.clone())?;
    manifest_at(&root)
}

#[tauri::command]
pub fn close_vault(state: State<'_, VaultState>) -> Result<(), String> {
    {
        let mut watcher = state
            .watcher
            .lock()
            .map_err(|_| "Vault watcher state is poisoned".to_string())?;
        *watcher = None;
    }

    let mut root = state
        .root
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())?;
    *root = None;
    Ok(())
}

#[tauri::command]
pub fn get_vault(state: State<'_, VaultState>) -> Result<Option<VaultManifest>, String> {
    let root = {
        let guard = state
            .root
            .lock()
            .map_err(|_| "Vault state is poisoned".to_string())?;
        guard.clone()
    };

    match root {
        Some(root) => manifest_at(&root).map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
pub fn list_nodes(state: State<'_, VaultState>) -> Result<Vec<NodeSummary>, String> {
    let root = active_root(&state)?;
    list_nodes_at(&root)
}

#[tauri::command]
pub fn read_node(id: String, state: State<'_, VaultState>) -> Result<Value, String> {
    let root = active_root(&state)?;
    read_json(&node_path(&root, &id)?)
}

#[tauri::command]
pub fn apply_ops(
    ops: Vec<VaultOp>,
    label: Option<String>,
    state: State<'_, VaultState>,
) -> Result<ApplyResult, String> {
    let root = active_root(&state)?;
    let _guard = state
        .write_lock
        .lock()
        .map_err(|_| "Vault write lock is poisoned".to_string())?;

    apply_ops_at(
        &root,
        label.as_deref().unwrap_or("apply"),
        &ops,
        state.writes.as_ref(),
    )
}

#[tauri::command]
pub fn read_graph(state: State<'_, VaultState>) -> Result<Value, String> {
    let root = active_root(&state)?;
    read_json(&graph_path(&root))
}

#[tauri::command]
pub fn read_journal(
    limit: Option<usize>,
    state: State<'_, VaultState>,
) -> Result<Vec<Value>, String> {
    let root = active_root(&state)?;
    read_journal_at(&root, limit.unwrap_or(200))
}

#[tauri::command]
pub fn search_vault(
    query: String,
    limit: Option<usize>,
    state: State<'_, VaultState>,
) -> Result<Vec<SearchHit>, String> {
    let root = active_root(&state)?;
    search_index_at(&root, &query, limit.unwrap_or(20))
}

#[tauri::command]
pub fn reindex_vault(state: State<'_, VaultState>) -> Result<(), String> {
    let root = active_root(&state)?;
    rebuild_index_at(&root)
}

#[tauri::command]
pub fn vault_root(state: State<'_, VaultState>) -> Result<Option<String>, String> {
    let guard = state
        .root
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())?;

    Ok(guard
        .as_ref()
        .map(|root| root.to_string_lossy().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_id() -> String {
        format!("01J{}", "0".repeat(23))
    }

    fn test_node(id: &str) -> Value {
        json!({
          "version": 1,
          "id": id,
          "kind": "thought",
          "status": "active",
          "tags": [],
          "blocks": [{
            "id": id,
            "parentId": null,
            "order": "a0",
            "content": "Hello",
            "type": "text",
            "collapsed": false,
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
          }],
          "lastTouchedAt": "2026-01-01T00:00:00.000Z",
          "createdAt": "2026-01-01T00:00:00.000Z",
          "updatedAt": "2026-01-01T00:00:00.000Z"
        })
    }

    #[test]
    fn validates_ids() {
        assert!(valid_id(&test_id()));
        assert!(!valid_id("../evil"));
        assert!(!valid_id("short"));
    }

    #[test]
    fn creates_and_opens_a_vault() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("vault");
        let root = create_vault_at(&path).unwrap();

        assert!(root.join("graph.json").exists());
        assert!(root.join("nodes").is_dir());
        assert!(root.join(".maru/journal").is_dir());
        assert_eq!(open_vault_at(&root).unwrap(), root);
    }

    #[test]
    fn writes_and_lists_nodes() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let id = test_id();
        let node = test_node(&id);
        let writes = Mutex::new(HashMap::new());

        let summary = write_node_at(&root, &node, &writes).unwrap();
        assert_eq!(summary.id, id);
        assert_eq!(summary.title, "Hello");

        let nodes = list_nodes_at(&root).unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].id, id);
        assert_eq!(nodes[0].file, format!("{id}.json"));
        assert_eq!(nodes[0].last_touched_at, "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn rejects_unknown_node_ids() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();

        assert!(node_path(&root, "../evil").is_err());
        assert!(read_json(&node_path(&root, &test_id()).unwrap()).is_err());
    }

    #[test]
    fn indexes_and_searches_titles_and_blocks() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let id = test_id();
        let child = "01J0000000000000000000001";
        let node = json!({
          "version": 1,
          "id": id,
          "kind": "thought",
          "status": "active",
          "tags": [],
          "blocks": [
            {
              "id": id,
              "parentId": null,
              "order": "a0",
              "content": "完美主义",
              "type": "text",
              "collapsed": false,
              "createdAt": "2026-01-01T00:00:00.000Z",
              "updatedAt": "2026-01-01T00:00:00.000Z"
            },
            {
              "id": child,
              "parentId": id,
              "order": "a1",
              "content": "只要不开始，就不会被评价。",
              "type": "text",
              "collapsed": false,
              "createdAt": "2026-01-01T00:00:00.000Z",
              "updatedAt": "2026-01-01T00:00:00.000Z"
            }
          ],
          "lastTouchedAt": "2026-01-01T00:00:00.000Z",
          "createdAt": "2026-01-01T00:00:00.000Z",
          "updatedAt": "2026-01-01T00:00:00.000Z"
        });

        write_node_at(&root, &node, &Mutex::new(HashMap::new())).unwrap();

        let by_title = search_index_at(&root, "完美主义", 10).unwrap();
        assert_eq!(by_title.len(), 1);
        assert!(by_title[0].title_match);
        assert_eq!(by_title[0].node_id, id);

        let by_block = search_index_at(&root, "不会被评价", 10).unwrap();
        assert_eq!(by_block.len(), 1);
        assert!(!by_block[0].title_match);
        assert!(by_block[0].snippet.contains("不会"));

        // Two-character Chinese queries cannot use the trigram tokenizer.
        let short = search_index_at(&root, "完美", 10).unwrap();
        assert!(!short.is_empty());

        assert!(search_index_at(&root, "不存在", 10).unwrap().is_empty());
    }

    #[test]
    fn writes_graph_and_journal() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();

        let graph = empty_graph();
        write_graph_at(&root, &graph, &Mutex::new(HashMap::new())).unwrap();
        assert_eq!(read_json(&graph_path(&root)).unwrap()["version"], 1);

        let entry = json!({
          "id": "01J0000000000000000000000",
          "type": "node.create",
          "at": "2026-01-01T00:00:00.000Z",
          "payload": { "id": test_id() }
        });

        append_journal_at(&root, &entry).unwrap();
        let tail = read_journal_at(&root, 10).unwrap();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0]["type"], "node.create");
    }

    #[test]
    fn ignores_temp_files_and_meta_dir() {
        let root = Path::new("vault");

        assert!(is_internal(&root.join("nodes").join(".tmpAbC123")));
        assert!(is_internal(&root.join("nodes").join("legacy.tmp")));
        assert!(is_internal(&root.join(".maru").join("index.sqlite")));
        assert!(!is_internal(&root.join("nodes").join("01J.json")));
        assert!(!is_internal(&root.join("graph.json")));
    }

    #[test]
    fn remembers_our_own_writes_briefly() {
        let writes = Mutex::new(HashMap::new());
        let path = PathBuf::from("vault").join("nodes").join("01J.json");

        mark_write(&writes, &path);
        assert!(is_recent_write(&writes, &path));
        assert!(!is_recent_write(
            &writes,
            Path::new("vault/nodes/other.json")
        ));
    }

    #[test]
    fn apply_ops_journals_then_writes() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();
        let other = format!("01J{}", "1".repeat(23));
        let node = test_node(&id);

        let result = apply_ops_at(
            &root,
            "test",
            &[
                VaultOp::WriteNode { node: node.clone() },
                VaultOp::AddEdge {
                    edge: json!({
                      "id": "edge-1",
                      "from": id.clone(),
                      "to": other.clone(),
                      "type": "expands"
                    }),
                },
            ],
            &writes,
        )
        .unwrap();

        assert_eq!(result.nodes.len(), 1);
        assert_eq!(result.nodes[0].id, id);
        assert_eq!(result.graph["edges"].as_array().unwrap().len(), 1);
        assert!(root.join("nodes").join(format!("{id}.json")).exists());

        let journal = read_journal_tail(&root, 10).unwrap();
        assert_eq!(journal.len(), 2);
        assert_eq!(journal[0]["type"], "tx");
        assert_eq!(journal[1]["type"], "tx.commit");
        assert_eq!(journal[1]["payload"]["txId"], result.tx_id);
        assert_eq!(journal[0]["payload"]["label"], "test");
    }

    #[test]
    fn deserializes_the_frontend_op_wire_format() {
        let id = test_id();
        let other = format!("01J{}", "1".repeat(23));

        let ops: Vec<VaultOp> = serde_json::from_value(json!([
            { "op": "writeNode", "node": test_node(&id) },
            {
                "op": "addEdge",
                "edge": {
                    "id": "edge-1",
                    "from": id.clone(),
                    "to": other.clone(),
                    "type": "expands"
                }
            },
            { "op": "setNodeStatus", "id": id.clone(), "status": "parked" },
            { "op": "removeEdge", "id": "edge-1" },
            { "op": "setThreads", "threads": [] },
            { "op": "setLastPlace", "place": { "focusId": id.clone() } }
        ]))
        .unwrap();

        assert_eq!(ops.len(), 6);
        assert!(matches!(ops[0], VaultOp::WriteNode { .. }));
        assert!(matches!(ops[1], VaultOp::AddEdge { .. }));
        assert!(matches!(ops[2], VaultOp::SetNodeStatus { .. }));
        assert!(matches!(ops[3], VaultOp::RemoveEdge { .. }));
        assert!(matches!(ops[4], VaultOp::SetThreads { .. }));
        assert!(matches!(ops[5], VaultOp::SetLastPlace { .. }));
    }

    #[test]
    fn apply_ops_persists_last_place() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();

        apply_ops_at(
            &root,
            "thread.save",
            &[VaultOp::SetLastPlace {
                place: json!({ "focusId": id.clone(), "path": [id.clone()] }),
            }],
            &writes,
        )
        .unwrap();

        let meta = read_json(&meta_path(&root)).unwrap();
        assert_eq!(meta["lastPlace"]["focusId"], id);

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.last_place.unwrap()["focusId"], id);
    }

    #[test]
    fn reopening_a_vault_restores_thread_and_last_place() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();

        let thread = json!([{
            "id": "thread-1",
            "seedNodeId": id.clone(),
            "currentPath": [id.clone()],
            "history": [{
                "nodeId": id.clone(),
                "at": "2026-01-01T00:00:00.000Z",
                "kind": "focus",
                "path": [id.clone()]
            }],
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }]);

        apply_ops_at(
            &root,
            "thread.save",
            &[
                VaultOp::WriteNode {
                    node: test_node(&id),
                },
                VaultOp::SetThreads { threads: thread },
                VaultOp::SetLastPlace {
                    place: json!({
                        "focusId": id.clone(),
                        "path": [id.clone()],
                        "at": "2026-01-01T00:00:00.000Z"
                    }),
                },
            ],
            &writes,
        )
        .unwrap();

        let reopened = open_vault_at(&root).unwrap();
        let manifest = manifest_at(&reopened).unwrap();

        assert_eq!(manifest.graph["threads"][0]["id"], "thread-1");
        assert_eq!(manifest.graph["threads"][0]["history"][0]["nodeId"], id);
        assert_eq!(manifest.last_place.unwrap()["focusId"], id);
    }

    #[test]
    fn apply_ops_validates_before_writing() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());

        let result = apply_ops_at(
            &root,
            "test",
            &[VaultOp::SetNodeStatus {
                id: test_id(),
                status: "unknown".to_string(),
            }],
            &writes,
        );

        assert!(result.is_err());
        assert!(read_journal_tail(&root, 10).unwrap().is_empty());
    }
}
