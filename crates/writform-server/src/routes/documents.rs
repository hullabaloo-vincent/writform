//! Collaborative documents: Yjs CRDT content over the usual "REST mutates,
//! WS distributes" model. Clients POST merged update batches (v1 encoding,
//! base64); the server appends them to a per-document log, fans them out to
//! the `document:{id}` room, and periodically compacts the log into
//! `documents.ydoc_state` with yrs. Version history is client-submitted
//! TipTap JSON snapshots; sharing grants read/write to friends or whole
//! groups; feedback threads anchor to selections via Yjs relative positions.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use writform_proto::chat::UserRef;
use writform_proto::documents::{
    AppendUpdateRequest, AppendUpdateResponse, AwarenessRequest, CreateDocumentRequest,
    CreateFolderRequest, CreateThreadRequest, Document, DocumentActivity, DocumentCapabilities,
    DocumentCard, DocumentCardChanged, DocumentDetail, DocumentFolder, DocumentListItem,
    DocumentShare, DocumentThread, DocumentThreadMessage, DocumentUpdateBatch, DocumentUpdateRow,
    DocumentVersion, DocumentVersionMeta, MoveDocumentRequest, ReplyThreadRequest,
    SetDocumentCardRequest, SetShareRequest, SnapshotRequest, UpdateDocumentRequest,
    UpdateThreadRequest,
};
use writform_proto::{GroupId, UserId};

use crate::auth::AuthUser;
use crate::db::now_millis;
use crate::error::AppError;
use crate::perms;
use crate::routes::AppState;

const FORMATS: &[&str] = &["none", "screenplay", "stageplay", "manuscript", "poetry"];
/// One Yjs update. Clients batch to 192 KiB, but a single huge edit (pasting
/// or restoring a whole novel) can't be split, so this has real headroom.
const MAX_UPDATE_BYTES: usize = 4 * 1024 * 1024;
const MAX_AWARENESS_BYTES: usize = 8 * 1024;
/// A full revision's JSON — a 100k-word novel is ~2 MB, so room to grow.
const MAX_SNAPSHOT_BYTES: usize = 10 * 1024 * 1024;
const MAX_THREAD_CONTENT: usize = 4000;
const AUTO_SNAPSHOT_INTERVAL_MS: i64 = 60_000;
/// Automatic revisions kept per document. Clients cut one at every pause in
/// the writing, so an unbounded tail would grow a full copy of the document
/// per writing minute. Named versions and drafts are never pruned.
const MAX_AUTO_VERSIONS: i64 = 200;
/// Compact once this many update rows sit above the merged state.
const COMPACT_AFTER: i64 = 200;
/// …or once the uncompacted tail holds this many bytes (a few large edits).
const COMPACT_AFTER_BYTES: i64 = 8 * 1024 * 1024;
/// Update rows kept below `last_seq` after compaction so `?since=` catch-up
/// works across brief disconnects; older gaps force a full state reload.
const KEEP_TAIL: i64 = 500;
/// …capped by size, so a run of large updates can't pin a huge tail.
const KEEP_TAIL_BYTES: i64 = 16 * 1024 * 1024;
/// A catch-up larger than this is answered with `truncated` — reloading the
/// merged state is cheaper than replaying it.
const MAX_CATCHUP_BYTES: i64 = 16 * 1024 * 1024;
/// Recently Deleted keeps a document this long, then it's gone for good.
pub const TRASH_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// How often the maintenance task purges expired trash.
const PURGE_EVERY: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);
/// Card excerpt length (characters).
const EXCERPT_CHARS: usize = 180;
/// Search snippet context on each side of the match (characters).
const SNIPPET_CONTEXT: usize = 70;
/// Search results that get a snippet (each scans the document's text).
const MAX_SNIPPETS: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    Read,
    Write,
    Owner,
}

impl Access {
    fn as_str(self) -> &'static str {
        match self {
            Access::Read => "read",
            Access::Write => "write",
            Access::Owner => "owner",
        }
    }
}

type DocRow = (
    i64,
    i64,
    String,
    String,
    Option<i64>,
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
    u32,
);

const DOC_SELECT: &str = "SELECT d.id, d.owner_id, d.title, d.format, d.folder_id,
    d.created_at, d.updated_at,
    u.username, u.display_name, u.avatar_attachment_id, u.accent_color, d.schema_level
    FROM documents d JOIN users u ON u.id = d.owner_id";

fn row_to_document(row: DocRow) -> (Document, i64) {
    let (
        id,
        owner_id,
        title,
        format,
        folder_id,
        created_at,
        updated_at,
        username,
        display_name,
        avatar,
        accent,
        schema_level,
    ) = row;
    (
        Document {
            id,
            owner: perms::user_ref(UserId(owner_id), username, display_name, avatar, accent),
            title,
            format,
            folder_id,
            created_at,
            updated_at,
            schema_level,
        },
        owner_id,
    )
}

async fn fetch_document(state: &AppState, doc_id: i64) -> Result<(Document, i64), AppError> {
    let row: Option<DocRow> = sqlx::query_as(&format!(
        "{DOC_SELECT} WHERE d.id = ? AND d.deleted_at IS NULL"
    ))
    .bind(doc_id)
    .fetch_optional(&state.pool)
    .await?;
    row.map(row_to_document).ok_or_else(|| {
        AppError::new(
            StatusCode::NOT_FOUND,
            "no_such_document",
            "document not found",
        )
    })
}

/// The caller's access to a document whose owner is already known.
async fn shared_access(
    state: &AppState,
    doc_id: i64,
    owner_id: i64,
    user: UserId,
) -> Result<Option<Access>, AppError> {
    if owner_id == user.0 {
        return Ok(Some(Access::Owner));
    }
    let shares: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT subject_kind, subject_id, access FROM document_shares WHERE doc_id = ?",
    )
    .bind(doc_id)
    .fetch_all(&state.pool)
    .await?;
    let mut my_groups: Option<Vec<GroupId>> = None;
    let mut best: Option<Access> = None;
    for (kind, subject_id, access) in shares {
        let hit = match kind.as_str() {
            "user" => subject_id == user.0,
            "group" => {
                if my_groups.is_none() {
                    my_groups = Some(perms::user_groups(&state.pool, user).await?);
                }
                my_groups
                    .as_ref()
                    .expect("just set")
                    .iter()
                    .any(|g| g.0 == subject_id)
            }
            _ => false,
        };
        if hit {
            let a = if access == "write" {
                Access::Write
            } else {
                Access::Read
            };
            best = Some(best.map_or(a, |b| b.max(a)));
        }
    }
    Ok(best)
}

/// Room permission for `document:{id}` (see `ws::room_allowed`). Unknown
/// documents — and documents in Recently Deleted — simply read as "no".
pub async fn can_read(state: &AppState, doc_id: i64, user: UserId) -> Result<bool, AppError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT owner_id FROM documents WHERE id = ? AND deleted_at IS NULL")
            .bind(doc_id)
            .fetch_optional(&state.pool)
            .await?;
    let Some((owner_id,)) = row else {
        return Ok(false);
    };
    Ok(shared_access(state, doc_id, owner_id, user)
        .await?
        .is_some())
}

/// 404 for unknown documents, 403 without access (or with read-only access
/// when `need_write`). Returns the document and the caller's access.
async fn require_access(
    state: &AppState,
    doc_id: i64,
    user: UserId,
    need_write: bool,
) -> Result<(Document, Access), AppError> {
    let (doc, owner_id) = fetch_document(state, doc_id).await?;
    let Some(access) = shared_access(state, doc_id, owner_id, user).await? else {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            "not_allowed",
            "no access to this document",
        ));
    };
    if need_write && access < Access::Write {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            "read_only",
            "you have read-only access to this document",
        ));
    }
    Ok((doc, access))
}

fn require_owner(access: Access) -> Result<(), AppError> {
    if access == Access::Owner {
        Ok(())
    } else {
        Err(AppError::new(
            StatusCode::FORBIDDEN,
            "not_owner",
            "only the owner may do this",
        ))
    }
}

async fn fetch_user_ref(state: &AppState, user: UserId) -> Result<UserRef, AppError> {
    let (username, display_name, avatar, accent): (
        String,
        Option<String>,
        Option<i64>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT username, display_name, avatar_attachment_id, accent_color FROM users WHERE id = ?",
    )
    .bind(user.0)
    .fetch_one(&state.pool)
    .await?;
    Ok(perms::user_ref(
        user,
        username,
        display_name,
        avatar,
        accent,
    ))
}

fn doc_room(doc_id: i64) -> String {
    format!("document:{doc_id}")
}

/// Where a document's content updates are sent. Level-1 content goes to the
/// room every client joins; anything newer goes to `docv{level}:{id}`, which
/// only clients that understand that level ask for — an older client must
/// never receive content its editor would delete (it would keep those
/// deletions as unsent edits and push them once it's updated).
fn update_room(doc_id: i64, level: u32) -> String {
    if level <= 1 {
        doc_room(doc_id)
    } else {
        format!("docv{level}:{doc_id}")
    }
}

/// Query string of the content routes: the newest schema level the client
/// understands. Clients from before levels send nothing, which is level 1.
#[derive(Debug, Default, Deserialize)]
pub struct LevelParam {
    #[serde(default)]
    pub sl: Option<u32>,
}

impl LevelParam {
    fn level(&self) -> u32 {
        self.sl.unwrap_or(1).max(1)
    }
}

fn client_too_old() -> AppError {
    AppError::new(
        StatusCode::FORBIDDEN,
        "client_too_old",
        "This document uses formatting from a newer version of subScribe. Update the app to open it.",
    )
}

/// Refuse a client that doesn't understand the document's content.
fn require_level(doc: &Document, client: u32) -> Result<(), AppError> {
    if client < doc.schema_level {
        return Err(client_too_old());
    }
    Ok(())
}

/// A level this server may store, or 400.
fn storable_level(state: &AppState, level: u32) -> Result<u32, AppError> {
    if level > state.max_doc_schema {
        return Err(AppError::bad_request(
            "schema_unsupported",
            "This server doesn't support that document format yet. Update the server.",
        ));
    }
    Ok(level.max(1))
}

pub async fn capabilities(
    State(state): State<AppState>,
    _auth: AuthUser,
) -> Json<DocumentCapabilities> {
    Json(DocumentCapabilities {
        max_schema_level: state.max_doc_schema,
    })
}

