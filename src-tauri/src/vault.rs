use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, State};

const CROCKFORD: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GRAPH_FILE: &str = "graph.json";
const JOURNAL_FILE: &str = ".maru/journal/ops.jsonl";
const INDEX_FILE: &str = ".maru/index.sqlite";
const INDEX_SCHEMA: &str = "2";
const NODES_DIR: &str = "nodes";
const META_DIR: &str = ".maru";
const META_FILE: &str = ".maru/vault.json";
const WRITE_IGNORE_WINDOW: Duration = Duration::from_secs(2);
const MAX_SNAPSHOTS: usize = 7;

static TX_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct VaultState {
    root: Mutex<Option<PathBuf>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    /// Paths this process just wrote. Watcher events for them are our own echo.
    writes: Arc<Mutex<HashMap<PathBuf, Instant>>>,
    /// Serializes every write transaction in this vault.
    write_lock: Mutex<()>,
    /// Result of the last WAL replay, surfaced once in the UI.
    recovery: Mutex<Option<Value>>,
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
    pub recovery: Option<Value>,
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
    SetViews { views: Value },
    SetNodePosition { id: String, position: Value },
    ClearNodePositions,
    DeleteNode { id: String },
    RestoreNode { id: String },
    WriteYjs { name: String, data: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub tx_id: String,
    pub nodes: Vec<NodeSummary>,
    pub removed: Vec<String>,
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

pub(crate) fn valid_id(id: &str) -> bool {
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

pub(crate) fn meta_path(root: &Path) -> PathBuf {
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
    for relative in [
        NODES_DIR,
        "attachments",
        ".maru/journal",
        ".maru/backups",
        ".maru/yjs",
    ] {
        fs::create_dir_all(root.join(relative)).map_err(|error| error.to_string())?;
    }

    Ok(())
}

fn yjs_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    if name != "meta" && !valid_id(name) {
        return Err(format!("Invalid yjs doc name: {name}"));
    }

    Ok(root.join(META_DIR).join("yjs").join(format!("{name}.bin")))
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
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

pub(crate) fn read_json(path: &Path) -> Result<Value, String> {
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
         DROP TABLE IF EXISTS block_index;
         DROP TABLE IF EXISTS refs;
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
         CREATE TABLE block_index (
           block_id TEXT PRIMARY KEY,
           node_id TEXT NOT NULL
         );
         CREATE TABLE refs (
           from_node TEXT NOT NULL,
           to_node TEXT,
           block_id TEXT NOT NULL,
           PRIMARY KEY (from_node, block_id)
         );
         DELETE FROM meta WHERE key = 'schema';
         INSERT INTO meta (key, value) VALUES ('schema', '2');",
        )
        .map_err(|error| error.to_string())?;
    }

    Ok(conn)
}

fn collect_refs(value: &Value, block_refs: &mut Vec<String>, node_refs: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str);
            let id = map
                .get("attrs")
                .and_then(|attrs| attrs.get("id"))
                .and_then(Value::as_str);

            match (kind, id) {
                (Some("blockRef"), Some(id)) if !id.is_empty() => block_refs.push(id.to_string()),
                (Some("nodeLink"), Some(id)) if !id.is_empty() => node_refs.push(id.to_string()),
                _ => {}
            }

            for child in map.values() {
                collect_refs(child, block_refs, node_refs);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_refs(item, block_refs, node_refs);
            }
        }
        _ => {}
    }
}

/// Flat text keeps `((block-id))` for search and export; read refs from it when
/// a node has no inline JSON (hand-written or imported content).
fn refs_in_text(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut refs = Vec::new();
    let mut index = 0;

    while index + 3 < bytes.len() {
        if &bytes[index..index + 2] == b"(("
            && let Some(end) = text[index + 2..].find("))")
        {
            let id = &text[index + 2..index + 2 + end];
            if valid_id(id) {
                refs.push(id.to_string());
            }
            index += 2 + end + 2;
            continue;
        }
        index += 1;
    }

    refs
}