/// Merge a compacted state (if any) and tail updates into one v1 update.
/// Malformed rows are skipped rather than poisoning the document.
fn merge_updates(state_blob: Option<&[u8]>, tail: &[Vec<u8>]) -> Vec<u8> {
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, ReadTxn, StateVector, Transact, Update};
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        if let Some(bytes) = state_blob {
            if let Ok(u) = Update::decode_v1(bytes) {
                let _ = txn.apply_update(u);
            }
        }
        for bytes in tail {
            if let Ok(u) = Update::decode_v1(bytes) {
                let _ = txn.apply_update(u);
            }
        }
    }
    let merged = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    merged
}

// ---------------------------------------------------------------- documents

pub async fn create_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateDocumentRequest>,
) -> Result<Json<Document>, AppError> {
    let title = req.title.trim();
    if title.is_empty() || title.len() > 200 {
        return Err(AppError::bad_request(
            "invalid_title",
            "title must be 1-200 characters",
        ));
    }
    let format = req.format.as_deref().unwrap_or("none");
    if !FORMATS.contains(&format) {
        return Err(AppError::bad_request("bad_format", "unknown format"));
    }

    let level = storable_level(&state, req.schema_level.unwrap_or(1))?;

    let now = now_millis();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO documents (owner_id, title, format, schema_level, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(auth.user_id.0)
    .bind(title)
    .bind(format)
    .bind(level)
    .bind(now)
    .bind(now)
    .fetch_one(&state.pool)
    .await?;
    let (doc, _) = fetch_document(&state, id).await?;
    list_changed(&state, auth.user_id);
    Ok(Json(doc))
}

/// `DOC_SELECT` columns plus the share's `access`.
type DocShareRow = (
    i64,
    i64,
    String,
    String,
    Option<i64>,
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
    u32,
    String,
);

const DOC_SHARE_SELECT: &str = "SELECT d.id, d.owner_id, d.title, d.format, d.folder_id,
    d.created_at, d.updated_at,
    u.username, u.display_name, u.avatar_attachment_id, u.accent_color, d.schema_level, s.access
    FROM documents d JOIN users u ON u.id = d.owner_id
    JOIN document_shares s ON s.doc_id = d.id";

fn share_row_split(r: DocShareRow) -> (DocRow, Access) {
    let access = if r.12 == "write" {
        Access::Write
    } else {
        Access::Read
    };
    (
        (r.0, r.1, r.2, r.3, r.4, r.5, r.6, r.7, r.8, r.9, r.10, r.11),
        access,
    )
}

#[derive(Debug, Deserialize)]
pub struct ListParams {
    /// Search text: matches the title or the document's content.
    #[serde(default)]
    pub q: Option<String>,
}

/// `LIKE` pattern for a user query, with `%`/`_`/`\` escaped (`ESCAPE '\'`).
fn like_pattern(q: &str) -> String {
    let mut escaped = String::with_capacity(q.len() + 2);
    for c in q.chars() {
        if c == '%' || c == '_' || c == '\\' {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    format!("%{escaped}%")
}

/// Title or text (never the editor JSON — "paragraph" mustn't match
/// everything).
const SEARCH_FILTER: &str =
    " AND (d.title LIKE ? ESCAPE '\\' OR COALESCE(d.search_text, '') LIKE ? ESCAPE '\\')";

pub async fn list_documents(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(params): Query<ListParams>,
) -> Result<Json<Vec<DocumentListItem>>, AppError> {
    let query = params.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
    let pattern = query.map(like_pattern);
    let filter = if pattern.is_some() { SEARCH_FILTER } else { "" };

    let mut best: std::collections::HashMap<i64, (Document, Access)> =
        std::collections::HashMap::new();
    let add = |row: DocRow,
               access: Access,
               best: &mut std::collections::HashMap<i64, (Document, Access)>| {
        let (doc, _) = row_to_document(row);
        match best.get(&doc.id) {
            Some((_, existing)) if *existing >= access => {}
            _ => {
                best.insert(doc.id, (doc, access));
            }
        }
    };

    let owned_sql = format!("{DOC_SELECT} WHERE d.owner_id = ? AND d.deleted_at IS NULL{filter}");
    let mut owned_q = sqlx::query_as::<_, DocRow>(&owned_sql).bind(auth.user_id.0);
    if let Some(p) = &pattern {
        owned_q = owned_q.bind(p).bind(p);
    }
    for row in owned_q.fetch_all(&state.pool).await? {
        add(row, Access::Owner, &mut best);
    }

    let user_sql = format!(
        "{DOC_SHARE_SELECT} WHERE s.subject_kind = 'user' AND s.subject_id = ? AND d.deleted_at IS NULL{filter}"
    );
    let mut user_q = sqlx::query_as::<_, DocShareRow>(&user_sql).bind(auth.user_id.0);
    if let Some(p) = &pattern {
        user_q = user_q.bind(p).bind(p);
    }
    for r in user_q.fetch_all(&state.pool).await? {
        let (row, access) = share_row_split(r);
        add(row, access, &mut best);
    }

    let groups = perms::user_groups(&state.pool, auth.user_id).await?;
    if !groups.is_empty() {
        let placeholders = vec!["?"; groups.len()].join(", ");
        let sql = format!(
            "{DOC_SHARE_SELECT} WHERE s.subject_kind = 'group' AND s.subject_id IN ({placeholders}) AND d.deleted_at IS NULL{filter}"
        );
        let mut q = sqlx::query_as::<_, DocShareRow>(&sql);
        for g in &groups {
            q = q.bind(g.0);
        }
        if let Some(p) = &pattern {
            q = q.bind(p).bind(p);
        }
        for r in q.fetch_all(&state.pool).await? {
            let (row, access) = share_row_split(r);
            add(row, access, &mut best);
        }
    }

    let mut items: Vec<DocumentListItem> = best
        .into_values()
        .map(|(document, access)| DocumentListItem {
            document,
            my_access: access.as_str().to_string(),
            word_count: 0,
            excerpt: String::new(),
            snippet: None,
            deleted_at: None,
            card: DocumentCard::default(),
            shared_with: Vec::new(),
        })
        .collect();
    items.sort_by_key(|i| std::cmp::Reverse(i.document.updated_at));
    attach_stats(&state, &mut items, query).await?;
    attach_share_names(&state, &mut items).await?;
    Ok(Json(items))
}

/// Who each of the caller's own documents is shared with, by name (a
/// group's name, a person's display name), so one document shared with
/// several groups says so on its card.
async fn attach_share_names(
    state: &AppState,
    items: &mut [DocumentListItem],
) -> Result<(), AppError> {
    let owned: Vec<i64> = items
        .iter()
        .filter(|i| i.my_access == Access::Owner.as_str())
        .map(|i| i.document.id)
        .collect();
    let mut names: HashMap<i64, Vec<String>> = HashMap::new();
    for chunk in owned.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT s.doc_id, COALESCE(g.name, u.display_name, u.username, '')
             FROM document_shares s
             LEFT JOIN groups g ON s.subject_kind = 'group' AND g.id = s.subject_id
             LEFT JOIN users u ON s.subject_kind = 'user' AND u.id = s.subject_id
             WHERE s.doc_id IN ({placeholders})
             ORDER BY s.subject_kind, s.created_at"
        );
        let mut q = sqlx::query_as::<_, (i64, String)>(&sql);
        for id in chunk {
            q = q.bind(id);
        }
        for (id, name) in q.fetch_all(&state.pool).await? {
            if !name.is_empty() {
                names.entry(id).or_default().push(name);
            }
        }
    }
    for item in items.iter_mut() {
        if let Some(list) = names.remove(&item.document.id) {
            item.shared_with = list;
        }
    }
    Ok(())
}

/// Fill in each item's word count and excerpt, and — for a search — a
/// snippet of the text around the match.
async fn attach_stats(
    state: &AppState,
    items: &mut [DocumentListItem],
    query: Option<&str>,
) -> Result<(), AppError> {
    type Stats = (i64, String, String, Option<String>, String);
    let mut stats: HashMap<i64, Stats> = HashMap::new();
    for chunk in items.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT id, word_count, excerpt, card_synopsis, card_cover, card_tags
             FROM documents WHERE id IN ({placeholders})"
        );
        let mut q = sqlx::query_as::<_, (i64, i64, String, String, Option<String>, String)>(&sql);
        for item in chunk {
            q = q.bind(item.document.id);
        }
        for (id, words, excerpt, synopsis, cover, tags) in q.fetch_all(&state.pool).await? {
            stats.insert(id, (words, excerpt, synopsis, cover, tags));
        }
    }
    for item in items.iter_mut() {
        if let Some((words, excerpt, synopsis, cover, tags)) = stats.remove(&item.document.id) {
            item.word_count = words;
            item.excerpt = excerpt;
            item.card = DocumentCard {
                synopsis,
                cover,
                tags: serde_json::from_str(&tags).unwrap_or_default(),
            };
        }
    }
    let Some(query) = query else {
        return Ok(());
    };
    for item in items.iter_mut().take(MAX_SNIPPETS) {
        let text: Option<(Option<String>,)> =
            sqlx::query_as("SELECT search_text FROM documents WHERE id = ?")
                .bind(item.document.id)
                .fetch_optional(&state.pool)
                .await?;
        if let Some((Some(text),)) = text {
            item.snippet = snippet(&text, query);
        }
    }
    Ok(())
}

#[derive(Debug, Default, Deserialize)]
pub struct DetailParams {
    /// Bulk reads (export, copy to device, duplicate, combine) aren't the
    /// user opening the document, so they don't log an "opened" entry.
    #[serde(default)]
    pub quiet: Option<u8>,
    /// See [`LevelParam`].
    #[serde(default)]
    pub sl: Option<u32>,
}

pub async fn document_detail(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Query(params): Query<DetailParams>,
) -> Result<Json<DocumentDetail>, AppError> {
    let (doc, access) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_level(&doc, params.sl.unwrap_or(1))?;
    let (ydoc_state, state_seq, last_seq): (Option<Vec<u8>>, i64, i64) =
        sqlx::query_as("SELECT ydoc_state, state_seq, last_seq FROM documents WHERE id = ?")
            .bind(doc_id)
            .fetch_one(&state.pool)
            .await?;
    let tail: Vec<(Vec<u8>,)> = sqlx::query_as(
        "SELECT update_data FROM document_updates WHERE doc_id = ? AND seq > ? ORDER BY seq",
    )
    .bind(doc_id)
    .bind(state_seq)
    .fetch_all(&state.pool)
    .await?;
    let tail: Vec<Vec<u8>> = tail.into_iter().map(|(b,)| b).collect();
    let merged = merge_updates(ydoc_state.as_deref(), &tail);
    let now = now_millis();
    let quiet = params.quiet.unwrap_or(0) != 0;
    let recent_open: Option<(i64,)> = if quiet {
        None
    } else {
        sqlx::query_as(
            "SELECT created_at FROM document_activity
             WHERE doc_id = ? AND actor_id = ? AND kind = 'opened'
             ORDER BY created_at DESC LIMIT 1",
        )
        .bind(doc_id)
        .bind(auth.user_id.0)
        .fetch_optional(&state.pool)
        .await?
    };
    if !quiet && recent_open.is_none_or(|(at,)| now - at >= 60_000) {
        insert_activity(
            &state,
            doc_id,
            auth.user_id,
            "opened",
            None,
            None,
            None,
            None,
        )
        .await?;
    }
    Ok(Json(DocumentDetail {
        document: doc,
        my_access: access.as_str().to_string(),
        state_b64: B64.encode(merged),
        seq: last_seq,
    }))
}

#[allow(clippy::too_many_arguments)] // mirrors the document_activity columns
async fn insert_activity(
    state: &AppState,
    doc_id: i64,
    actor: UserId,
    kind: &str,
    subject_kind: Option<&str>,
    subject_id: Option<i64>,
    subject_name: Option<&str>,
    detail: Option<&str>,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO document_activity
         (doc_id, kind, actor_id, subject_kind, subject_id, subject_name, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(doc_id)
    .bind(kind)
    .bind(actor.0)
    .bind(subject_kind)
    .bind(subject_id)
    .bind(subject_name)
    .bind(detail)
    .bind(now_millis())
    .execute(&state.pool)
    .await?;
    Ok(())
}

pub async fn update_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Json(req): Json<UpdateDocumentRequest>,
) -> Result<Json<Document>, AppError> {
    require_access(&state, doc_id, auth.user_id, true).await?;
    if let Some(title) = &req.title {
        let t = title.trim();
        if t.is_empty() || t.len() > 200 {
            return Err(AppError::bad_request(
                "invalid_title",
                "title must be 1-200 characters",
            ));
        }
    }
    if let Some(format) = &req.format {
        if !FORMATS.contains(&format.as_str()) {
            return Err(AppError::bad_request("bad_format", "unknown format"));
        }
    }
    sqlx::query(
        "UPDATE documents SET title = COALESCE(?, title), format = COALESCE(?, format),
         updated_at = ? WHERE id = ?",
    )
    .bind(req.title.as_deref().map(str::trim))
    .bind(req.format.as_deref())
    .bind(now_millis())
    .bind(doc_id)
    .execute(&state.pool)
    .await?;
    let (doc, _) = fetch_document(&state, doc_id).await?;
    state.ws.broadcast(
        &doc_room(doc_id),
        "document.meta",
        serde_json::to_value(&doc).expect("serializable"),
    );
    list_changed(&state, doc.owner.id);
    Ok(Json(doc))
}

/// Move a document to Recently Deleted (owner only). Everyone loses access at
/// once — open editors close — and the owner can restore it for 30 days.
pub async fn delete_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<StatusCode, AppError> {
    let (_, access) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_owner(access)?;
    sqlx::query("UPDATE documents SET deleted_at = ? WHERE id = ?")
        .bind(now_millis())
        .bind(doc_id)
        .execute(&state.pool)
        .await?;
    state.ws.broadcast(
        &doc_room(doc_id),
        "document.deleted",
        serde_json::json!({ "doc_id": doc_id }),
    );
    list_changed(&state, auth.user_id);
    Ok(StatusCode::NO_CONTENT)
}

/// Tell the owner's other devices their document list changed.
fn list_changed(state: &AppState, owner: UserId) {
    state.ws.broadcast(
        &format!("user:{}", owner.0),
        "document.listchanged",
        serde_json::json!({}),
    );
}

// ------------------------------------------------------------ cards

const CARD_SYNOPSIS_MAX: usize = 600;
const CARD_TAGS_MAX: usize = 12;
const CARD_TAG_MAX: usize = 40;
const CARD_MEDIA_MAX: usize = 64;
const ATTACHMENT_ADDRESS: &str = "writform-att://attachment/";

/// `writform-att://attachment/N` gives N.
fn attachment_number(address: &str) -> Option<i64> {
    let n = address.strip_prefix(ATTACHMENT_ADDRESS)?;
    if n.is_empty() || n.len() > 18 || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    n.parse().ok()
}

/// `front <w>x<h> <address>` or `wrap …`, with the address one of this
/// server's pictures.
fn clean_cover(cover: &str) -> Option<String> {
    let mut parts = cover.split(' ');
    let (kind, size, address) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !matches!(kind, "front" | "wrap") {
        return None;
    }
    let (w, h) = size.split_once('x')?;
    let side = |v: &str| -> Option<u32> {
        if v.is_empty() || v.len() > 5 || !v.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        v.parse().ok().filter(|n| *n > 0)
    };
    let (w, h) = (side(w)?, side(h)?);
    let n = attachment_number(address)?;
    Some(format!("{kind} {w}x{h} {ATTACHMENT_ADDRESS}{n}"))
}

fn cut_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// A card as the server keeps it: the synopsis and tags cut to size, a
/// cover refused unless it is one of this server's pictures.
fn clean_card(card: DocumentCard) -> Result<DocumentCard, AppError> {
    let synopsis = cut_chars(card.synopsis.trim(), CARD_SYNOPSIS_MAX)
        .trim_end()
        .to_string();
    let cover = match card
        .cover
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        None => None,
        Some(c) => Some(clean_cover(c).ok_or_else(|| {
            AppError::bad_request("bad_cover", "the cover must be a picture on this server")
        })?),
    };
    let mut tags: Vec<String> = Vec::new();
    for tag in card.tags {
        let tag = cut_chars(tag.trim(), CARD_TAG_MAX).trim().to_string();
        let lower = tag.to_lowercase();
        if tag.is_empty() || tags.iter().any(|t| t.to_lowercase() == lower) {
            continue;
        }
        tags.push(tag);
        if tags.len() == CARD_TAGS_MAX {
            break;
        }
    }
    Ok(DocumentCard {
        synopsis,
        cover,
        tags,
    })
}

/// The server pictures a document's settings name, as the attachment check
/// looks for them (`writform-att://attachment/N"`, the quote keeping 5 from
/// matching 55).
fn media_list<'a>(addresses: impl Iterator<Item = &'a str>) -> String {
    let mut seen: Vec<i64> = Vec::new();
    for address in addresses {
        if let Some(n) = attachment_number(address.trim()) {
            if !seen.contains(&n) {
                seen.push(n);
            }
        }
        if seen.len() == CARD_MEDIA_MAX {
            break;
        }
    }
    seen.iter()
        .map(|n| format!("{ATTACHMENT_ADDRESS}{n}\""))
        .collect::<Vec<_>>()
        .join(" ")
}

/// `PUT /documents/{id}/card`: an editor of the document says what its card
/// shows. Tells the owner and everyone it is shared with when that changed.
pub async fn set_card(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Json(req): Json<SetDocumentCardRequest>,
) -> Result<Json<DocumentCard>, AppError> {
    let (doc, _) = require_access(&state, doc_id, auth.user_id, true).await?;
    let card = clean_card(req.card)?;
    let cover_address = card
        .cover
        .as_deref()
        .and_then(|c| c.rsplit(' ').next())
        .map(str::to_string);
    let media = media_list(
        cover_address
            .iter()
            .map(String::as_str)
            .chain(req.media.iter().map(String::as_str)),
    );
    let tags = serde_json::to_string(&card.tags).map_err(AppError::internal)?;
    let before: (String, Option<String>, String, String) = sqlx::query_as(
        "SELECT card_synopsis, card_cover, card_tags, map_media FROM documents WHERE id = ?",
    )
    .bind(doc_id)
    .fetch_one(&state.pool)
    .await?;
    let shown_changed = before.0 != card.synopsis || before.1 != card.cover || before.2 != tags;
    if !shown_changed && before.3 == media {
        return Ok(Json(card));
    }
    sqlx::query(
        "UPDATE documents SET card_synopsis = ?, card_cover = ?, card_tags = ?, map_media = ?
         WHERE id = ?",
    )
    .bind(&card.synopsis)
    .bind(&card.cover)
    .bind(&tags)
    .bind(&media)
    .bind(doc_id)
    .execute(&state.pool)
    .await?;
    if shown_changed {
        let event = serde_json::to_value(DocumentCardChanged {
            document_id: doc_id,
            card: card.clone(),
        })
        .expect("serializable");
        state.ws.broadcast(
            &format!("user:{}", doc.owner.id.0),
            "document.card",
            event.clone(),
        );
        let shares: Vec<(String, i64)> =
            sqlx::query_as("SELECT subject_kind, subject_id FROM document_shares WHERE doc_id = ?")
                .bind(doc_id)
                .fetch_all(&state.pool)
                .await?;
        for (kind, id) in shares {
            let room = if kind == "user" {
                format!("user:{id}")
            } else {
                format!("group:{id}")
            };
            state.ws.broadcast(&room, "document.card", event.clone());
        }
    }
    Ok(Json(card))
}

/// Tell the owner's other devices their folders changed.
fn folders_changed(state: &AppState, owner: UserId) {
    state.ws.broadcast(
        &format!("user:{}", owner.0),
        "document.folders",
        serde_json::json!({}),
    );
}

// ------------------------------------------------------------ recently deleted

/// The caller's own documents in Recently Deleted, most recent first.
pub async fn list_trash(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<DocumentListItem>>, AppError> {
    let rows: Vec<(i64, i64, String)> = sqlx::query_as(
        "SELECT id, deleted_at, excerpt FROM documents
         WHERE owner_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC",
    )
    .bind(auth.user_id.0)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for (id, deleted_at, _) in rows {
        let row: DocRow = sqlx::query_as(&format!("{DOC_SELECT} WHERE d.id = ?"))
            .bind(id)
            .fetch_one(&state.pool)
            .await?;
        let (document, _) = row_to_document(row);
        items.push(DocumentListItem {
            document,
            my_access: Access::Owner.as_str().to_string(),
            word_count: 0,
            excerpt: String::new(),
            snippet: None,
            deleted_at: Some(deleted_at),
            card: DocumentCard::default(),
            shared_with: Vec::new(),
        });
    }
    attach_stats(&state, &mut items, None).await?;
    Ok(Json(items))
}

/// One of the caller's documents in Recently Deleted (404 otherwise, for
/// anyone — a deleted document's existence isn't shared).
async fn require_trashed(state: &AppState, doc_id: i64, user: UserId) -> Result<(), AppError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT owner_id FROM documents WHERE id = ? AND deleted_at IS NOT NULL")
            .bind(doc_id)
            .fetch_optional(&state.pool)
            .await?;
    match row {
        Some((owner,)) if owner == user.0 => Ok(()),
        _ => Err(AppError::new(
            StatusCode::NOT_FOUND,
            "no_such_document",
            "document not found in Recently Deleted",
        )),
    }
}