fn index_node(conn: &Connection, node: &Value) -> rusqlite::Result<()> {
    let Some(id) = node.get("id").and_then(Value::as_str) else {
        return Ok(());
    };
    let title = node_title(node);

    if node.get("deletedAt").is_some() {
        conn.execute("DELETE FROM node_fts WHERE node_id = ?1", [id])?;
        conn.execute("DELETE FROM block_fts WHERE node_id = ?1", [id])?;
        conn.execute("DELETE FROM block_index WHERE node_id = ?1", [id])?;
        conn.execute("DELETE FROM refs WHERE from_node = ?1", [id])?;
        return Ok(());
    }

    conn.execute("DELETE FROM node_fts WHERE node_id = ?1", [id])?;
    conn.execute("DELETE FROM block_fts WHERE node_id = ?1", [id])?;
    conn.execute("DELETE FROM block_index WHERE node_id = ?1", [id])?;
    conn.execute("DELETE FROM refs WHERE from_node = ?1", [id])?;
    conn.execute(
        "INSERT INTO node_fts (node_id, title) VALUES (?1, ?2)",
        params![id, title],
    )?;

    let Some(blocks) = node.get("blocks").and_then(Value::as_array) else {
        return Ok(());
    };

    let mut block_refs: Vec<String> = Vec::new();
    let mut node_refs: Vec<String> = Vec::new();

    for block in blocks {
        if block.get("deletedAt").is_some() {
            continue;
        }

        let block_id = block.get("id").and_then(Value::as_str).unwrap_or_default();

        if !block_id.is_empty() {
            conn.execute(
                "INSERT OR REPLACE INTO block_index (block_id, node_id) VALUES (?1, ?2)",
                params![block_id, id],
            )?;
        }

        if let Some(inline) = block.get("inline") {
            collect_refs(inline, &mut block_refs, &mut node_refs);
        }

        if let Some(content) = block.get("content").and_then(Value::as_str) {
            block_refs.extend(refs_in_text(content));
        }

        // The root block is the node title; it is indexed once above.
        if block.get("parentId").map(Value::is_null).unwrap_or(false) {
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

        conn.execute(
            "INSERT INTO block_fts (node_id, block_id, title, content)
       VALUES (?1, ?2, ?3, ?4)",
            params![id, block_id, title, content],
        )?;
    }

    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    for block_id in block_refs {
        if !valid_id(&block_id) || !seen.insert(block_id.clone()) {
            continue;
        }

        let target: Option<String> = conn
            .query_row(
                "SELECT node_id FROM block_index WHERE block_id = ?1",
                [&block_id],
                |row| row.get(0),
            )
            .optional()?;

        conn.execute(
            "INSERT OR REPLACE INTO refs (from_node, to_node, block_id) VALUES (?1, ?2, ?3)",
            params![id, target, block_id],
        )?;
    }

    for node_id in node_refs {
        if !valid_id(&node_id) || !seen.insert(format!("node:{node_id}")) {
            continue;
        }

        conn.execute(
            "INSERT OR REPLACE INTO refs (from_node, to_node, block_id) VALUES (?1, ?2, ?3)",
            params![id, node_id, format!("node:{node_id}")],
        )?;
    }

    // A block may be indexed after the node that points at it; resolve any
    // reference that was still dangling once the new blocks are in.
    conn.execute(
        "UPDATE refs SET to_node = (SELECT node_id FROM block_index WHERE block_id = refs.block_id)
         WHERE to_node IS NULL AND block_id NOT LIKE 'node:%'",
        [],
    )?;

    Ok(())
}

pub fn rebuild_index_at(root: &Path) -> Result<(), String> {
    let mut conn = open_index(root)?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;

    tx.execute("DELETE FROM node_fts", [])
        .map_err(|error| error.to_string())?;
    tx.execute("DELETE FROM block_fts", [])
        .map_err(|error| error.to_string())?;
    tx.execute("DELETE FROM block_index", [])
        .map_err(|error| error.to_string())?;
    tx.execute("DELETE FROM refs", [])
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

/// `references` edges are derived from the index, never stored in graph.json
/// (see ADR 0003). This is the only place they enter the graph the UI sees.
fn derived_edges_at(root: &Path) -> Result<Vec<Value>, String> {
    let conn = open_index(root)?;
    let mut stmt = conn
        .prepare(
            "SELECT from_node, to_node, block_id FROM refs
             WHERE to_node IS NOT NULL AND to_node <> from_node
             ORDER BY from_node, block_id",
        )
        .map_err(|error| error.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?;

    let mut edges = Vec::new();

    for row in rows {
        let (from, to, block) = row.map_err(|error| error.to_string())?;
        edges.push(json!({
            "id": format!("ref:{from}:{block}"),
            "from": from,
            "to": to,
            "type": "references",
            "derived": true,
            "createdAt": "",
        }));
    }

    Ok(edges)
}

fn inject_reference_edges(root: &Path, graph: &mut Value) -> Result<(), String> {
    let edges = match derived_edges_at(root) {
        Ok(edges) => edges,
        Err(error) => {
            log::warn!("Could not read reference edges: {error}");
            return Ok(());
        }
    };

    let Some(list) = graph.get_mut("edges").and_then(Value::as_array_mut) else {
        return Ok(());
    };

    for edge in edges {
        let id = edge.get("id").cloned().unwrap_or_default();
        if list.iter().any(|existing| existing.get("id") == Some(&id)) {
            continue;
        }
        list.push(edge);
    }

    Ok(())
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

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub node_id: String,
    pub title: String,
    pub block_id: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlockHit {
    pub node_id: String,
    pub block_id: String,
    pub title: String,
    pub snippet: String,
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

pub fn backlinks_at(root: &Path, node_id: &str) -> Result<Vec<Backlink>, String> {
    if !valid_id(node_id) {
        return Err(format!("Invalid node id: {node_id}"));
    }

    let conn = open_index(root)?;
    let mut stmt = conn
        .prepare(
            "SELECT r.from_node, MIN(r.block_id), COALESCE(n.title, '')
             FROM refs r
             LEFT JOIN node_fts n ON n.node_id = r.from_node
             WHERE r.to_node = ?1 AND r.from_node <> ?1
             GROUP BY r.from_node
             ORDER BY r.from_node",
        )
        .map_err(|error| error.to_string())?;

    let rows = stmt
        .query_map([node_id], |row| {
            Ok(Backlink {
                node_id: row.get(0)?,
                block_id: row.get(1)?,
                title: row.get(2)?,
            })
        })
        .map_err(|error| error.to_string())?;

    let mut links = Vec::new();

    for row in rows {
        links.push(row.map_err(|error| error.to_string())?);
    }

    Ok(links)
}

pub fn search_blocks_at(root: &Path, query: &str, limit: usize) -> Result<Vec<BlockHit>, String> {
    let query = query.trim();

    if query.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }

    let conn = open_index(root)?;
    let limit = limit.clamp(1, 50);
    let use_fts = query.chars().count() >= 3;
    let bound = if use_fts {
        format!("\"{}\"", query.replace('"', "\"\""))
    } else {
        query.to_string()
    };

    let sql = if use_fts {
        "SELECT node_id, block_id, title, content FROM block_fts
         WHERE block_fts MATCH ?1 ORDER BY rank LIMIT ?2"
    } else {
        "SELECT node_id, block_id, title, content FROM block_fts
         WHERE content LIKE '%' || ?1 || '%' LIMIT ?2"
    };

    let mut stmt = conn.prepare(sql).map_err(|error| error.to_string())?;
    let rows = stmt
        .query_map(params![bound, limit as i64], |row| {
            Ok(BlockHit {
                node_id: row.get(0)?,
                block_id: row.get(1)?,
                title: row.get(2)?,
                snippet: truncate_chars(row.get::<_, String>(3)?.trim(), 160),
            })
        })
        .map_err(|error| error.to_string())?;

    let mut hits = Vec::new();

    for row in rows {
        hits.push(row.map_err(|error| error.to_string())?);
    }

    Ok(hits)
}

fn backups_dir(root: &Path) -> PathBuf {
    root.join(META_DIR).join("backups")
}

fn is_snapshot_day(name: &str) -> bool {
    let bytes = name.as_bytes();

    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit())
}

pub fn list_snapshots_at(root: &Path) -> Result<Vec<Value>, String> {
    let Ok(entries) = fs::read_dir(backups_dir(root)) else {
        return Ok(Vec::new());
    };

    let mut snapshots = Vec::new();

    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;

        if !entry.path().is_dir() {
            continue;
        }

        let name = entry.file_name().to_string_lossy().to_string();

        if !is_snapshot_day(&name) || !entry.path().join(GRAPH_FILE).exists() {
            continue;
        }

        let nodes = fs::read_dir(entry.path().join(NODES_DIR))
            .map(|items| {
                items
                    .filter_map(|item| item.ok())
                    .filter(|item| {
                        item.path().extension().and_then(|ext| ext.to_str()) == Some("json")
                    })
                    .count()
            })
            .unwrap_or(0);

        snapshots.push(json!({ "date": name, "nodes": nodes }));
    }

    snapshots.sort_by(|a, b| {
        b["date"]
            .as_str()
            .unwrap_or("")
            .cmp(a["date"].as_str().unwrap_or(""))
    });
    Ok(snapshots)
}

pub fn restore_snapshot_at(root: &Path, date: &str) -> Result<(), String> {
    if !is_snapshot_day(date) {
        return Err("Invalid snapshot date".to_string());
    }

    let source = backups_dir(root).join(date);

    if !source.join(GRAPH_FILE).exists() {
        return Err(format!("Snapshot not found: {date}"));
    }

    // Keep the state we are about to overwrite, with a non-day name so it is
    // not offered as a normal snapshot.
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let safety = backups_dir(root).join(format!("restore-{stamp}"));
    fs::create_dir_all(safety.join(NODES_DIR)).map_err(|error| error.to_string())?;

    if graph_path(root).exists() {
        let _ = fs::copy(graph_path(root), safety.join(GRAPH_FILE));
    }

    let current_yjs = root.join(META_DIR).join("yjs");

    if current_yjs.exists() {
        fs::create_dir_all(safety.join("yjs")).map_err(|error| error.to_string())?;

        for entry in fs::read_dir(&current_yjs).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();

            if path.extension().and_then(|ext| ext.to_str()) == Some("bin")
                && let Some(name) = path.file_name()
            {
                let _ = fs::copy(&path, safety.join("yjs").join(name));
            }
        }
    }

    let current_nodes = root.join(NODES_DIR);

    if current_nodes.exists() {
        for entry in fs::read_dir(&current_nodes).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;

            if entry.path().extension().and_then(|ext| ext.to_str()) == Some("json")
                && let Some(name) = entry.path().file_name()
            {
                let _ = fs::copy(entry.path(), safety.join(NODES_DIR).join(name));
                fs::remove_file(entry.path()).map_err(|error| error.to_string())?;
            }
        }
    }

    fs::copy(source.join(GRAPH_FILE), graph_path(root)).map_err(|error| error.to_string())?;

    let source_nodes = source.join(NODES_DIR);

    if source_nodes.exists() {
        for entry in fs::read_dir(source_nodes).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;

            if entry.path().extension().and_then(|ext| ext.to_str()) == Some("json")
                && let Some(name) = entry.path().file_name()
            {
                fs::copy(entry.path(), current_nodes.join(name))
                    .map_err(|error| error.to_string())?;
            }
        }
    }

    fs::create_dir_all(&current_yjs).map_err(|error| error.to_string())?;

    if current_yjs.exists() {
        for entry in fs::read_dir(&current_yjs).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;

            if entry.path().extension().and_then(|ext| ext.to_str()) == Some("bin") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    let source_yjs = source.join("yjs");

    if source_yjs.exists() {
        for entry in fs::read_dir(source_yjs).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;

            if entry.path().extension().and_then(|ext| ext.to_str()) == Some("bin")
                && let Some(name) = entry.path().file_name()
            {
                fs::copy(entry.path(), current_yjs.join(name))
                    .map_err(|error| error.to_string())?;
            }
        }
    }

    if let Err(error) = rebuild_index_at(root) {
        log::warn!("Could not rebuild search index after restore: {error}");
    }

    append_journal_at(
        root,
        &json!({
            "id": next_tx_id(),
            "type": "maintenance.restore",
            "at": chrono::Utc::now().to_rfc3339(),
            "payload": { "date": date, "safety": format!("restore-{stamp}") },
        }),
    )?;

    Ok(())
}

pub fn purge_deleted_at(root: &Path, older_than_days: u32) -> Result<usize, String> {
    let cutoff = chrono::Utc::now() - chrono::Duration::days(older_than_days as i64);
    let nodes_dir = root.join(NODES_DIR);

    if !nodes_dir.exists() {
        return Ok(0);
    }

    let mut removed_ids: Vec<String> = Vec::new();

    for entry in fs::read_dir(&nodes_dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();

        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }

        let Ok(value) = read_json(&path) else {
            continue;
        };
        let Some(deleted_at) = value.get("deletedAt").and_then(Value::as_str) else {
            continue;
        };
        let Ok(time) = chrono::DateTime::parse_from_rfc3339(deleted_at) else {
            continue;
        };

        if time < cutoff {
            let id = value
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();

            fs::remove_file(&path).map_err(|error| error.to_string())?;

            if !id.is_empty() {
                if let Ok(yjs) = yjs_path(root, &id)
                    && yjs.exists()
                {
                    let _ = fs::remove_file(yjs);
                }

                removed_ids.push(id);
            }
        }
    }

    if removed_ids.is_empty() {
        return Ok(0);
    }

    let mut graph = read_json(&graph_path(root))?;

    if let Some(nodes) = graph.get_mut("nodes").and_then(Value::as_object_mut) {
        for id in &removed_ids {
            nodes.remove(id);
        }
    }

    if let Some(edges) = graph.get_mut("edges").and_then(Value::as_array_mut) {
        edges.retain(|edge| {
            !removed_ids.iter().any(|id| {
                edge.get("from").and_then(Value::as_str) == Some(id.as_str())
                    || edge.get("to").and_then(Value::as_str) == Some(id.as_str())
            })
        });
    }

    write_json(&graph_path(root), &graph)?;
    if let Err(error) = rebuild_index_at(root) {
        log::warn!("Could not rebuild search index after purge: {error}");
    }

    append_journal_at(
        root,
        &json!({
            "id": next_tx_id(),
            "type": "maintenance.purge",
            "at": chrono::Utc::now().to_rfc3339(),
            "payload": { "nodes": removed_ids.len(), "olderThanDays": older_than_days },
        }),
    )?;

    Ok(removed_ids.len())
}

/// One snapshot per UTC day: graph.json plus every node file. The journal is
/// not copied because it is an append-only log, not the truth.
pub fn ensure_daily_snapshot(root: &Path) -> Result<bool, String> {
    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let target = backups_dir(root).join(&today);

    if target.exists() {
        return Ok(false);
    }

    fs::create_dir_all(target.join(NODES_DIR)).map_err(|error| error.to_string())?;
    fs::copy(graph_path(root), target.join(GRAPH_FILE)).map_err(|error| error.to_string())?;

    let nodes_dir = root.join(NODES_DIR);

    if nodes_dir.exists() {
        for entry in fs::read_dir(&nodes_dir).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();

            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }

            if let Some(name) = path.file_name() {
                let _ = fs::copy(&path, target.join(NODES_DIR).join(name));
            }
        }
    }

    let yjs_dir = root.join(META_DIR).join("yjs");

    if yjs_dir.exists() {
        fs::create_dir_all(target.join("yjs")).map_err(|error| error.to_string())?;

        for entry in fs::read_dir(&yjs_dir).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();

            if path.extension().and_then(|value| value.to_str()) != Some("bin") {
                continue;
            }

            if let Some(name) = path.file_name() {
                let _ = fs::copy(&path, target.join("yjs").join(name));
            }
        }
    }

    prune_snapshots(root);
    Ok(true)
}

fn prune_snapshots(root: &Path) {
    let Ok(entries) = fs::read_dir(backups_dir(root)) else {
        return;
    };

    let mut days: Vec<String> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            if !entry.path().is_dir() {
                return None;
            }

            let name = entry.file_name().to_string_lossy().to_string();
            let bytes = name.as_bytes();
            let looks_like_day = bytes.len() == 10 && bytes[4] == b'-' && bytes[7] == b'-';

            looks_like_day.then_some(name)
        })
        .collect();

    days.sort();

    for day in days.iter().rev().skip(MAX_SNAPSHOTS) {
        let _ = fs::remove_dir_all(backups_dir(root).join(day));
    }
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
      "vaultId": crate::sync::new_id(),
      "createdAt": chrono::Utc::now().to_rfc3339(),
    });
    write_json(&meta_path(&root), &meta)?;

    Ok(root)
}

pub fn recover_open_vault_at(path: &Path) -> Result<(PathBuf, Option<Value>), String> {
    let root = fs::canonicalize(path).map_err(|error| error.to_string())?;

    if !graph_path(&root).exists() {
        return Err(format!(
            "Not a Maru vault (missing {}): {}",
            GRAPH_FILE,
            root.display()
        ));
    }

    ensure_vault_dirs(&root)?;

    let recovery = match recover_wal_at(&root) {
        Ok(report) => report,
        Err(error) => {
            log::warn!("Could not recover the write-ahead log: {error}");
            None
        }
    };

    if let Err(error) = ensure_daily_snapshot(&root) {
        log::warn!("Could not snapshot vault: {error}");
    }
    if let Err(error) = rebuild_index_at(&root) {
        log::warn!("Could not rebuild search index: {error}");
    }
    Ok((root, recovery))
}

/// Every node file, including tombstones. Metadata sync needs the deleted ones
/// so a fresh meta doc does not forget an existing tombstone.
pub fn list_node_ids_at(root: &Path) -> Result<Vec<String>, String> {
    let directory = root.join(NODES_DIR);

    if !directory.exists() {
        return Ok(Vec::new());
    }

    let mut ids: Vec<String> = fs::read_dir(&directory)
        .map_err(|error| error.to_string())?
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let id = path.file_stem()?.to_str()?.to_string();
            (path.extension().and_then(|value| value.to_str()) == Some("json") && valid_id(&id))
                .then_some(id)
        })
        .collect();

    ids.sort();
    Ok(ids)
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
            Ok(value) => {
                if value.get("deletedAt").is_some() {
                    continue;
                }

                match summarize_node(&value, &file) {
                    Some(summary) => nodes.push(summary),
                    None => log::warn!("Skipping node without a valid id: {}", path.display()),
                }
            }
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
    let mut graph = read_json(&graph_path(root))?;
    inject_reference_edges(root, &mut graph)?;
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
        recovery: None,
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
        VaultOp::SetViews { views } => json!({
            "op": "setViews",
            "views": views.as_array().map(|items| items.len()).unwrap_or(0),
        }),
        VaultOp::SetNodePosition { id, position } => json!({
            "op": "setNodePosition",
            "id": id,
            "position": position,
        }),
        VaultOp::ClearNodePositions => json!({ "op": "clearNodePositions" }),
        VaultOp::DeleteNode { id } => json!({ "op": "deleteNode", "id": id }),
        VaultOp::RestoreNode { id } => json!({ "op": "restoreNode", "id": id }),
        VaultOp::WriteYjs { name, data } => json!({
            "op": "writeYjs",
            "name": name,
            "bytes": data.len(),
        }),
    }
}