pub async fn restore_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<Json<Document>, AppError> {
    require_trashed(&state, doc_id, auth.user_id).await?;
    sqlx::query("UPDATE documents SET deleted_at = NULL WHERE id = ?")
        .bind(doc_id)
        .execute(&state.pool)
        .await?;
    let (doc, _) = fetch_document(&state, doc_id).await?;
    list_changed(&state, auth.user_id);
    Ok(Json(doc))
}

/// Delete one document from Recently Deleted for good.
pub async fn purge_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<StatusCode, AppError> {
    require_trashed(&state, doc_id, auth.user_id).await?;
    sqlx::query("DELETE FROM documents WHERE id = ?")
        .bind(doc_id)
        .execute(&state.pool)
        .await?;
    list_changed(&state, auth.user_id);
    Ok(StatusCode::NO_CONTENT)
}

/// Empty the caller's Recently Deleted.
pub async fn empty_trash(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<StatusCode, AppError> {
    sqlx::query("DELETE FROM documents WHERE owner_id = ? AND deleted_at IS NOT NULL")
        .bind(auth.user_id.0)
        .execute(&state.pool)
        .await?;
    list_changed(&state, auth.user_id);
    Ok(StatusCode::NO_CONTENT)
}

/// Delete documents that have sat in Recently Deleted past the retention
/// period. Returns how many went.
pub async fn purge_expired(pool: &sqlx::SqlitePool, now: i64) -> Result<u64, sqlx::Error> {
    let done = sqlx::query("DELETE FROM documents WHERE deleted_at IS NOT NULL AND deleted_at < ?")
        .bind(now - TRASH_RETENTION_MS)
        .execute(pool)
        .await?;
    Ok(done.rows_affected())
}

/// Compute text, word count and excerpt for documents saved before they
/// existed (one batch at a time). Returns how many were filled in.
pub async fn backfill_stats(pool: &sqlx::SqlitePool) -> Result<u64, sqlx::Error> {
    let mut done = 0;
    loop {
        let batch: Vec<(i64, String)> = sqlx::query_as(
            "SELECT id, content_json FROM documents
             WHERE search_text IS NULL AND content_json IS NOT NULL LIMIT 50",
        )
        .fetch_all(pool)
        .await?;
        if batch.is_empty() {
            return Ok(done);
        }
        for (id, json) in batch {
            let parsed = serde_json::from_str::<serde_json::Value>(&json).unwrap_or_default();
            let stats = DocStats::of(&parsed);
            sqlx::query(
                "UPDATE documents SET search_text = ?, word_count = ?, excerpt = ? WHERE id = ?",
            )
            .bind(&stats.text)
            .bind(stats.words)
            .bind(&stats.excerpt)
            .bind(id)
            .execute(pool)
            .await?;
            done += 1;
        }
    }
}

/// Background upkeep for documents: fill in the text of older documents,
/// then purge expired trash now and every few hours.
pub fn start_maintenance(state: &AppState) {
    let pool = state.pool.clone();
    tokio::spawn(async move {
        match backfill_stats(&pool).await {
            Ok(0) => {}
            Ok(n) => tracing::info!("documents: indexed the text of {n} older documents"),
            Err(e) => tracing::warn!("documents: text backfill failed: {e}"),
        }
        loop {
            match purge_expired(&pool, now_millis()).await {
                Ok(0) => {}
                Ok(n) => tracing::info!("documents: purged {n} from Recently Deleted"),
                Err(e) => tracing::warn!("documents: trash purge failed: {e}"),
            }
            tokio::time::sleep(PURGE_EVERY).await;
        }
    });
}

// ------------------------------------------------------------ text & stats

/// A document's plain text (blocks on their own lines), word count, and
/// opening words — from its TipTap JSON.
pub struct DocStats {
    pub text: String,
    pub words: i64,
    pub excerpt: String,
}

impl DocStats {
    pub fn of(doc: &serde_json::Value) -> DocStats {
        let mut text = String::new();
        let mut excerpt_source: Option<String> = None;
        let mut first_any: Option<String> = None;
        if let Some(blocks) = doc.get("content").and_then(|c| c.as_array()) {
            for block in blocks {
                let mut line = String::new();
                collect_text(block, &mut line);
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if first_any.is_none() {
                    first_any = Some(trimmed.to_string());
                }
                if excerpt_source.is_none() && !is_heading(block) {
                    excerpt_source = Some(trimmed.to_string());
                }
                text.push_str(trimmed);
                text.push('\n');
            }
        }
        let words = text.split_whitespace().count() as i64;
        let excerpt = excerpt_source
            .or(first_any)
            .map(|s| shorten(&s, EXCERPT_CHARS))
            .unwrap_or_default();
        DocStats {
            text,
            words,
            excerpt,
        }
    }
}

fn collect_text(node: &serde_json::Value, out: &mut String) {
    match node.get("type").and_then(|t| t.as_str()) {
        Some("text") => {
            if let Some(t) = node.get("text").and_then(|t| t.as_str()) {
                out.push_str(t);
            }
        }
        Some("hardBreak") => out.push(' '),
        _ => {
            if let Some(children) = node.get("content").and_then(|c| c.as_array()) {
                for (i, child) in children.iter().enumerate() {
                    // Nested blocks (list items, quote paragraphs) read as
                    // separate sentences, not one run-on word.
                    if i > 0 && child.get("content").is_some() && !out.ends_with(' ') {
                        out.push(' ');
                    }
                    collect_text(child, out);
                }
            }
        }
    }
}

/// Headings don't make good excerpts ("Chapter One").
fn is_heading(block: &serde_json::Value) -> bool {
    if block.get("type").and_then(|t| t.as_str()) == Some("heading") {
        return true;
    }
    let element = block
        .get("attrs")
        .and_then(|a| a.get("element"))
        .and_then(|e| e.as_str())
        .unwrap_or("");
    element.contains("heading")
        || matches!(
            element,
            "chapter_subtitle" | "stanza_title" | "character" | "transition"
        )
}

/// Up to `max` characters, cut at a word boundary, with an ellipsis.
fn shorten(text: &str, max: usize) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max {
        return collapsed;
    }
    let cut: String = collapsed.chars().take(max).collect();
    let at = cut.rfind(' ').filter(|&i| i > max / 2).unwrap_or(cut.len());
    format!(
        "{}…",
        cut[..at].trim_end_matches(|c: char| c.is_ascii_punctuation() || c == ' ')
    )
}

/// The text around the first case-insensitive match of `query`, or None.
pub fn snippet(text: &str, query: &str) -> Option<String> {
    let needle: Vec<char> = query.chars().flat_map(char::to_lowercase).collect();
    if needle.is_empty() {
        return None;
    }
    let hay: Vec<char> = text.chars().collect();
    let lower: Vec<char> = hay
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let at = (0..lower.len().saturating_sub(needle.len() - 1))
        .find(|&i| lower[i..i + needle.len()] == needle[..])?;
    let start = at.saturating_sub(SNIPPET_CONTEXT);
    let end = (at + needle.len() + SNIPPET_CONTEXT).min(hay.len());
    let mut s: String = hay[start..end].iter().collect();
    // Cut back to whole words at either end.
    if start > 0 {
        if let Some(i) = s.find(char::is_whitespace) {
            s = s[i..].to_string();
        }
    }
    if end < hay.len() {
        if let Some(i) = s.rfind(char::is_whitespace) {
            s.truncate(i);
        }
    }
    let body = s.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        body,
        if end < hay.len() { "…" } else { "" }
    ))
}

// ------------------------------------------------------------------ updates

pub async fn append_update(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Query(level): Query<LevelParam>,
    Json(req): Json<AppendUpdateRequest>,
) -> Result<Json<AppendUpdateResponse>, AppError> {
    let (doc, _) = require_access(&state, doc_id, auth.user_id, true).await?;
    let client = level.level();
    require_level(&doc, client)?;
    // The level this update's content needs: never above what the sender
    // itself understands, or what this server may store.
    let wanted = storable_level(&state, req.schema_level.unwrap_or(1))?;
    if wanted > client {
        return Err(AppError::bad_request(
            "schema_unsupported",
            "an update can't need a newer format than its sender understands",
        ));
    }
    let bytes = B64
        .decode(&req.update_b64)
        .map_err(|_| AppError::bad_request("bad_update", "update is not valid base64"))?;
    if bytes.is_empty() {
        return Err(AppError::bad_request("bad_update", "update is empty"));
    }
    if bytes.len() > MAX_UPDATE_BYTES {
        return Err(AppError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "update_too_large",
            "update exceeds 4 MB",
        ));
    }
    {
        use yrs::updates::decoder::Decode;
        if yrs::Update::decode_v1(&bytes).is_err() {
            return Err(AppError::bad_request(
                "bad_update",
                "update is not a valid yjs v1 update",
            ));
        }
    }

    let now = now_millis();
    // last_seq is the atomic per-document sequence source. The same
    // statement raises the document's level and re-checks the sender's —
    // someone else may have raised it since the check above.
    let row: Option<(i64, u32)> = sqlx::query_as(
        "UPDATE documents
         SET last_seq = last_seq + 1, schema_level = MAX(schema_level, ?), updated_at = ?
         WHERE id = ? AND schema_level <= ?
         RETURNING last_seq, schema_level",
    )
    .bind(wanted)
    .bind(now)
    .bind(doc_id)
    .bind(client)
    .fetch_optional(&state.pool)
    .await?;
    let Some((seq, doc_level)) = row else {
        return Err(client_too_old());
    };
    sqlx::query(
        "INSERT INTO document_updates (doc_id, seq, update_data, author_id, created_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(doc_id)
    .bind(seq)
    .bind(&bytes)
    .bind(auth.user_id.0)
    .bind(now)
    .execute(&state.pool)
    .await?;

    let room = update_room(doc_id, doc_level);
    if doc_level > doc.schema_level {
        // The document just outgrew some of the clients that have it open.
        // They get a "deleted" (which every release closes the editor on)
        // instead of the update, tagged so newer clients can tell why.
        state.ws.broadcast_excluding(
            &doc_room(doc_id),
            &room,
            "document.deleted",
            serde_json::json!({ "doc_id": doc_id, "outdated": doc_level }),
        );
        let (raised, _) = fetch_document(&state, doc_id).await?;
        state.ws.broadcast(
            &doc_room(doc_id),
            "document.meta",
            serde_json::to_value(&raised).expect("serializable"),
        );
        list_changed(&state, doc.owner.id);
    }
    state.ws.broadcast(
        &room,
        "document.update",
        serde_json::json!({
            "doc_id": doc_id,
            "seq": seq,
            "update_b64": req.update_b64,
            "author": auth.user_id.0,
        }),
    );

    maybe_compact(&state, doc_id).await?;
    Ok(Json(AppendUpdateResponse {
        seq,
        schema_level: doc_level,
    }))
}