/// The single write path. Order is fixed:
/// WAL (full ops, fsynced) → audit `tx` → atomic writes → audit `tx.commit`
/// → clear WAL. A committed tx left in the WAL is ignored; a pending one is
/// replayed idempotently by `recover_wal_at`.
pub fn apply_ops_at(
    root: &Path,
    label: &str,
    ops: &[VaultOp],
    writes: &Mutex<HashMap<PathBuf, Instant>>,
) -> Result<ApplyResult, String> {
    if ops.is_empty() {
        return Err("apply_ops needs at least one operation".to_string());
    }

    validate_ops(root, ops)?;

    let at = chrono::Utc::now().to_rfc3339();
    let tx_id = next_tx_id();

    write_wal(
        root,
        &json!({
            "txId": tx_id,
            "label": label,
            "at": at,
            "ops": ops,
        }),
    )?;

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

    let mut graph = read_json(&graph_path(root))?;
    let (summaries, removed) = execute_ops(root, ops, &at, writes, &mut graph)?;

    append_journal_at(
        root,
        &json!({
            "id": next_tx_id(),
            "type": "tx.commit",
            "at": chrono::Utc::now().to_rfc3339(),
            "payload": { "txId": tx_id },
        }),
    )?;

    clear_wal(root)?;

    // Only after the file write: derived edges must never reach graph.json.
    inject_reference_edges(root, &mut graph)?;

    Ok(ApplyResult {
        tx_id,
        nodes: summaries,
        removed,
        graph,
    })
}

fn validate_ops(root: &Path, ops: &[VaultOp]) -> Result<(), String> {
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
                if !node_path(root, id)?.exists() {
                    return Err(format!("Unknown node: {id}"));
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
            VaultOp::SetViews { views } => {
                if !views.is_array() {
                    return Err("views must be an array".to_string());
                }
            }
            VaultOp::SetNodePosition { id, position } => {
                if !valid_id(id) {
                    return Err(format!("Invalid node id: {id}"));
                }
                if !position.is_null() && !position.is_object() {
                    return Err("position must be an object or null".to_string());
                }
            }
            VaultOp::ClearNodePositions => {}
            VaultOp::DeleteNode { id } | VaultOp::RestoreNode { id } => {
                if !valid_id(id) {
                    return Err(format!("Invalid node id: {id}"));
                }
                if !node_path(root, id)?.exists() {
                    return Err(format!("Unknown node: {id}"));
                }
            }
            VaultOp::WriteYjs { name, data } => {
                yjs_path(root, name)?;
                BASE64
                    .decode(data.as_bytes())
                    .map_err(|error| format!("Invalid yjs payload: {error}"))?;
            }
        }
    }

    Ok(())
}

fn execute_ops(
    root: &Path,
    ops: &[VaultOp],
    at: &str,
    writes: &Mutex<HashMap<PathBuf, Instant>>,
    graph: &mut Value,
) -> Result<(Vec<NodeSummary>, Vec<String>), String> {
    let mut graph_dirty = false;
    let mut summaries: Vec<NodeSummary> = Vec::new();
    let mut removed: Vec<String> = Vec::new();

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
                node["updatedAt"] = Value::String(at.to_string());
                node["lastTouchedAt"] = Value::String(at.to_string());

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
            VaultOp::SetViews { views } => {
                graph["views"] = views.clone();
                graph_dirty = true;
            }
            VaultOp::SetNodePosition { id, position } => {
                if let Some(nodes) = graph.get_mut("nodes").and_then(Value::as_object_mut) {
                    let mut meta = nodes.get(id).cloned().unwrap_or_else(|| json!({}));

                    if position.is_null() {
                        if let Some(object) = meta.as_object_mut() {
                            object.remove("position");
                        }
                    } else {
                        meta["position"] = position.clone();
                    }

                    nodes.insert(id.clone(), meta);
                    graph_dirty = true;
                }
            }
            VaultOp::ClearNodePositions => {
                if let Some(nodes) = graph.get_mut("nodes").and_then(Value::as_object_mut) {
                    for meta in nodes.values_mut() {
                        if let Some(object) = meta.as_object_mut() {
                            object.remove("position");
                        }
                    }

                    graph_dirty = true;
                }
            }
            VaultOp::DeleteNode { id } => {
                let path = node_path(root, id)?;
                let mut node = read_json(&path)?;

                if node.get("deletedAt").is_none() {
                    node["deletedAt"] = Value::String(at.to_string());
                    node["updatedAt"] = Value::String(at.to_string());
                    write_node_at(root, &node, writes)?;
                }

                removed.push(id.clone());
            }
            VaultOp::RestoreNode { id } => {
                let path = node_path(root, id)?;
                let mut node = read_json(&path)?;

                if let Some(object) = node.as_object_mut() {
                    object.remove("deletedAt");
                }

                node["updatedAt"] = Value::String(at.to_string());
                summaries.push(write_node_at(root, &node, writes)?);
            }
            VaultOp::WriteYjs { name, data } => {
                let path = yjs_path(root, name)?;
                let bytes = BASE64
                    .decode(data.as_bytes())
                    .map_err(|error| error.to_string())?;

                atomic_write(&path, &bytes)?;
            }
        }
    }

    if graph_dirty {
        write_graph_at(root, graph, writes)?;
    }

    Ok((summaries, removed))
}

fn wal_path(root: &Path) -> PathBuf {
    root.join(META_DIR).join("journal").join("wal.jsonl")
}

fn write_wal(root: &Path, entry: &Value) -> Result<(), String> {
    let path = wal_path(root);
    let parent = path
        .parent()
        .ok_or_else(|| "WAL path has no parent".to_string())?;

    fs::create_dir_all(parent).map_err(|error| error.to_string())?;

    let bytes = serde_json::to_vec(entry).map_err(|error| error.to_string())?;
    atomic_write(&path, &bytes)
}

fn clear_wal(root: &Path) -> Result<(), String> {
    atomic_write(&wal_path(root), b"")
}

fn journal_has_commit(root: &Path, tx_id: &str) -> Result<bool, String> {
    let tail = read_journal_tail(root, 200)?;

    Ok(tail.iter().any(|entry| {
        entry.get("type").and_then(Value::as_str) == Some("tx.commit")
            && entry
                .get("payload")
                .and_then(|payload| payload.get("txId"))
                .and_then(Value::as_str)
                == Some(tx_id)
    }))
}