/// Fold the update tail into `ydoc_state` once it grows past COMPACT_AFTER,
/// keeping KEEP_TAIL rows for catch-up.
async fn maybe_compact(state: &AppState, doc_id: i64) -> Result<(), AppError> {
    let (ydoc_state, state_seq, last_seq): (Option<Vec<u8>>, i64, i64) =
        sqlx::query_as("SELECT ydoc_state, state_seq, last_seq FROM documents WHERE id = ?")
            .bind(doc_id)
            .fetch_one(&state.pool)
            .await?;
    if last_seq - state_seq < COMPACT_AFTER {
        let tail_bytes: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(LENGTH(update_data)), 0) FROM document_updates
             WHERE doc_id = ? AND seq > ?",
        )
        .bind(doc_id)
        .bind(state_seq)
        .fetch_one(&state.pool)
        .await?;
        if tail_bytes < COMPACT_AFTER_BYTES {
            return Ok(());
        }
    }
    let tail: Vec<(i64, Vec<u8>)> = sqlx::query_as(
        "SELECT seq, update_data FROM document_updates WHERE doc_id = ? AND seq > ? ORDER BY seq",
    )
    .bind(doc_id)
    .bind(state_seq)
    .fetch_all(&state.pool)
    .await?;
    // Merge exactly what we read; appends racing past us stay in the tail.
    let merged_through = tail.iter().map(|(s, _)| *s).max().unwrap_or(state_seq);
    let updates: Vec<Vec<u8>> = tail.into_iter().map(|(_, b)| b).collect();
    let merged = merge_updates(ydoc_state.as_deref(), &updates);
    sqlx::query("UPDATE documents SET ydoc_state = ?, state_seq = ? WHERE id = ?")
        .bind(&merged)
        .bind(merged_through)
        .bind(doc_id)
        .execute(&state.pool)
        .await?;
    // Keep at most KEEP_TAIL rows below the merge point, and no more than
    // KEEP_TAIL_BYTES of them: walk back from the newest kept row.
    let kept: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT seq, LENGTH(update_data) FROM document_updates
         WHERE doc_id = ? AND seq > ? AND seq <= ? ORDER BY seq DESC",
    )
    .bind(doc_id)
    .bind(merged_through - KEEP_TAIL)
    .bind(merged_through)
    .fetch_all(&state.pool)
    .await?;
    let mut cutoff = merged_through - KEEP_TAIL;
    let mut total = 0i64;
    for (seq, len) in kept {
        total += len;
        if total > KEEP_TAIL_BYTES {
            cutoff = seq;
            break;
        }
    }
    sqlx::query("DELETE FROM document_updates WHERE doc_id = ? AND seq <= ?")
        .bind(doc_id)
        .bind(cutoff)
        .execute(&state.pool)
        .await?;
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct SinceParam {
    #[serde(default)]
    pub since: i64,
    /// See [`LevelParam`].
    #[serde(default)]
    pub sl: Option<u32>,
}

pub async fn get_updates(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Query(params): Query<SinceParam>,
) -> Result<Json<DocumentUpdateBatch>, AppError> {
    let (doc, _) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_level(&doc, params.sl.unwrap_or(1))?;
    let (_, last_seq): (i64, i64) =
        sqlx::query_as("SELECT state_seq, last_seq FROM documents WHERE id = ?")
            .bind(doc_id)
            .fetch_one(&state.pool)
            .await?;
    // A tail bigger than a full reload isn't worth replaying (and would make
    // one enormous response): send the client to the merged state instead.
    let tail_bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(LENGTH(update_data)), 0) FROM document_updates
         WHERE doc_id = ? AND seq > ?",
    )
    .bind(doc_id)
    .bind(params.since)
    .fetch_one(&state.pool)
    .await?;
    if tail_bytes > MAX_CATCHUP_BYTES {
        return Ok(Json(DocumentUpdateBatch {
            updates: vec![],
            truncated: true,
        }));
    }
    let rows: Vec<(i64, Vec<u8>)> = sqlx::query_as(
        "SELECT seq, update_data FROM document_updates WHERE doc_id = ? AND seq > ? ORDER BY seq",
    )
    .bind(doc_id)
    .bind(params.since)
    .fetch_all(&state.pool)
    .await?;
    // The tail must be contiguous from since+1; compaction may have pruned it.
    let truncated = match rows.first() {
        Some((first, _)) => *first != params.since + 1,
        None => params.since < last_seq,
    };
    let updates = if truncated {
        vec![]
    } else {
        rows.into_iter()
            .map(|(seq, bytes)| DocumentUpdateRow {
                seq,
                update_b64: B64.encode(bytes),
            })
            .collect()
    };
    Ok(Json(DocumentUpdateBatch { updates, truncated }))
}

pub async fn awareness(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Json(req): Json<AwarenessRequest>,
) -> Result<StatusCode, AppError> {
    require_access(&state, doc_id, auth.user_id, false).await?;
    if req.data_b64.len() > MAX_AWARENESS_BYTES * 4 / 3 + 8 {
        return Err(AppError::bad_request(
            "too_large",
            "awareness payload too large",
        ));
    }
    state.ws.broadcast(
        &doc_room(doc_id),
        "document.awareness",
        serde_json::json!({
            "doc_id": doc_id,
            "data_b64": req.data_b64,
            "author": auth.user_id.0,
        }),
    );
    Ok(StatusCode::NO_CONTENT)
}

// ----------------------------------------------------------------- versions

const VERSION_SELECT: &str = "SELECT v.id, v.doc_id, v.kind, v.name,
    v.changed_blocks, v.added_words, v.removed_words, v.created_at,
    u.id, u.username, u.display_name, u.avatar_attachment_id, u.accent_color
    FROM document_versions v JOIN users u ON u.id = v.created_by";

type VersionRow = (
    i64,
    i64,
    String,
    Option<String>,
    i64,
    i64,
    i64,
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
);

fn row_to_version(row: VersionRow) -> DocumentVersionMeta {
    let (
        id,
        doc_id,
        kind,
        name,
        changed_blocks,
        added_words,
        removed_words,
        created_at,
        uid,
        username,
        display_name,
        avatar,
        accent,
    ) = row;
    DocumentVersionMeta {
        id,
        doc_id,
        kind,
        name,
        changed_blocks,
        added_words,
        removed_words,
        created_by: perms::user_ref(UserId(uid), username, display_name, avatar, accent),
        created_at,
    }
}

fn node_text(value: &serde_json::Value, out: &mut String) {
    if let Some(text) = value.get("text").and_then(|v| v.as_str()) {
        out.push_str(text);
    }
    if let Some(children) = value.get("content").and_then(|v| v.as_array()) {
        for child in children {
            node_text(child, out);
        }
    }
}

fn snapshot_blocks(raw: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    value
        .get("content")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .map(|node| {
            let mut text = String::new();
            node_text(node, &mut text);
            text
        })
        .collect()
}

fn change_stats(previous: Option<&str>, current: &str) -> (i64, i64, i64) {
    let old = previous.map(snapshot_blocks).unwrap_or_default();
    let new = snapshot_blocks(current);
    let mut old_positions: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut new_positions: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, block) in old.iter().enumerate() {
        old_positions.entry(block).or_default().push(index);
    }
    for (index, block) in new.iter().enumerate() {
        new_positions.entry(block).or_default().push(index);
    }

    let mut changed = 0_i64;
    let mut added = 0_i64;
    let mut removed = 0_i64;
    let mut old_index = 0;
    let mut new_index = 0;
    while old_index < old.len() && new_index < new.len() {
        if old[old_index] == new[new_index] {
            old_index += 1;
            new_index += 1;
            continue;
        }

        let inserted_until = next_position(&new_positions, &old[old_index], new_index + 1);
        let deleted_until = next_position(&old_positions, &new[new_index], old_index + 1);
        let prefer_insert = match (inserted_until, deleted_until) {
            (Some(inserted), Some(deleted)) => inserted - new_index <= deleted - old_index,
            (Some(_), None) => true,
            _ => false,
        };

        if prefer_insert {
            let inserted_until = inserted_until.expect("insert position exists");
            for block in &new[new_index..inserted_until] {
                changed += 1;
                added += block.split_whitespace().count() as i64;
            }
            new_index = inserted_until;
        } else if let Some(deleted_until) = deleted_until {
            for block in &old[old_index..deleted_until] {
                changed += 1;
                removed += block.split_whitespace().count() as i64;
            }
            old_index = deleted_until;
        } else {
            changed += 1;
            added += new[new_index].split_whitespace().count() as i64;
            removed += old[old_index].split_whitespace().count() as i64;
            old_index += 1;
            new_index += 1;
        }
    }
    for block in &old[old_index..] {
        changed += 1;
        removed += block.split_whitespace().count() as i64;
    }
    for block in &new[new_index..] {
        changed += 1;
        added += block.split_whitespace().count() as i64;
    }
    (changed, added, removed)
}

fn next_position(positions: &HashMap<&str, Vec<usize>>, block: &str, from: usize) -> Option<usize> {
    let matches = positions.get(block)?;
    let index = matches.partition_point(|position| *position < from);
    matches.get(index).copied()
}