/// Replays a pending transaction left by a crash. Ops are idempotent, so
/// running a partially applied tx again is safe.
pub fn recover_wal_at(root: &Path) -> Result<Option<Value>, String> {
    let path = wal_path(root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return Ok(None),
    };

    if text.trim().is_empty() {
        return Ok(None);
    }

    let entry: Value = match serde_json::from_str(&text) {
        Ok(entry) => entry,
        Err(error) => {
            log::warn!("Could not read the write-ahead log: {error}");
            return Ok(Some(json!({ "ops": 0, "error": error.to_string() })));
        }
    };

    let tx_id = entry
        .get("txId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    if tx_id.is_empty() {
        clear_wal(root)?;
        return Ok(None);
    }

    if journal_has_commit(root, &tx_id)? {
        clear_wal(root)?;
        return Ok(None);
    }

    let label = entry
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("recover")
        .to_string();
    let at = entry
        .get("at")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
    let ops: Vec<VaultOp> = match serde_json::from_value(
        entry
            .get("ops")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    ) {
        Ok(ops) => ops,
        Err(error) => {
            log::warn!("Could not parse the pending transaction: {error}");
            return Ok(Some(json!({ "ops": 0, "error": error.to_string() })));
        }
    };

    if ops.is_empty() {
        clear_wal(root)?;
        return Ok(None);
    }

    let writes = Mutex::new(HashMap::new());
    let mut graph = read_json(&graph_path(root))?;
    let (summaries, removed) = execute_ops(root, &ops, &at, &writes, &mut graph)?;

    append_journal_at(
        root,
        &json!({
            "id": next_tx_id(),
            "type": "tx.recover",
            "at": chrono::Utc::now().to_rfc3339(),
            "payload": { "txId": tx_id, "label": label, "ops": ops.len() },
        }),
    )?;
    clear_wal(root)?;

    Ok(Some(json!({
        "txId": tx_id,
        "label": label,
        "ops": ops.len(),
        "nodes": summaries.len(),
        "removed": removed.len(),
    })))
}

pub(crate) fn active_root(state: &State<'_, VaultState>) -> Result<PathBuf, String> {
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
    *state
        .recovery
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())? = None;
    manifest_at(&root)
}

#[tauri::command]
pub fn open_vault(
    path: String,
    state: State<'_, VaultState>,
    app: AppHandle,
) -> Result<VaultManifest, String> {
    let (root, recovery) = recover_open_vault_at(Path::new(&path))?;
    activate_vault(&state, &app, root.clone())?;
    *state
        .recovery
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())? = recovery.clone();

    let mut manifest = manifest_at(&root)?;
    manifest.recovery = recovery;
    Ok(manifest)
}