pub async fn snapshot(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Query(level): Query<LevelParam>,
    Json(req): Json<SnapshotRequest>,
) -> Result<Json<Option<DocumentVersionMeta>>, AppError> {
    let (doc, _) = require_access(&state, doc_id, auth.user_id, true).await?;
    // A client that can't read the content would save a mangled revision.
    require_level(&doc, level.level())?;
    if req.doc_json.is_empty() || req.doc_json.len() > MAX_SNAPSHOT_BYTES {
        return Err(AppError::bad_request(
            "bad_snapshot",
            "snapshot must be 1 byte to 4 MB",
        ));
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&req.doc_json) else {
        return Err(AppError::bad_request("bad_snapshot", "not valid JSON"));
    };
    let name = match &req.name {
        Some(n) => {
            let n = n.trim();
            if n.is_empty() || n.len() > 120 {
                return Err(AppError::bad_request(
                    "invalid_name",
                    "version name must be 1-120 characters",
                ));
            }
            Some(n.to_string())
        }
        None => None,
    };
    let kind = req
        .kind
        .as_deref()
        .unwrap_or(if name.is_some() { "named" } else { "auto" });
    if !matches!(kind, "auto" | "named" | "draft") || (kind == "draft" && name.is_none()) {
        return Err(AppError::bad_request(
            "invalid_kind",
            "snapshot kind must be auto, named, or a named draft",
        ));
    }

    let now = now_millis();
    // The latest snapshot always refreshes the list's text, count and excerpt.
    let stats = DocStats::of(&parsed);
    sqlx::query(
        "UPDATE documents SET content_json = ?, search_text = ?, word_count = ?, excerpt = ?,
         updated_at = ? WHERE id = ?",
    )
    .bind(&req.doc_json)
    .bind(&stats.text)
    .bind(stats.words)
    .bind(&stats.excerpt)
    .bind(now)
    .bind(doc_id)
    .execute(&state.pool)
    .await?;

    let hash = hex::encode(Sha256::digest(req.doc_json.as_bytes()));
    if kind == "auto" {
        // Auto snapshots: at most one per interval, skip unchanged content.
        let newest: Option<(String, i64)> = sqlx::query_as(
            "SELECT content_hash, created_at FROM document_versions
             WHERE doc_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .bind(doc_id)
        .fetch_optional(&state.pool)
        .await?;
        if let Some((newest_hash, newest_at)) = newest {
            if newest_hash == hash || now - newest_at < AUTO_SNAPSHOT_INTERVAL_MS {
                return Ok(Json(None));
            }
        }
    }

    let previous: Option<(String,)> = sqlx::query_as(
        "SELECT doc_json FROM document_versions WHERE doc_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(doc_id)
    .fetch_optional(&state.pool)
    .await?;
    let (changed_blocks, added_words, removed_words) = change_stats(
        previous.as_ref().map(|(json,)| json.as_str()),
        &req.doc_json,
    );
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO document_versions
         (doc_id, kind, name, doc_json, content_hash, changed_blocks, added_words, removed_words, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(doc_id)
    .bind(kind)
    .bind(&name)
    .bind(&req.doc_json)
    .bind(&hash)
    .bind(changed_blocks)
    .bind(added_words)
    .bind(removed_words)
    .bind(auth.user_id.0)
    .bind(now)
    .fetch_one(&state.pool)
    .await?;
    if kind == "auto" {
        sqlx::query(
            "DELETE FROM document_versions
             WHERE doc_id = ? AND kind = 'auto' AND id NOT IN (
                 SELECT id FROM document_versions
                 WHERE doc_id = ? AND kind = 'auto'
                 ORDER BY created_at DESC, id DESC LIMIT ?
             )",
        )
        .bind(doc_id)
        .bind(doc_id)
        .bind(MAX_AUTO_VERSIONS)
        .execute(&state.pool)
        .await?;
    }

    let row: VersionRow = sqlx::query_as(&format!("{VERSION_SELECT} WHERE v.id = ?"))
        .bind(id)
        .fetch_one(&state.pool)
        .await?;
    let meta = row_to_version(row);
    if kind == "draft" {
        insert_activity(
            &state,
            doc_id,
            auth.user_id,
            "draft_saved",
            None,
            None,
            name.as_deref(),
            None,
        )
        .await?;
    }
    state.ws.broadcast(
        &doc_room(doc_id),
        "document.version",
        serde_json::to_value(&meta).expect("serializable"),
    );
    Ok(Json(Some(meta)))
}

pub async fn list_versions(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<Json<Vec<DocumentVersionMeta>>, AppError> {
    require_access(&state, doc_id, auth.user_id, false).await?;
    let rows: Vec<VersionRow> = sqlx::query_as(&format!(
        "{VERSION_SELECT} WHERE v.doc_id = ? ORDER BY v.created_at DESC, v.id DESC"
    ))
    .bind(doc_id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(rows.into_iter().map(row_to_version).collect()))
}

pub async fn get_version(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((doc_id, version_id)): Path<(i64, i64)>,
) -> Result<Json<DocumentVersion>, AppError> {
    require_access(&state, doc_id, auth.user_id, false).await?;
    let row: Option<VersionRow> =
        sqlx::query_as(&format!("{VERSION_SELECT} WHERE v.id = ? AND v.doc_id = ?"))
            .bind(version_id)
            .bind(doc_id)
            .fetch_optional(&state.pool)
            .await?;
    let Some(row) = row else {
        return Err(AppError::new(
            StatusCode::NOT_FOUND,
            "no_such_version",
            "version not found",
        ));
    };
    let (doc_json,): (String,) =
        sqlx::query_as("SELECT doc_json FROM document_versions WHERE id = ?")
            .bind(version_id)
            .fetch_one(&state.pool)
            .await?;
    Ok(Json(DocumentVersion {
        meta: row_to_version(row),
        doc_json,
    }))
}

const ACTIVITY_SELECT: &str = "SELECT a.id, a.doc_id, a.kind, a.subject_kind,
    a.subject_id, a.subject_name, a.detail, a.created_at,
    u.id, u.username, u.display_name, u.avatar_attachment_id, u.accent_color
    FROM document_activity a JOIN users u ON u.id = a.actor_id";

type ActivityRow = (
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
    Option<String>,
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
);

fn row_to_activity(row: ActivityRow) -> DocumentActivity {
    let (
        id,
        doc_id,
        kind,
        subject_kind,
        subject_id,
        subject_name,
        detail,
        created_at,
        uid,
        username,
        display_name,
        avatar,
        accent,
    ) = row;
    DocumentActivity {
        id,
        doc_id,
        kind,
        actor: perms::user_ref(UserId(uid), username, display_name, avatar, accent),
        subject_kind,
        subject_id,
        subject_name,
        detail,
        created_at,
    }
}

pub async fn list_activity(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<Json<Vec<DocumentActivity>>, AppError> {
    require_access(&state, doc_id, auth.user_id, false).await?;
    let rows: Vec<ActivityRow> = sqlx::query_as(&format!(
        "{ACTIVITY_SELECT} WHERE a.doc_id = ? ORDER BY a.created_at DESC, a.id DESC LIMIT 250"
    ))
    .bind(doc_id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(rows.into_iter().map(row_to_activity).collect()))
}

// ------------------------------------------------------------------- shares

async fn subject_name(state: &AppState, kind: &str, id: i64) -> Result<String, AppError> {
    let name: Option<(String, Option<String>)> = if kind == "user" {
        sqlx::query_as("SELECT username, display_name FROM users WHERE id = ?")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?
    } else {
        sqlx::query_as("SELECT name, NULL FROM groups WHERE id = ?")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?
    };
    Ok(name
        .map(|(n, d)| d.unwrap_or(n))
        .unwrap_or_else(|| "unknown".into()))
}

pub async fn list_shares(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<Json<Vec<DocumentShare>>, AppError> {
    let (_, access) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_owner(access)?;
    let rows: Vec<(String, i64, String, i64)> = sqlx::query_as(
        "SELECT subject_kind, subject_id, access, created_at FROM document_shares
         WHERE doc_id = ? ORDER BY created_at",
    )
    .bind(doc_id)
    .fetch_all(&state.pool)
    .await?;
    let mut shares = Vec::with_capacity(rows.len());
    for (subject_kind, subject_id, access, created_at) in rows {
        let name = subject_name(&state, &subject_kind, subject_id).await?;
        shares.push(DocumentShare {
            doc_id,
            subject_kind,
            subject_id,
            subject_name: name,
            access,
            created_at,
        });
    }
    Ok(Json(shares))
}

pub async fn set_share(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Json(req): Json<SetShareRequest>,
) -> Result<Json<DocumentShare>, AppError> {
    let (doc, access) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_owner(access)?;
    let share = grant_share(&state, &doc, auth.user_id, &req, true).await?;
    Ok(Json(share))
}

/// Validate and apply one share grant: friendship/membership checks, upsert,
/// list-change broadcast, activity entry, and (when `announce`) the group
/// chat card. Folder shares reuse this per document without the card spam.
async fn grant_share(
    state: &AppState,
    doc: &Document,
    owner: UserId,
    req: &SetShareRequest,
    announce: bool,
) -> Result<DocumentShare, AppError> {
    let doc_id = doc.id;
    if req.access != "read" && req.access != "write" {
        return Err(AppError::bad_request(
            "bad_access",
            "access must be read or write",
        ));
    }
    match req.subject_kind.as_str() {
        "user" => {
            if req.subject_id == owner.0 {
                return Err(AppError::bad_request(
                    "bad_subject",
                    "cannot share with yourself",
                ));
            }
            let (a, b) = if owner.0 < req.subject_id {
                (owner.0, req.subject_id)
            } else {
                (req.subject_id, owner.0)
            };
            let friends: Option<(i64,)> =
                sqlx::query_as("SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ?")
                    .bind(a)
                    .bind(b)
                    .fetch_optional(&state.pool)
                    .await?;
            if friends.is_none() {
                return Err(AppError::new(
                    StatusCode::FORBIDDEN,
                    "not_friends",
                    "you can only share documents with friends",
                ));
            }
        }
        "group" => {
            if perms::member_role(&state.pool, GroupId(req.subject_id), owner)
                .await?
                .is_none()
            {
                return Err(AppError::new(
                    StatusCode::FORBIDDEN,
                    "not_a_member",
                    "you can only share documents with groups you belong to",
                ));
            }
        }
        _ => {
            return Err(AppError::bad_request(
                "bad_subject",
                "subject_kind must be user or group",
            ));
        }
    }

    let previous_access: Option<(String,)> = sqlx::query_as(
        "SELECT access FROM document_shares WHERE doc_id = ? AND subject_kind = ? AND subject_id = ?",
    )
    .bind(doc_id)
    .bind(&req.subject_kind)
    .bind(req.subject_id)
    .fetch_optional(&state.pool)
    .await?;
    let now = now_millis();
    sqlx::query(
        "INSERT INTO document_shares (doc_id, subject_kind, subject_id, access, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (doc_id, subject_kind, subject_id)
         DO UPDATE SET access = excluded.access",
    )
    .bind(doc_id)
    .bind(&req.subject_kind)
    .bind(req.subject_id)
    .bind(&req.access)
    .bind(owner.0)
    .bind(now)
    .execute(&state.pool)
    .await?;

    let owner_ref = fetch_user_ref(state, owner).await?;
    if req.subject_kind == "user" {
        state.ws.broadcast(
            &format!("user:{}", req.subject_id),
            "document.listchanged",
            serde_json::json!({
                "reason": "shared",
                "document_id": doc_id,
                "title": doc.title,
                "by": owner_ref,
            }),
        );
    } else {
        state.ws.broadcast(
            &format!("group:{}", req.subject_id),
            "document.listchanged",
            serde_json::json!({
                "reason": "shared",
                "document_id": doc_id,
                "title": doc.title,
                "by": owner_ref,
            }),
        );
        if announce {
            post_share_card(state, doc, GroupId(req.subject_id), owner, &req.access).await?;
        }
    }

    let name = subject_name(state, &req.subject_kind, req.subject_id).await?;
    let activity_kind = if previous_access.is_some() {
        "share_updated"
    } else {
        "shared"
    };
    insert_activity(
        state,
        doc_id,
        owner,
        activity_kind,
        Some(&req.subject_kind),
        Some(req.subject_id),
        Some(&name),
        Some(&req.access),
    )
    .await?;
    Ok(DocumentShare {
        doc_id,
        subject_kind: req.subject_kind.clone(),
        subject_id: req.subject_id,
        subject_name: name,
        access: req.access.clone(),
        created_at: now,
    })
}

/// Announce a group share as a `document` card message in the group's first
/// text channel, mirroring the session join card.
async fn post_share_card(
    state: &AppState,
    doc: &Document,
    group: GroupId,
    author: UserId,
    access: &str,
) -> Result<(), AppError> {
    let channel: Option<(i64,)> = sqlx::query_as(
        "SELECT id FROM channels WHERE group_id = ? AND kind = 'text' ORDER BY position, id LIMIT 1",
    )
    .bind(group.0)
    .fetch_optional(&state.pool)
    .await?;
    let Some((channel_id,)) = channel else {
        return Ok(());
    };
    let now = now_millis();
    let card: Option<(String, Option<String>, i64)> =
        sqlx::query_as("SELECT card_synopsis, card_cover, word_count FROM documents WHERE id = ?")
            .bind(doc.id)
            .fetch_optional(&state.pool)
            .await?;
    let (synopsis, cover, words) = card.unwrap_or_default();
    let content = serde_json::json!({
        "document_id": doc.id,
        "title": doc.title,
        "access": access,
        "format": doc.format,
        "words": words,
        "synopsis": cut_chars(&synopsis, 300),
        "cover": cover,
    })
    .to_string();
    let message_id: i64 = sqlx::query_scalar(
        "INSERT INTO messages (channel_id, author_id, kind, content, created_at)
         VALUES (?, ?, 'document', ?, ?) RETURNING id",
    )
    .bind(channel_id)
    .bind(author.0)
    .bind(&content)
    .bind(now)
    .fetch_one(&state.pool)
    .await?;
    let author_ref = fetch_user_ref(state, author).await?;
    state.ws.broadcast(
        &format!("channel:{channel_id}"),
        "message.created",
        serde_json::to_value(writform_proto::chat::Message {
            id: writform_proto::MessageId(message_id),
            channel_id: writform_proto::ChannelId(channel_id),
            author: author_ref,
            kind: "document".into(),
            content: Some(content),
            reply_to_id: None,
            attachments: vec![],
            reactions: vec![],
            created_at: now,
            edited_at: None,
        })
        .expect("serializable"),
    );
    Ok(())
}

pub async fn delete_share(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((doc_id, subject_kind, subject_id)): Path<(i64, String, i64)>,
) -> Result<StatusCode, AppError> {
    let (_, access) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_owner(access)?;
    let name = subject_name(&state, &subject_kind, subject_id).await?;
    sqlx::query(
        "DELETE FROM document_shares WHERE doc_id = ? AND subject_kind = ? AND subject_id = ?",
    )
    .bind(doc_id)
    .bind(&subject_kind)
    .bind(subject_id)
    .execute(&state.pool)
    .await?;
    let room = if subject_kind == "user" {
        format!("user:{subject_id}")
    } else {
        format!("group:{subject_id}")
    };
    state.ws.broadcast(
        &room,
        "document.listchanged",
        serde_json::json!({ "reason": "revoked", "document_id": doc_id }),
    );
    insert_activity(
        &state,
        doc_id,
        auth.user_id,
        "unshared",
        Some(&subject_kind),
        Some(subject_id),
        Some(&name),
        None,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ------------------------------------------------------------------ folders

async fn require_folder_owner(
    state: &AppState,
    folder_id: i64,
    user: UserId,
) -> Result<String, AppError> {
    let row: Option<(i64, String)> =
        sqlx::query_as("SELECT owner_id, name FROM document_folders WHERE id = ?")
            .bind(folder_id)
            .fetch_optional(&state.pool)
            .await?;
    let Some((owner_id, name)) = row else {
        return Err(AppError::new(
            StatusCode::NOT_FOUND,
            "no_such_folder",
            "folder not found",
        ));
    };
    if owner_id != user.0 {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            "not_allowed",
            "not your folder",
        ));
    }
    Ok(name)
}

fn validate_folder_name(name: &str) -> Result<&str, AppError> {
    let name = name.trim();
    if name.is_empty() || name.len() > 80 {
        return Err(AppError::bad_request(
            "invalid_name",
            "folder name must be 1-80 characters",
        ));
    }
    Ok(name)
}

pub async fn list_folders(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<DocumentFolder>>, AppError> {
    let rows: Vec<(i64, String, i64, i64)> = sqlx::query_as(
        "SELECT f.id, f.name, f.created_at, COUNT(d.id)
         FROM document_folders f
         LEFT JOIN documents d ON d.folder_id = f.id AND d.deleted_at IS NULL
         WHERE f.owner_id = ? GROUP BY f.id ORDER BY f.name COLLATE NOCASE",
    )
    .bind(auth.user_id.0)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(
        rows.into_iter()
            .map(|(id, name, created_at, document_count)| DocumentFolder {
                id,
                name,
                document_count,
                created_at,
            })
            .collect(),
    ))
}

pub async fn create_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateFolderRequest>,
) -> Result<Json<DocumentFolder>, AppError> {
    let name = validate_folder_name(&req.name)?;
    let now = now_millis();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO document_folders (owner_id, name, created_at) VALUES (?, ?, ?) RETURNING id",
    )
    .bind(auth.user_id.0)
    .bind(name)
    .bind(now)
    .fetch_one(&state.pool)
    .await?;
    folders_changed(&state, auth.user_id);
    Ok(Json(DocumentFolder {
        id,
        name: name.to_string(),
        document_count: 0,
        created_at: now,
    }))
}

pub async fn rename_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(folder_id): Path<i64>,
    Json(req): Json<CreateFolderRequest>,
) -> Result<Json<DocumentFolder>, AppError> {
    require_folder_owner(&state, folder_id, auth.user_id).await?;
    let name = validate_folder_name(&req.name)?;
    sqlx::query("UPDATE document_folders SET name = ? WHERE id = ?")
        .bind(name)
        .bind(folder_id)
        .execute(&state.pool)
        .await?;
    let (created_at, document_count): (i64, i64) = sqlx::query_as(
        "SELECT f.created_at,
         (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id AND d.deleted_at IS NULL)
         FROM document_folders f WHERE f.id = ?",
    )
    .bind(folder_id)
    .fetch_one(&state.pool)
    .await?;
    folders_changed(&state, auth.user_id);
    Ok(Json(DocumentFolder {
        id: folder_id,
        name: name.to_string(),
        document_count,
        created_at,
    }))
}

/// Deleting a folder keeps its documents (they fall back to "no folder").
pub async fn delete_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(folder_id): Path<i64>,
) -> Result<StatusCode, AppError> {
    require_folder_owner(&state, folder_id, auth.user_id).await?;
    sqlx::query("DELETE FROM document_folders WHERE id = ?")
        .bind(folder_id)
        .execute(&state.pool)
        .await?;
    folders_changed(&state, auth.user_id);
    list_changed(&state, auth.user_id);
    Ok(StatusCode::NO_CONTENT)
}

/// Move one of your documents into a folder (`folder_id: null` = out).
pub async fn move_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Json(req): Json<MoveDocumentRequest>,
) -> Result<Json<Document>, AppError> {
    let (_, access) = require_access(&state, doc_id, auth.user_id, false).await?;
    require_owner(access)?;
    if let Some(folder_id) = req.folder_id {
        require_folder_owner(&state, folder_id, auth.user_id).await?;
    }
    sqlx::query("UPDATE documents SET folder_id = ? WHERE id = ?")
        .bind(req.folder_id)
        .bind(doc_id)
        .execute(&state.pool)
        .await?;
    let (doc, _) = fetch_document(&state, doc_id).await?;
    list_changed(&state, auth.user_id);
    folders_changed(&state, auth.user_id);
    Ok(Json(doc))
}

/// Share every document currently in a folder (owner only). Applies the
/// same per-document rules as a direct share, minus the chat-card spam —
/// recipients discover the batch through their document list instead.
pub async fn share_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(folder_id): Path<i64>,
    Json(req): Json<SetShareRequest>,
) -> Result<Json<Vec<DocumentShare>>, AppError> {
    require_folder_owner(&state, folder_id, auth.user_id).await?;
    let doc_ids: Vec<(i64,)> =
        sqlx::query_as(
            "SELECT id FROM documents WHERE folder_id = ? AND owner_id = ? AND deleted_at IS NULL ORDER BY id",
        )
            .bind(folder_id)
            .bind(auth.user_id.0)
            .fetch_all(&state.pool)
            .await?;
    if doc_ids.is_empty() {
        return Err(AppError::bad_request(
            "empty_folder",
            "this folder is empty",
        ));
    }
    let mut shares = Vec::with_capacity(doc_ids.len());
    for (doc_id,) in doc_ids {
        let (doc, _) = fetch_document(&state, doc_id).await?;
        shares.push(grant_share(&state, &doc, auth.user_id, &req, false).await?);
    }
    Ok(Json(shares))
}

// ------------------------------------------------------------------ threads

const THREAD_SELECT: &str = "SELECT t.id, t.doc_id, t.anchor_b64, t.head_b64, t.excerpt,
    t.resolved, t.created_at, u.id, u.username, u.display_name,
    u.avatar_attachment_id, u.accent_color
    FROM document_threads t JOIN users u ON u.id = t.author_id";

type ThreadRow = (
    i64,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    i64,
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
);

fn row_to_thread(row: ThreadRow) -> DocumentThread {
    let (
        id,
        doc_id,
        anchor_b64,
        head_b64,
        excerpt,
        resolved,
        created_at,
        uid,
        username,
        display_name,
        avatar,
        accent,
    ) = row;
    DocumentThread {
        id,
        doc_id,
        author: perms::user_ref(UserId(uid), username, display_name, avatar, accent),
        anchor_b64,
        head_b64,
        excerpt,
        resolved: resolved != 0,
        created_at,
        messages: vec![],
    }
}

type ThreadMessageRow = (
    i64,
    i64,
    String,
    i64,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
);

const THREAD_MESSAGE_SELECT: &str = "SELECT m.id, m.thread_id, m.content, m.created_at,
    u.id, u.username, u.display_name, u.avatar_attachment_id, u.accent_color
    FROM document_thread_messages m JOIN users u ON u.id = m.author_id";