#[tauri::command]
pub fn clear_recovery(state: State<'_, VaultState>) -> Result<(), String> {
    *state
        .recovery
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())? = None;
    Ok(())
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
    *state
        .recovery
        .lock()
        .map_err(|_| "Vault state is poisoned".to_string())? = None;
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
        Some(root) => {
            let mut manifest = manifest_at(&root)?;
            manifest.recovery = state
                .recovery
                .lock()
                .map_err(|_| "Vault state is poisoned".to_string())?
                .clone();
            Ok(Some(manifest))
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub fn list_nodes(state: State<'_, VaultState>) -> Result<Vec<NodeSummary>, String> {
    let root = active_root(&state)?;
    list_nodes_at(&root)
}

#[tauri::command]
pub fn list_node_ids(state: State<'_, VaultState>) -> Result<Vec<String>, String> {
    let root = active_root(&state)?;
    list_node_ids_at(&root)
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

/// Writes an exported Markdown file wherever the save dialog points. Kept out
/// of `apply_ops` because it is not vault state.
#[tauri::command]
pub fn export_markdown(path: String, contents: String) -> Result<(), String> {
    let target = PathBuf::from(&path);

    if target.file_name().is_none() {
        return Err("Choose a file name".to_string());
    }

    atomic_write(&target, contents.as_bytes())
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    let target = Path::new(&path);
    let metadata = fs::metadata(target).map_err(|error| error.to_string())?;

    if metadata.len() > 5 * 1024 * 1024 {
        return Err("File is too large to import (5 MB limit)".to_string());
    }

    fs::read_to_string(target).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn read_yjs(name: String, state: State<'_, VaultState>) -> Result<Option<String>, String> {
    let root = active_root(&state)?;
    let path = yjs_path(&root, &name)?;

    match fs::read(&path) {
        Ok(bytes) => Ok(Some(BASE64.encode(bytes))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub fn write_yjs(name: String, data: String, state: State<'_, VaultState>) -> Result<(), String> {
    let root = active_root(&state)?;
    let path = yjs_path(&root, &name)?;
    let bytes = BASE64
        .decode(data.as_bytes())
        .map_err(|error| error.to_string())?;

    atomic_write(&path, &bytes)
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
pub fn backlinks(node_id: String, state: State<'_, VaultState>) -> Result<Vec<Backlink>, String> {
    let root = active_root(&state)?;
    backlinks_at(&root, &node_id)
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
pub fn search_blocks(
    query: String,
    limit: Option<usize>,
    state: State<'_, VaultState>,
) -> Result<Vec<BlockHit>, String> {
    let root = active_root(&state)?;
    search_blocks_at(&root, &query, limit.unwrap_or(20))
}

#[tauri::command]
pub fn reindex_vault(state: State<'_, VaultState>) -> Result<(), String> {
    let root = active_root(&state)?;
    rebuild_index_at(&root)
}

#[tauri::command]
pub fn list_snapshots(state: State<'_, VaultState>) -> Result<Vec<Value>, String> {
    let root = active_root(&state)?;
    list_snapshots_at(&root)
}

#[tauri::command]
pub fn snapshot_now(state: State<'_, VaultState>) -> Result<bool, String> {
    let root = active_root(&state)?;
    ensure_daily_snapshot(&root)
}

#[tauri::command]
pub fn restore_snapshot(date: String, state: State<'_, VaultState>) -> Result<(), String> {
    let root = active_root(&state)?;
    restore_snapshot_at(&root, &date)
}

#[tauri::command]
pub fn purge_deleted(
    older_than_days: Option<u32>,
    state: State<'_, VaultState>,
) -> Result<usize, String> {
    let root = active_root(&state)?;
    purge_deleted_at(&root, older_than_days.unwrap_or(7))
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

    fn test_node_with(id: &str, blocks: Vec<Value>) -> Value {
        json!({
          "version": 1,
          "id": id,
          "kind": "thought",
          "status": "active",
          "tags": [],
          "blocks": blocks,
          "lastTouchedAt": "2026-01-01T00:00:00.000Z",
          "createdAt": "2026-01-01T00:00:00.000Z",
          "updatedAt": "2026-01-01T00:00:00.000Z"
        })
    }

    fn test_block(id: &str, parent: Option<&str>, order: &str, content: &str) -> Value {
        json!({
          "id": id,
          "parentId": parent,
          "order": order,
          "content": content,
          "type": "text",
          "collapsed": false,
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
        assert_eq!(recover_open_vault_at(&root).unwrap().0, root);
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
            { "op": "setLastPlace", "place": { "focusId": id.clone() } },
            { "op": "setViews", "views": [] },
            { "op": "setNodePosition", "id": id.clone(), "position": { "x": 1, "y": 2 } },
            { "op": "clearNodePositions" },
            { "op": "deleteNode", "id": id.clone() },
            { "op": "restoreNode", "id": id.clone() },
            { "op": "writeYjs", "name": "meta", "data": "" }
        ]))
        .unwrap();

        assert_eq!(ops.len(), 12);
        assert!(matches!(ops[0], VaultOp::WriteNode { .. }));
        assert!(matches!(ops[1], VaultOp::AddEdge { .. }));
        assert!(matches!(ops[2], VaultOp::SetNodeStatus { .. }));
        assert!(matches!(ops[3], VaultOp::RemoveEdge { .. }));
        assert!(matches!(ops[4], VaultOp::SetThreads { .. }));
        assert!(matches!(ops[5], VaultOp::SetLastPlace { .. }));
        assert!(matches!(ops[6], VaultOp::SetViews { .. }));
        assert!(matches!(ops[7], VaultOp::SetNodePosition { .. }));
        assert!(matches!(ops[8], VaultOp::ClearNodePositions));
        assert!(matches!(ops[9], VaultOp::DeleteNode { .. }));
        assert!(matches!(ops[10], VaultOp::RestoreNode { .. }));
        assert!(matches!(ops[11], VaultOp::WriteYjs { .. }));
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

        let reopened = recover_open_vault_at(&root).unwrap().0;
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

    #[test]
    fn derives_reference_edges_from_block_refs() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());

        let target_node = format!("01J{}", "2".repeat(23));
        let target_block = format!("01J{}", "3".repeat(23));
        let source_node = format!("01J{}", "4".repeat(23));
        let source_block = format!("01J{}", "5".repeat(23));
        let at = "2026-01-01T00:00:00.000Z";

        let mut target = test_node(&target_node);
        target["blocks"].as_array_mut().unwrap().push(json!({
            "id": target_block.clone(),
            "parentId": target_node.clone(),
            "order": "a1",
            "content": "被引用",
            "type": "text",
            "collapsed": false,
            "createdAt": at,
            "updatedAt": at
        }));

        let source = json!({
            "version": 1,
            "id": source_node.clone(),
            "kind": "thought",
            "status": "active",
            "tags": [],
            "blocks": [
                {
                    "id": source_node.clone(),
                    "parentId": null,
                    "order": "a0",
                    "content": "引用方",
                    "type": "text",
                    "collapsed": false,
                    "createdAt": at,
                    "updatedAt": at
                },
                {
                    "id": source_block.clone(),
                    "parentId": source_node.clone(),
                    "order": "a1",
                    "content": format!("(({target_block}))"),
                    "inline": [{ "type": "blockRef", "attrs": { "id": target_block.clone() } }],
                    "type": "text",
                    "collapsed": false,
                    "createdAt": at,
                    "updatedAt": at
                }
            ],
            "lastTouchedAt": at,
            "createdAt": at,
            "updatedAt": at
        });

        apply_ops_at(
            &root,
            "test",
            &[
                VaultOp::WriteNode { node: target },
                VaultOp::WriteNode { node: source },
            ],
            &writes,
        )
        .unwrap();

        let manifest = manifest_at(&root).unwrap();
        let reference = manifest.graph["edges"]
            .as_array()
            .unwrap()
            .iter()
            .find(|edge| edge["type"] == "references")
            .expect("derived reference edge");

        assert_eq!(reference["from"], source_node);
        assert_eq!(reference["to"], target_node);
        assert_eq!(reference["derived"], true);

        // Dropping the ref drops the derived edge.
        let rewritten = json!({
            "version": 1,
            "id": source_node.clone(),
            "kind": "thought",
            "status": "active",
            "tags": [],
            "blocks": [
                {
                    "id": source_node.clone(),
                    "parentId": null,
                    "order": "a0",
                    "content": "引用方",
                    "type": "text",
                    "collapsed": false,
                    "createdAt": at,
                    "updatedAt": at
                },
                {
                    "id": source_block.clone(),
                    "parentId": source_node.clone(),
                    "order": "a1",
                    "content": "改写",
                    "inline": [],
                    "type": "text",
                    "collapsed": false,
                    "createdAt": at,
                    "updatedAt": at
                }
            ],
            "lastTouchedAt": at,
            "createdAt": at,
            "updatedAt": at
        });

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteNode { node: rewritten }],
            &writes,
        )
        .unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert!(
            manifest.graph["edges"]
                .as_array()
                .unwrap()
                .iter()
                .all(|edge| edge["type"] != "references")
        );
    }

    #[test]
    fn applies_a_promotion_transaction() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let at = "2026-01-01T00:00:00.000Z";

        let source_id = format!("01J{}", "6".repeat(23));
        let promoted_id = format!("01J{}", "7".repeat(23));
        let child_id = format!("01J{}", "8".repeat(23));
        let other_id = format!("01J{}", "9".repeat(23));
        let link_id = format!("01J{}", "A".repeat(23));

        let mut link = test_block(
            &link_id,
            Some(&source_id),
            "a0",
            &format!("(({promoted_id}))"),
        );
        link["inline"] = json!([{
            "type": "blockRef",
            "attrs": { "id": promoted_id.clone() }
        }]);

        let source = test_node_with(
            &source_id,
            vec![
                test_block(&source_id, None, "a0", "Source"),
                link,
                test_block(&other_id, Some(&source_id), "a1", "Other"),
            ],
        );

        let promoted = test_node_with(
            &promoted_id,
            vec![
                test_block(&promoted_id, None, "a0", "Promoted"),
                test_block(&child_id, Some(&promoted_id), "a0", "Child"),
            ],
        );

        apply_ops_at(
            &root,
            "block.promote",
            &[
                VaultOp::WriteNode { node: promoted },
                VaultOp::WriteNode { node: source },
                VaultOp::AddEdge {
                    edge: json!({
                        "id": "edge-promote",
                        "from": source_id.clone(),
                        "to": promoted_id.clone(),
                        "type": "expands",
                        "createdAt": at
                    }),
                },
            ],
            &writes,
        )
        .unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.nodes.len(), 2);

        let source_file = read_json(&node_path(&root, &source_id).unwrap()).unwrap();
        let ids: Vec<&str> = source_file["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|block| block["id"].as_str())
            .collect();
        assert!(!ids.contains(&promoted_id.as_str()));
        assert!(ids.contains(&link_id.as_str()));

        let edges = manifest.graph["edges"].as_array().unwrap();
        assert!(
            edges
                .iter()
                .any(|edge| edge["type"] == "expands" && edge["to"] == promoted_id)
        );
        assert!(
            edges
                .iter()
                .any(|edge| edge["type"] == "references" && edge["to"] == promoted_id)
        );
    }

    #[test]
    fn lists_backlinks_for_a_node() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());

        let target_id = format!("01J{}", "B".repeat(23));
        let source_id = format!("01J{}", "C".repeat(23));
        let source_block = format!("01J{}", "D".repeat(23));

        let mut link = test_block(
            &source_block,
            Some(&source_id),
            "a0",
            &format!("(({target_id}))"),
        );
        link["inline"] = json!([{
            "type": "blockRef",
            "attrs": { "id": target_id.clone() }
        }]);

        let source = test_node_with(
            &source_id,
            vec![test_block(&source_id, None, "a0", "Source"), link],
        );

        apply_ops_at(
            &root,
            "test",
            &[
                VaultOp::WriteNode {
                    node: test_node(&target_id),
                },
                VaultOp::WriteNode { node: source },
            ],
            &writes,
        )
        .unwrap();

        let links = backlinks_at(&root, &target_id).unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].node_id, source_id);
        assert_eq!(links[0].title, "Source");

        assert!(backlinks_at(&root, &source_id).unwrap().is_empty());
    }

    #[test]
    fn searches_blocks_without_deduping_by_node() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();

        let node = test_node_with(
            &id,
            vec![
                test_block(&id, None, "a0", "完美主义"),
                test_block("b1", Some(&id), "a1", "完美主义是一种保护"),
                test_block("b2", Some(&id), "a2", "完美主义让人不敢开始"),
            ],
        );

        apply_ops_at(&root, "test", &[VaultOp::WriteNode { node }], &writes).unwrap();

        // Two-character Chinese queries go through LIKE.
        let short = search_blocks_at(&root, "完美", 10).unwrap();
        assert_eq!(short.len(), 2);
        assert!(short.iter().all(|hit| hit.node_id == id));

        let long = search_blocks_at(&root, "完美主义", 10).unwrap();
        assert_eq!(long.len(), 2);
        assert!(long.iter().all(|hit| hit.title == "完美主义"));
    }

    #[test]
    fn snapshots_once_per_day() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteNode {
                node: test_node(&id),
            }],
            &writes,
        )
        .unwrap();

        assert!(ensure_daily_snapshot(&root).unwrap());
        assert!(!ensure_daily_snapshot(&root).unwrap());

        let entries: Vec<_> = fs::read_dir(backups_dir(&root)).unwrap().collect();
        assert_eq!(entries.len(), 1);

        let day = entries[0].as_ref().unwrap().path();
        assert!(day.join(GRAPH_FILE).exists());
        assert!(day.join(NODES_DIR).join(format!("{id}.json")).exists());
    }

    #[test]
    fn keeps_the_newest_seven_snapshots() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();

        for day in 1..=9 {
            fs::create_dir_all(backups_dir(&root).join(format!("2026-01-{day:02}"))).unwrap();
        }

        prune_snapshots(&root);

        let mut days: Vec<String> = fs::read_dir(backups_dir(&root))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        days.sort();

        assert_eq!(days.len(), 7);
        assert_eq!(days.first().unwrap(), "2026-01-03");
        assert_eq!(days.last().unwrap(), "2026-01-09");
    }

    #[test]
    fn apply_ops_stores_the_atlas_camera() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());

        apply_ops_at(
            &root,
            "atlas.camera",
            &[VaultOp::SetViews {
                views: json!([{
                    "id": "default",
                    "name": "Atlas",
                    "filter": {},
                    "camera": { "x": 12.5, "y": -3.0, "scale": 1.4 }
                }]),
            }],
            &writes,
        )
        .unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.graph["views"][0]["camera"]["scale"], 1.4);
        assert_eq!(manifest.graph["views"][0]["camera"]["x"], 12.5);
    }

    #[test]
    fn apply_ops_stores_and_clears_node_positions() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();

        apply_ops_at(
            &root,
            "atlas.layout",
            &[VaultOp::SetNodePosition {
                id: id.clone(),
                position: json!({ "x": 12.0, "y": 34.0 }),
            }],
            &writes,
        )
        .unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.graph["nodes"][&id]["position"]["x"], 12.0);
        assert_eq!(manifest.graph["nodes"][&id]["position"]["y"], 34.0);

        apply_ops_at(
            &root,
            "atlas.layout",
            &[VaultOp::ClearNodePositions],
            &writes,
        )
        .unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert!(manifest.graph["nodes"][&id]["position"].is_null());
    }

    #[test]
    fn deletes_and_restores_a_node_without_losing_the_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteNode {
                node: test_node(&id),
            }],
            &writes,
        )
        .unwrap();

        assert_eq!(search_index_at(&root, "Hello", 10).unwrap().len(), 1);

        let result = apply_ops_at(
            &root,
            "test",
            &[VaultOp::DeleteNode { id: id.clone() }],
            &writes,
        )
        .unwrap();

        assert_eq!(result.removed, vec![id.clone()]);
        assert!(manifest_at(&root).unwrap().nodes.is_empty());
        assert!(search_index_at(&root, "Hello", 10).unwrap().is_empty());
        assert_eq!(list_node_ids_at(&root).unwrap(), vec![id.clone()]);

        let file = read_json(&node_path(&root, &id).unwrap()).unwrap();
        assert!(file["deletedAt"].is_string());

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::RestoreNode { id: id.clone() }],
            &writes,
        )
        .unwrap();

        assert_eq!(manifest_at(&root).unwrap().nodes.len(), 1);
        assert_eq!(search_index_at(&root, "Hello", 10).unwrap().len(), 1);
    }

    #[test]
    fn apply_ops_clears_the_wal() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteNode {
                node: test_node(&test_id()),
            }],
            &writes,
        )
        .unwrap();

        assert!(fs::read_to_string(wal_path(&root)).unwrap().is_empty());
    }

    #[test]
    fn recovers_a_pending_wal_transaction() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let id = test_id();
        let other = format!("01J{}", "1".repeat(23));
        let at = "2026-01-01T00:00:00.000Z";

        write_wal(
            &root,
            &json!({
                "txId": "tx-test-recover",
                "label": "test",
                "at": at,
                "ops": [
                    { "op": "writeNode", "node": test_node(&id) },
                    {
                        "op": "addEdge",
                        "edge": {
                            "id": "edge-recover",
                            "from": id.clone(),
                            "to": other.clone(),
                            "type": "expands",
                            "createdAt": at
                        }
                    }
                ]
            }),
        )
        .unwrap();

        let report = recover_wal_at(&root).unwrap().expect("recovery report");
        assert_eq!(report["txId"], "tx-test-recover");
        assert_eq!(report["ops"], 2);

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.nodes.len(), 1);
        assert!(
            manifest.graph["edges"]
                .as_array()
                .unwrap()
                .iter()
                .any(|edge| edge["id"] == "edge-recover")
        );
        assert!(fs::read_to_string(wal_path(&root)).unwrap().is_empty());
        assert!(
            read_journal_tail(&root, 10)
                .unwrap()
                .iter()
                .any(|entry| entry["type"] == "tx.recover")
        );
    }

    #[test]
    fn replaying_a_wal_transaction_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let id = test_id();
        let other = format!("01J{}", "1".repeat(23));
        let at = "2026-01-01T00:00:00.000Z";

        let ops = json!([
            { "op": "writeNode", "node": test_node(&id) },
            {
                "op": "addEdge",
                "edge": {
                    "id": "edge-replay",
                    "from": id.clone(),
                    "to": other.clone(),
                    "type": "expands",
                    "createdAt": at
                }
            }
        ]);
        let parsed: Vec<VaultOp> = serde_json::from_value(ops.clone()).unwrap();

        apply_ops_at(&root, "test", &parsed, &writes).unwrap();
        let edge_count = read_json(&graph_path(&root)).unwrap()["edges"]
            .as_array()
            .unwrap()
            .len();

        write_wal(
            &root,
            &json!({
                "txId": "tx-replay",
                "label": "test",
                "at": at,
                "ops": ops
            }),
        )
        .unwrap();
        recover_wal_at(&root).unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.nodes.len(), 1);
        assert_eq!(
            manifest.graph["edges"].as_array().unwrap().len(),
            edge_count
        );
    }

    #[test]
    fn discards_a_wal_transaction_that_already_committed() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let id = test_id();
        let at = "2026-01-01T00:00:00.000Z";

        write_wal(
            &root,
            &json!({
                "txId": "tx-done",
                "label": "test",
                "at": at,
                "ops": [{ "op": "writeNode", "node": test_node(&id) }]
            }),
        )
        .unwrap();

        append_journal_at(
            &root,
            &json!({
                "id": "commit-1",
                "type": "tx.commit",
                "at": at,
                "payload": { "txId": "tx-done" }
            }),
        )
        .unwrap();

        assert!(recover_wal_at(&root).unwrap().is_none());
        assert!(!root.join("nodes").join(format!("{id}.json")).exists());
        assert!(fs::read_to_string(wal_path(&root)).unwrap().is_empty());
    }

    #[test]
    fn lists_and_restores_snapshots() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let first = test_id();
        let second = format!("01J{}", "1".repeat(23));

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteNode {
                node: test_node(&first),
            }],
            &writes,
        )
        .unwrap();

        atomic_write(&yjs_path(&root, &first).unwrap(), b"doc-first").unwrap();
        assert!(ensure_daily_snapshot(&root).unwrap());

        let snapshots = list_snapshots_at(&root).unwrap();
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0]["nodes"], 1);
        let date = snapshots[0]["date"].as_str().unwrap().to_string();

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteNode {
                node: test_node(&second),
            }],
            &writes,
        )
        .unwrap();
        assert_eq!(manifest_at(&root).unwrap().nodes.len(), 2);

        restore_snapshot_at(&root, &date).unwrap();

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.nodes.len(), 1);
        assert_eq!(manifest.nodes[0].id, first);
        assert!(!node_path(&root, &second).unwrap().exists());
        assert_eq!(
            fs::read(yjs_path(&root, &first).unwrap()).unwrap(),
            b"doc-first"
        );

        let safety = fs::read_dir(backups_dir(&root))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("restore-"))
            .count();
        assert_eq!(safety, 1);
    }

    #[test]
    fn purges_only_old_tombstones() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let deleted = test_id();
        let kept = format!("01J{}", "1".repeat(23));

        apply_ops_at(
            &root,
            "test",
            &[
                VaultOp::WriteNode {
                    node: test_node(&deleted),
                },
                VaultOp::WriteNode {
                    node: test_node(&kept),
                },
            ],
            &writes,
        )
        .unwrap();

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::DeleteNode {
                id: deleted.clone(),
            }],
            &writes,
        )
        .unwrap();

        atomic_write(&yjs_path(&root, &deleted).unwrap(), b"deleted-doc").unwrap();

        assert_eq!(purge_deleted_at(&root, 7).unwrap(), 0);
        assert!(node_path(&root, &deleted).unwrap().exists());

        assert_eq!(purge_deleted_at(&root, 0).unwrap(), 1);
        assert!(!node_path(&root, &deleted).unwrap().exists());
        assert!(!yjs_path(&root, &deleted).unwrap().exists());
        assert!(node_path(&root, &kept).unwrap().exists());

        let manifest = manifest_at(&root).unwrap();
        assert_eq!(manifest.nodes.len(), 1);
        assert_eq!(manifest.nodes[0].id, kept);
    }

    #[test]
    fn rejects_invalid_yjs_doc_names() {
        let root = Path::new("vault");

        assert!(yjs_path(root, &test_id()).is_ok());
        assert!(yjs_path(root, "meta").is_ok());
        assert!(yjs_path(root, "../evil").is_err());
    }

    #[test]
    fn applies_yjs_writes() {
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let data = BASE64.encode([1u8, 2, 3]);

        apply_ops_at(
            &root,
            "test",
            &[VaultOp::WriteYjs {
                name: "meta".to_string(),
                data,
            }],
            &writes,
        )
        .unwrap();

        assert_eq!(
            fs::read(yjs_path(&root, "meta").unwrap()).unwrap(),
            vec![1, 2, 3]
        );
    }

    #[test]
    #[ignore = "large-vault benchmark; run with --ignored --nocapture"]
    fn benchmarks_a_large_vault() {
        let total: usize = std::env::var("MARU_BENCH_NODES")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(5_000);
        assert!(total >= 10, "MARU_BENCH_NODES must be at least 10");
        let temp = tempfile::tempdir().unwrap();
        let root = create_vault_at(&temp.path().join("vault")).unwrap();
        let writes = Mutex::new(HashMap::new());
        let ids: Vec<String> = (0..total).map(|index| format!("01J{index:023}")).collect();

        let seed_start = Instant::now();

        for batch_start in (0..total).step_by(100) {
            let batch_end = (batch_start + 100).min(total);
            let mut ops = Vec::with_capacity((batch_end - batch_start) * 2);

            for index in batch_start..batch_end {
                let id = &ids[index];
                let kind = if index % 11 == 0 {
                    "question"
                } else if index % 17 == 0 {
                    "source"
                } else {
                    "thought"
                };
                let status = if index % 29 == 0 { "parked" } else { "active" };
                let mut blocks = vec![
                    test_block(
                        id,
                        None,
                        "a0",
                        &format!("节点 {index}：关于完美主义、拖延和开始写论文的记录"),
                    ),
                    test_block(
                        &format!("{id}-b1"),
                        Some(id),
                        "a1",
                        "每次准备开始时，先打开文档，然后去洗杯子。",
                    ),
                    test_block(
                        &format!("{id}-b2"),
                        Some(id),
                        "a2",
                        "先做一个十分钟的粗糙版本。",
                    ),
                ];

                if index == 1 {
                    blocks.push(test_block(
                        &format!("{id}-ref"),
                        Some(id),
                        "a3",
                        &format!("参见 (({}))。", ids[total - 1]),
                    ));
                }

                let node = json!({
                    "version": 1,
                    "id": id,
                    "kind": kind,
                    "status": status,
                    "tags": [],
                    "blocks": blocks,
                    "lastTouchedAt": "2026-01-01T00:00:00.000Z",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                });

                ops.push(VaultOp::WriteNode { node });

                if index > 0 {
                    ops.push(VaultOp::AddEdge {
                        edge: json!({
                            "id": format!("01E{index:023}"),
                            "from": ids[(index - 1) / 2],
                            "to": id,
                            "type": "expands"
                        }),
                    });
                }
            }

            apply_ops_at(&root, "bench.seed", &ops, &writes).unwrap();
        }

        let seed = seed_start.elapsed();

        let started = Instant::now();
        let manifest = manifest_at(&root).unwrap();
        let manifest_time = started.elapsed();

        let started = Instant::now();
        let summaries = list_nodes_at(&root).unwrap();
        let list_nodes_time = started.elapsed();

        let started = Instant::now();
        let node_ids = list_node_ids_at(&root).unwrap();
        let list_ids_time = started.elapsed();

        let started = Instant::now();
        rebuild_index_at(&root).unwrap();
        let reindex_time = started.elapsed();

        let started = Instant::now();
        let title_hits = search_index_at(&root, "完美主义", 20).unwrap();
        let search_title_time = started.elapsed();

        let started = Instant::now();
        let block_hits = search_blocks_at(&root, "粗糙版本", 20).unwrap();
        let search_block_time = started.elapsed();

        let started = Instant::now();
        let backlinks = backlinks_at(&root, &ids[total - 1]).unwrap();
        let backlinks_time = started.elapsed();

        let edit_id = &ids[total / 2];
        let started = Instant::now();
        apply_ops_at(
            &root,
            "bench.edit",
            &[VaultOp::WriteNode {
                node: test_node(edit_id),
            }],
            &writes,
        )
        .unwrap();
        let edit_time = started.elapsed();

        println!("large vault benchmark (nodes={total})");
        println!("  seed (batches of 100): {seed:?}");
        println!("  manifest: {manifest_time:?}");
        println!("  list_nodes: {list_nodes_time:?}");
        println!("  list_node_ids: {list_ids_time:?}");
        println!("  rebuild_index: {reindex_time:?}");
        println!("  search title (20): {search_title_time:?}");
        println!("  search blocks (20): {search_block_time:?}");
        println!("  backlinks: {backlinks_time:?}");
        println!("  edit one node: {edit_time:?}");

        assert_eq!(manifest.nodes.len(), total);
        assert_eq!(summaries.len(), total);
        assert_eq!(node_ids.len(), total);

        let stored_edges = manifest.graph["edges"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|edge| edge.get("derived").and_then(Value::as_bool) != Some(true))
            .count();
        assert_eq!(stored_edges, total - 1);

        assert!(!title_hits.is_empty());
        assert!(!block_hits.is_empty());
        assert!(!backlinks.is_empty());
    }
}