fn row_to_thread_message(row: ThreadMessageRow) -> DocumentThreadMessage {
    let (id, thread_id, content, created_at, uid, username, display_name, avatar, accent) = row;
    DocumentThreadMessage {
        id,
        thread_id,
        author: perms::user_ref(UserId(uid), username, display_name, avatar, accent),
        content,
        created_at,
    }
}

pub async fn list_threads(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
) -> Result<Json<Vec<DocumentThread>>, AppError> {
    require_access(&state, doc_id, auth.user_id, false).await?;
    let rows: Vec<ThreadRow> = sqlx::query_as(&format!(
        "{THREAD_SELECT} WHERE t.doc_id = ? ORDER BY t.created_at, t.id"
    ))
    .bind(doc_id)
    .fetch_all(&state.pool)
    .await?;
    let mut threads: Vec<DocumentThread> = rows.into_iter().map(row_to_thread).collect();
    let msg_rows: Vec<ThreadMessageRow> = sqlx::query_as(&format!(
        "{THREAD_MESSAGE_SELECT}
         WHERE m.thread_id IN (SELECT id FROM document_threads WHERE doc_id = ?)
         ORDER BY m.created_at, m.id"
    ))
    .bind(doc_id)
    .fetch_all(&state.pool)
    .await?;
    let mut by_thread: std::collections::HashMap<i64, Vec<DocumentThreadMessage>> =
        std::collections::HashMap::new();
    for row in msg_rows {
        let msg = row_to_thread_message(row);
        by_thread.entry(msg.thread_id).or_default().push(msg);
    }
    for t in &mut threads {
        t.messages = by_thread.remove(&t.id).unwrap_or_default();
    }
    Ok(Json(threads))
}

/// The most of a thread's quoted words that is kept, in bytes.
const MAX_THREAD_EXCERPT: usize = 500;

/// The excerpt cut to at most `MAX_THREAD_EXCERPT` bytes without splitting
/// a character (`String::truncate` panics off a boundary, which any text
/// past plain ASCII can land on).
fn clip_excerpt(excerpt: &str) -> String {
    let mut end = excerpt.len().min(MAX_THREAD_EXCERPT);
    while !excerpt.is_char_boundary(end) {
        end -= 1;
    }
    excerpt[..end].to_string()
}

pub async fn create_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(doc_id): Path<i64>,
    Json(req): Json<CreateThreadRequest>,
) -> Result<Json<DocumentThread>, AppError> {
    // Feedback needs only read access — commenting isn't editing.
    require_access(&state, doc_id, auth.user_id, false).await?;
    let content = req.content.trim();
    if content.is_empty() || content.len() > MAX_THREAD_CONTENT {
        return Err(AppError::bad_request(
            "invalid_content",
            "feedback must be 1-4000 characters",
        ));
    }
    let excerpt = req.excerpt.as_deref().map(clip_excerpt);

    let now = now_millis();
    let mut tx = state.pool.begin().await?;
    let thread_id: i64 = sqlx::query_scalar(
        "INSERT INTO document_threads (doc_id, author_id, anchor_b64, head_b64, excerpt, resolved, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?) RETURNING id",
    )
    .bind(doc_id)
    .bind(auth.user_id.0)
    .bind(&req.anchor_b64)
    .bind(&req.head_b64)
    .bind(&excerpt)
    .bind(now)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO document_thread_messages (thread_id, author_id, content, created_at)
         VALUES (?, ?, ?, ?)",
    )
    .bind(thread_id)
    .bind(auth.user_id.0)
    .bind(content)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let thread = fetch_thread(&state, thread_id).await?;
    state.ws.broadcast(
        &doc_room(doc_id),
        "document.thread.created",
        serde_json::to_value(&thread).expect("serializable"),
    );
    Ok(Json(thread))
}

async fn fetch_thread(state: &AppState, thread_id: i64) -> Result<DocumentThread, AppError> {
    let row: Option<ThreadRow> = sqlx::query_as(&format!("{THREAD_SELECT} WHERE t.id = ?"))
        .bind(thread_id)
        .fetch_optional(&state.pool)
        .await?;
    let Some(row) = row else {
        return Err(AppError::new(
            StatusCode::NOT_FOUND,
            "no_such_thread",
            "thread not found",
        ));
    };
    let mut thread = row_to_thread(row);
    let msg_rows: Vec<ThreadMessageRow> = sqlx::query_as(&format!(
        "{THREAD_MESSAGE_SELECT} WHERE m.thread_id = ? ORDER BY m.created_at, m.id"
    ))
    .bind(thread_id)
    .fetch_all(&state.pool)
    .await?;
    thread.messages = msg_rows.into_iter().map(row_to_thread_message).collect();
    Ok(thread)
}

pub async fn reply_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<i64>,
    Json(req): Json<ReplyThreadRequest>,
) -> Result<Json<DocumentThreadMessage>, AppError> {
    let thread = fetch_thread(&state, thread_id).await?;
    require_access(&state, thread.doc_id, auth.user_id, false).await?;
    let content = req.content.trim();
    if content.is_empty() || content.len() > MAX_THREAD_CONTENT {
        return Err(AppError::bad_request(
            "invalid_content",
            "reply must be 1-4000 characters",
        ));
    }
    let now = now_millis();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO document_thread_messages (thread_id, author_id, content, created_at)
         VALUES (?, ?, ?, ?) RETURNING id",
    )
    .bind(thread_id)
    .bind(auth.user_id.0)
    .bind(content)
    .bind(now)
    .fetch_one(&state.pool)
    .await?;
    let author = fetch_user_ref(&state, auth.user_id).await?;
    let message = DocumentThreadMessage {
        id,
        thread_id,
        author,
        content: content.to_string(),
        created_at: now,
    };
    state.ws.broadcast(
        &doc_room(thread.doc_id),
        "document.thread.replied",
        serde_json::json!({ "doc_id": thread.doc_id, "message": message }),
    );
    Ok(Json(message))
}

/// Thread author or document owner.
async fn require_thread_control(
    state: &AppState,
    thread: &DocumentThread,
    user: UserId,
) -> Result<(), AppError> {
    if thread.author.id == user {
        return Ok(());
    }
    let (_, access) = require_access(state, thread.doc_id, user, false).await?;
    if access == Access::Owner {
        return Ok(());
    }
    Err(AppError::new(
        StatusCode::FORBIDDEN,
        "not_allowed",
        "only the thread author or document owner may do this",
    ))
}

pub async fn update_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<i64>,
    Json(req): Json<UpdateThreadRequest>,
) -> Result<Json<DocumentThread>, AppError> {
    let thread = fetch_thread(&state, thread_id).await?;
    require_access(&state, thread.doc_id, auth.user_id, false).await?;
    require_thread_control(&state, &thread, auth.user_id).await?;
    sqlx::query("UPDATE document_threads SET resolved = ? WHERE id = ?")
        .bind(req.resolved as i64)
        .bind(thread_id)
        .execute(&state.pool)
        .await?;
    let thread = fetch_thread(&state, thread_id).await?;
    state.ws.broadcast(
        &doc_room(thread.doc_id),
        "document.thread.updated",
        serde_json::to_value(&thread).expect("serializable"),
    );
    Ok(Json(thread))
}

pub async fn delete_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<i64>,
) -> Result<StatusCode, AppError> {
    let thread = fetch_thread(&state, thread_id).await?;
    require_access(&state, thread.doc_id, auth.user_id, false).await?;
    require_thread_control(&state, &thread, auth.user_id).await?;
    sqlx::query("DELETE FROM document_threads WHERE id = ?")
        .bind(thread_id)
        .execute(&state.pool)
        .await?;
    state.ws.broadcast(
        &doc_room(thread.doc_id),
        "document.thread.deleted",
        serde_json::json!({ "doc_id": thread.doc_id, "thread_id": thread_id }),
    );
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::{change_stats, clip_excerpt};
    use serde_json::json;

    #[test]
    fn a_long_excerpt_is_cut_between_characters() {
        assert_eq!(clip_excerpt("short"), "short");
        assert_eq!(clip_excerpt(&"a".repeat(600)).len(), 500);
        // "é" is two bytes: after one "a" byte 500 falls inside a letter.
        let accented = format!("a{}", "é".repeat(300));
        let cut = clip_excerpt(&accented);
        assert_eq!(cut.len(), 499);
        assert!(accented.starts_with(&cut));
        // Four-byte characters, and a cut that lands exactly on a boundary.
        assert_eq!(clip_excerpt(&"😀".repeat(200)).chars().count(), 125);
        assert_eq!(clip_excerpt(&"文".repeat(400)).len(), 498);
    }

    fn document(lines: &[&str]) -> String {
        json!({
            "type": "doc",
            "content": lines.iter().map(|line| json!({
                "type": "paragraph",
                "attrs": { "element": "action" },
                "content": [{ "type": "text", "text": line }]
            })).collect::<Vec<_>>()
        })
        .to_string()
    }

    #[test]
    fn change_stats_treats_a_middle_insertion_as_one_changed_block() {
        let before = document(&["First line", "Second line", "Third line"]);
        let after = document(&[
            "First line",
            "A newly inserted line",
            "Second line",
            "Third line",
        ]);

        assert_eq!(change_stats(Some(&before), &after), (1, 4, 0));
    }

    #[test]
    fn change_stats_treats_a_middle_deletion_as_one_changed_block() {
        let before = document(&[
            "First line",
            "Remove this line",
            "Second line",
            "Third line",
        ]);
        let after = document(&["First line", "Second line", "Third line"]);

        assert_eq!(change_stats(Some(&before), &after), (1, 0, 3));
    }
}
