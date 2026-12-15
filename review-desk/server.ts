// Review records, GitHub conversation, pending comments and private notes.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { mergeInputSchema, mergeOptionsSchema, mergeResultSchema } from "./merge-contract";
import { createStackStore, type TrackedStack } from "./stack-store";
import { createReadCache } from "./read-cache";
import { diffStats } from "./lib/diff-stats";
import { hunkLineNumbers } from "./diff-lines";
import {
  changedFileSchema,
  ghEventSchema,
  ghBodyEditSchema,
  ghIssueCommentSchema,
  ghReviewSchema,
  ghThreadSchema,
  hostContract,
  remoteMatches,
  prStackEntrySchema,
  prStackSchema,
  ownPrsSchema,
  prRefSchema,
  type ChangedFile,
  type GhPr,
  type GhThread,
  type PrStack,
  type PrStackEntry,
  type OwnPrs,
  type PrStatus,
} from "./host-contract";

// ---------------------------------------------------------------------------
// Wire schemas (shared with app.tsx through type-only imports)
// ---------------------------------------------------------------------------

const sideSchema = z.enum(["old", "new"]);
export type Side = z.infer<typeof sideSchema>;

const checkSchema = z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable(), url: z.string().nullable() });

const reviewSchema = z.object({
  id: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  body: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
  url: z.string(),
  author: z.string().nullable(),
  baseRefName: z.string(),
  headRefName: z.string(),
  headSha: z.string(),
  baseSha: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  reviewDecision: z.string().nullable(),
  mergeable: z.string().nullable(),
  labels: z.array(z.string()),
  checks: z.array(checkSchema),
  reviewers: z.array(z.object({ login: z.string(), state: z.string() })),
  assignees: z.array(z.string()),
  commits: z.array(z.object({ sha: z.string(), title: z.string(), author: z.string(), date: z.string() })),
  createdAt: z.string(),
  environmentId: z.string().nullable(),
  hostId: z.string(),
  syncedAt: z.number(),
  ghUpdatedAt: z.string(),
});
export type Review = z.infer<typeof reviewSchema>;

const reviewSummarySchema = z.object({
  id: z.string().nullable(),
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
  reviewDecision: z.string().nullable(),
  headSha: z.string(),
  additions: z.number(),
  deletions: z.number(),
  pendingCount: z.number(),
  updatedAt: z.number(),
  stack: z.object({
    number: z.number().nullable(),
    position: z.number(),
    size: z.number(),
    key: z.string(),
    mergeReady: z.boolean().default(false),
  }).nullable(),
});
export type ReviewSummary = z.infer<typeof reviewSummarySchema>;

const fileEntrySchema = changedFileSchema.extend({
  viewed: z.boolean(),
  threadCount: z.number(),
  unresolvedCount: z.number(),
  pendingCount: z.number(),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

const pendingSchema = z.object({
  id: z.string(),
  reviewId: z.string(),
  path: z.string(),
  line: z.number(),
  startLine: z.number().nullable(),
  side: z.enum(["LEFT", "RIGHT"]),
  body: z.string(),
  createdAt: z.number(),
  /** The path or line is gone from the current reviewable diff. */
  stale: z.boolean(),
});
export type PendingComment = z.infer<typeof pendingSchema>;

const commitInfoSchema = z.object({ sha: z.string(), parents: z.array(z.string()), author: z.string(), date: z.string(), title: z.string(), body: z.string() });
export type CommitInfo = z.infer<typeof commitInfoSchema>;

/** A private note: visible only here until promoted to a pending GitHub comment. */
const noteSchema = z.object({
  id: z.string(),
  reviewId: z.string(),
  path: z.string(),
  line: z.number(),
  startLine: z.number().nullable(),
  side: z.enum(["LEFT", "RIGHT"]),
  body: z.string(),
  state: z.enum(["open", "dismissed", "promoted", "stale"]),
  createdAt: z.number(),
});
export type Note = z.infer<typeof noteSchema>;

const stackEntryViewSchema = prStackEntrySchema.extend({
  reviewId: z.string().nullable(),
  pendingCount: z.number(),
  viewedCount: z.number(),
});
const stackViewSchema = prStackSchema.extend({
  currentPosition: z.number(),
  entries: z.array(stackEntryViewSchema),
});
export type StackView = z.infer<typeof stackViewSchema>;

const okSchema = z.object({ ok: z.literal(true) });
const reviewIdSchema = z.object({ reviewId: z.string() });
const prActionSchema = prRefSchema.extend({ action: z.enum(["close", "ready", "draft"]) });

export const rpcContract = defineRpcContract({
  render_failure: {
    input: z.object({
      view: z.enum(["list", "review", "file"]),
      kind: z.enum(["TypeError", "RangeError", "SyntaxError", "Error"]),
      frames: z.array(z.string().max(128).regex(/^[\w.-]+\.js:\d+:\d+$/)).max(8),
    }),
    output: z.null(),
  },
  reviews_list: { input: z.null(), output: z.object({ reviews: z.array(reviewSummarySchema), discoveryError: z.string().nullable().default(null) }) },
  reviews_open: { input: z.object({ ref: z.string().trim().min(1) }), output: z.object({ review: reviewSchema }) },
  reviews_get: {
    input: reviewIdSchema.extend({ path: z.string().optional(), prefetch: z.boolean().optional() }),
    output: z.object({
      review: reviewSchema,
      files: z.array(fileEntrySchema),
      pending: z.array(pendingSchema),
      threads: z.array(ghThreadSchema),
      notes: z.array(noteSchema),
      syncError: z.string().nullable(),
      /** Heads you opened this review at: the one before the current, and the current. */
      seen: z.object({ prevHead: z.string().nullable(), seenHead: z.string().nullable() }),
      stack: stackViewSchema.nullable(),
      mergeOptions: mergeOptionsSchema.nullable().default(null),
      description: z.object({ body: z.string(), canEdit: z.boolean() }).nullable().default(null),
      conversation: z.object({ comments: z.array(ghIssueCommentSchema), reviews: z.array(ghReviewSchema), events: z.array(ghEventSchema), fetchedAt: z.number() }).nullable().default(null),
      initialPatch: z.object({ path: z.string(), patch: z.string(), contents: z.object({ oldContent: z.string(), newContent: z.string() }).nullable().default(null) }).nullable().default(null),
    }),
  },
  reviews_sync: { input: reviewIdSchema, output: z.object({ review: reviewSchema, headChanged: z.boolean() }) },
  reviews_refresh: { input: reviewIdSchema, output: okSchema },
  pr_action: { input: prActionSchema, output: okSchema },
  reviews_remove: { input: z.union([reviewIdSchema, z.object({ owner: z.string(), repo: z.string(), number: z.number() })]), output: okSchema },
  stacks_remove: { input: z.object({ key: z.string() }), output: okSchema },
  review_patch: {
    input: z.object({ reviewId: z.string(), path: z.string(), revision: z.object({ base: z.string(), head: z.string(), oldPath: z.string().nullable() }).optional() }),
    output: z.object({ patch: z.string(), file: changedFileSchema.nullable() }),
  },
  review_file: {
    input: z.object({ reviewId: z.string(), path: z.string(), side: sideSchema }),
    output: z.object({ content: z.string().nullable(), binary: z.boolean() }),
  },
  review_conversation: {
    input: z.object({ reviewId: z.string(), refresh: z.boolean().optional() }),
    output: z.object({ comments: z.array(ghIssueCommentSchema), reviews: z.array(ghReviewSchema), events: z.array(ghEventSchema), fetchedAt: z.number().nullable() }),
  },
  review_threads_refresh: { input: reviewIdSchema, output: z.object({ threads: z.array(ghThreadSchema) }) },
  review_description: { input: reviewIdSchema, output: z.object({ body: z.string(), canEdit: z.boolean() }) },
  review_edit_body: { input: ghBodyEditSchema.extend({ reviewId: z.string() }), output: z.object({ body: z.string() }) },
  review_merge_options: { input: reviewIdSchema.extend({ refresh: z.boolean().optional() }), output: mergeOptionsSchema },
  review_merge: { input: mergeInputSchema.extend({ reviewId: z.string() }), output: mergeResultSchema },
  review_merge_result: { input: reviewIdSchema.extend({ requestId: z.string().uuid() }), output: mergeResultSchema },
  viewed_set: { input: z.object({ reviewId: z.string(), path: z.string(), viewed: z.boolean() }), output: okSchema },
  pending_add: {
    input: z.object({
      reviewId: z.string(),
      path: z.string(),
      line: z.number().int().min(1),
      startLine: z.number().int().min(1).nullable().optional(),
      side: z.enum(["LEFT", "RIGHT"]),
      body: z.string().trim().min(1).max(20_000),
    }),
    output: z.object({ pending: pendingSchema }),
  },
  pending_update: { input: z.object({ id: z.string(), body: z.string().trim().min(1).max(20_000) }), output: z.object({ pending: pendingSchema }) },
  pending_delete: { input: z.object({ id: z.string() }), output: okSchema },
  /** Drop pending comments that no longer sit on the current diff. */
  pending_clear: { input: z.object({ reviewId: z.string(), staleOnly: z.literal(true) }), output: z.object({ removed: z.number() }) },
  review_submit: {
    input: z.object({ reviewId: z.string(), event: z.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]), body: z.string().max(20_000) }),
    output: z.object({ url: z.string().nullable(), posted: z.number(), dropped: z.number() }),
  },
  /** Mark the PR ready for review on GitHub, or convert it back to draft. */
  review_set_draft: { input: z.object({ reviewId: z.string(), draft: z.boolean() }), output: z.object({ review: reviewSchema }) },
  thread_reply: { input: z.object({ reviewId: z.string(), commentId: z.number(), body: z.string().trim().min(1).max(20_000) }), output: okSchema },
  thread_resolve: { input: z.object({ reviewId: z.string(), threadId: z.string(), resolve: z.boolean() }), output: okSchema },
  note_add: {
    input: z.object({ reviewId: z.string(), path: z.string(), line: z.number().int().min(1), startLine: z.number().int().min(1).nullable().optional(), side: z.enum(["LEFT", "RIGHT"]), body: z.string().trim().min(1).max(20_000) }),
    output: z.object({ note: noteSchema }),
  },
  note_update: { input: z.object({ id: z.string(), state: z.enum(["open", "dismissed"]).optional(), body: z.string().trim().min(1).max(20_000).optional() }), output: z.object({ note: noteSchema }) },
  note_delete: { input: z.object({ id: z.string() }), output: okSchema },
  /** Turn a note into a pending GitHub comment; the note is kept as promoted. */
  note_promote: { input: z.object({ id: z.string() }), output: z.object({ pending: pendingSchema }) },
  /** Record that the review is open at its current head; returns the head it was last opened at before this one. */
  review_seen: { input: reviewIdSchema, output: z.object({ prevHead: z.string().nullable(), seenHead: z.string().nullable() }) },
  /**
   * A commit or a range of the PR as a diff. `to` alone diffs that commit
   * against its first parent; with `from`, the diff runs from `from` (or
   * from its parent when `inclusive`) to `to`.
   */
  commit_get: {
    input: z.object({ reviewId: z.string(), to: z.string(), from: z.string().optional(), inclusive: z.boolean().optional() }),
    output: z.object({ base: z.string(), head: z.string(), info: commitInfoSchema, commits: z.array(commitInfoSchema), files: z.array(changedFileSchema) }),
  },
  commit_patch: {
    input: z.object({ reviewId: z.string(), base: z.string(), head: z.string(), path: z.string(), oldPath: z.string().nullable() }),
    output: z.object({ patch: z.string() }),
  },
  commit_file: {
    input: z.object({ reviewId: z.string(), sha: z.string(), path: z.string() }),
    output: z.object({ content: z.string().nullable(), binary: z.boolean() }),
  },
});

export const REVIEW_CHANGED = "review-changed";

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

// Keep historical statements in place: migrations are indexed and hash-checked.
// Retired AI tables and their existing contents remain untouched.
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS reviews (
     id TEXT PRIMARY KEY,
     owner TEXT NOT NULL,
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     title TEXT NOT NULL,
     body TEXT NOT NULL DEFAULT '',
     state TEXT NOT NULL,
     is_draft INTEGER NOT NULL DEFAULT 0,
     url TEXT NOT NULL,
     author TEXT,
     base_ref TEXT NOT NULL,
     head_ref TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     base_sha TEXT NOT NULL,
     additions INTEGER NOT NULL DEFAULT 0,
     deletions INTEGER NOT NULL DEFAULT 0,
     changed_files INTEGER NOT NULL DEFAULT 0,
     review_decision TEXT,
     mergeable TEXT,
     labels_json TEXT NOT NULL DEFAULT '[]',
     checks_json TEXT NOT NULL DEFAULT '[]',
     reviewers_json TEXT NOT NULL DEFAULT '[]',
     assignees_json TEXT NOT NULL DEFAULT '[]',
     commits_json TEXT NOT NULL DEFAULT '[]',
     gh_created_at TEXT NOT NULL DEFAULT '',
     worktree TEXT NOT NULL,
     environment_id TEXT,
     host_id TEXT NOT NULL,
     repo_path TEXT NOT NULL,
     project_id TEXT,
     gh_updated_at TEXT NOT NULL DEFAULT '',
     synced_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     UNIQUE(owner, repo, number)
   )`,
  `CREATE TABLE IF NOT EXISTS files_cache (review_id TEXT PRIMARY KEY, head_sha TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS viewed (review_id TEXT NOT NULL, path TEXT NOT NULL, viewed_at INTEGER NOT NULL, PRIMARY KEY (review_id, path))`,
  `CREATE TABLE IF NOT EXISTS threads_cache (review_id TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS conversation_cache (review_id TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pending (
     id TEXT PRIMARY KEY,
     review_id TEXT NOT NULL,
     path TEXT NOT NULL,
     line INTEGER NOT NULL,
     start_line INTEGER,
     side TEXT NOT NULL,
     body TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS seats (review_id TEXT NOT NULL, provider_id TEXT NOT NULL, thread_id TEXT NOT NULL, environment_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (review_id, provider_id))`,
  `CREATE TABLE IF NOT EXISTS codemaps (review_id TEXT PRIMARY KEY, head_sha TEXT NOT NULL, status TEXT NOT NULL, json TEXT, error TEXT, updated_at INTEGER NOT NULL)`,
  // Migrations are append-only and hash-checked; these two tables belonged to a
  // removed diagrams feature and stay declared so existing databases still match.
  `CREATE TABLE IF NOT EXISTS illustrators (review_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_id TEXT NOT NULL, environment_id TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS diagrams (
     id TEXT PRIMARY KEY,
     review_id TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     preset TEXT NOT NULL,
     target_json TEXT,
     prompt TEXT NOT NULL,
     title TEXT NOT NULL,
     status TEXT NOT NULL,
     spec_json TEXT,
     raw TEXT,
     error TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  // One hidden helper thread per review runs one-shot jobs (the brief, later notes).
  `CREATE TABLE IF NOT EXISTS helpers (review_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_id TEXT NOT NULL, environment_id TEXT, job TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS briefs (
     review_id TEXT PRIMARY KEY,
     head_sha TEXT NOT NULL,
     signals_status TEXT NOT NULL DEFAULT 'missing',
     signals_json TEXT,
     signals_error TEXT,
     brief_status TEXT NOT NULL DEFAULT 'missing',
     brief_head_sha TEXT,
     brief_json TEXT,
     brief_raw TEXT,
     brief_error TEXT,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS notes (
     id TEXT PRIMARY KEY,
     review_id TEXT NOT NULL,
     head_sha TEXT NOT NULL,
     path TEXT NOT NULL,
     line INTEGER NOT NULL,
     start_line INTEGER,
     side TEXT NOT NULL,
     kind TEXT NOT NULL,
     severity TEXT NOT NULL,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     suggestion TEXT,
     source TEXT NOT NULL,
     signal_id TEXT,
     state TEXT NOT NULL,
     anchor_hash TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS notes_review ON notes (review_id)`,
  `CREATE TABLE IF NOT EXISTS review_seen (review_id TEXT PRIMARY KEY, seen_head_sha TEXT NOT NULL, prev_head_sha TEXT, seen_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stack_cache (
     owner TEXT NOT NULL,
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     json TEXT NOT NULL,
     fetched_at INTEGER NOT NULL,
     PRIMARY KEY (owner, repo, number)
   )`,
    `CREATE TABLE IF NOT EXISTS dismissed (
     owner TEXT NOT NULL,
     repo TEXT NOT NULL,
     number INTEGER NOT NULL,
     PRIMARY KEY (owner, repo, number)
   )`,
  `ALTER TABLE helpers ADD COLUMN model TEXT NOT NULL DEFAULT ''`,
  `CREATE TABLE IF NOT EXISTS tracked_stacks (key TEXT PRIMARY KEY, owner TEXT NOT NULL, repo TEXT NOT NULL, host_id TEXT NOT NULL, json TEXT NOT NULL, fetched_at INTEGER NOT NULL, opened_at INTEGER NOT NULL)`,
  `ALTER TABLE reviews ADD COLUMN base_ref_sha TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE files_cache ADD COLUMN base_sha TEXT NOT NULL DEFAULT ''`,
  `CREATE TABLE IF NOT EXISTS own_prs_cache (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS read_cache (review_id TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, bytes INTEGER NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (review_id, key))`,
];

interface ReviewRow {
  id: string; owner: string; repo: string; number: number; title: string; body: string; state: string; is_draft: number; url: string; author: string | null;
  base_ref: string; base_ref_sha: string; head_ref: string; head_sha: string; base_sha: string; additions: number; deletions: number; changed_files: number;
  review_decision: string | null; mergeable: string | null; labels_json: string; checks_json: string; reviewers_json: string; assignees_json: string; commits_json: string; gh_created_at: string;
  worktree: string; environment_id: string | null; host_id: string; repo_path: string; project_id: string | null; gh_updated_at: string; synced_at: number; created_at: number; updated_at: number;
}
interface PendingRow { id: string; review_id: string; path: string; line: number; start_line: number | null; side: string; body: string; created_at: number }
interface CacheRow { review_id: string; json: string; fetched_at: number }
interface NoteRow {
  id: string; review_id: string; head_sha: string; path: string; line: number; start_line: number | null; side: string; kind: string; severity: string; title: string; body: string;
  suggestion: string | null; source: string; signal_id: string | null; state: string; anchor_hash: string | null; created_at: number; updated_at: number;
}
function newId(): string {
  return randomBytes(6).toString("hex");
}

function createStore(db: Database.Database) {
  const q = {
    reviews: db.prepare<[], ReviewRow>(`SELECT * FROM reviews ORDER BY updated_at DESC`),
    ownPrsCache: db.prepare<[], { json: string; fetched_at: number }>(`SELECT json, fetched_at FROM own_prs_cache WHERE id = 1`),
    setOwnPrsCache: db.prepare<[string, number]>(`INSERT INTO own_prs_cache (id, json, fetched_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`),
    review: db.prepare<[string], ReviewRow>(`SELECT * FROM reviews WHERE id = ?`),
    reviewByKey: db.prepare<[string, string, number], ReviewRow>(`SELECT * FROM reviews WHERE owner = ? AND repo = ? AND number = ?`),
    insertReview: db.prepare<[string, string, string, number, string, string, string, string, string | null, number, number, number]>(
      `INSERT INTO reviews (id, owner, repo, number, title, state, url, base_ref, head_ref, head_sha, base_sha, worktree, host_id, repo_path, project_id, synced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'OPEN', ?, '', '', '', '', '', ?, ?, ?, ?, ?, ?)`,
    ),
    updateReviewMeta: db.prepare<[string, string, string, number, string | null, string, string, string, string, number, number, number, string | null, string | null, string, string, string, string, string, string, string, number, number, string]>(
      `UPDATE reviews SET title = ?, body = ?, state = ?, is_draft = ?, author = ?, base_ref = ?, head_ref = ?, head_sha = ?, base_sha = ?, additions = ?, deletions = ?, changed_files = ?, review_decision = ?, mergeable = ?, labels_json = ?, checks_json = ?, reviewers_json = ?, assignees_json = ?, commits_json = ?, gh_created_at = ?, gh_updated_at = ?, synced_at = ?, updated_at = ? WHERE id = ?`,
    ),
    clearWorktree: db.prepare<[string]>(`UPDATE reviews SET worktree = '' WHERE id = ?`),
    setSyncedAt: db.prepare<[number, string]>(`UPDATE reviews SET synced_at = ? WHERE id = ?`),
    setBaseRefSha: db.prepare<[string, string]>(`UPDATE reviews SET base_ref_sha = ? WHERE id = ?`),
    setBody: db.prepare<[string, number, string]>(`UPDATE reviews SET body = ?, updated_at = ? WHERE id = ?`),
    setStatus: db.prepare<[string, number, string, string | null, string, number, number, string]>(
      `UPDATE reviews SET state = ?, is_draft = ?, title = ?, review_decision = ?, gh_updated_at = ?, synced_at = ?, updated_at = ? WHERE id = ?`,
    ),
    deleteReview: db.prepare<[string]>(`DELETE FROM reviews WHERE id = ?`),
    filesCache: db.prepare<[string], { head_sha: string; base_sha: string; json: string }>(`SELECT head_sha, base_sha, json FROM files_cache WHERE review_id = ?`),
    setFilesCache: db.prepare<[string, string, string, string]>(`INSERT INTO files_cache (review_id, head_sha, base_sha, json) VALUES (?, ?, ?, ?) ON CONFLICT(review_id) DO UPDATE SET head_sha = excluded.head_sha, base_sha = excluded.base_sha, json = excluded.json`),
    viewed: db.prepare<[string], { path: string }>(`SELECT path FROM viewed WHERE review_id = ?`),
    setViewed: db.prepare<[string, string, number]>(`INSERT OR REPLACE INTO viewed (review_id, path, viewed_at) VALUES (?, ?, ?)`),
    unsetViewed: db.prepare<[string, string]>(`DELETE FROM viewed WHERE review_id = ? AND path = ?`),
    threadsCache: db.prepare<[string], CacheRow>(`SELECT * FROM threads_cache WHERE review_id = ?`),
    setThreadsCache: db.prepare<[string, string, number]>(`INSERT INTO threads_cache (review_id, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(review_id) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`),
    conversationCache: db.prepare<[string], CacheRow>(`SELECT * FROM conversation_cache WHERE review_id = ?`),
    setConversationCache: db.prepare<[string, string, number]>(`INSERT INTO conversation_cache (review_id, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(review_id) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`),
    pending: db.prepare<[string], PendingRow>(`SELECT * FROM pending WHERE review_id = ? ORDER BY created_at ASC`),
    pendingById: db.prepare<[string], PendingRow>(`SELECT * FROM pending WHERE id = ?`),
    insertPending: db.prepare<[string, string, string, number, number | null, string, string, number]>(
      `INSERT INTO pending (id, review_id, path, line, start_line, side, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updatePending: db.prepare<[string, string]>(`UPDATE pending SET body = ? WHERE id = ?`),
    deletePending: db.prepare<[string]>(`DELETE FROM pending WHERE id = ?`),
    clearPending: db.prepare<[string]>(`DELETE FROM pending WHERE review_id = ?`),
    notes: db.prepare<[string], NoteRow>(`SELECT * FROM notes WHERE review_id = ? AND source = 'me' ORDER BY path ASC, line ASC, created_at ASC`),
    noteById: db.prepare<[string], NoteRow>(`SELECT * FROM notes WHERE id = ?`),
    insertNote: db.prepare<[string, string, string, string, number, number | null, string, string, string, string, string, string | null, string, string | null, string | null, number, number]>(
      `INSERT INTO notes (id, review_id, head_sha, path, line, start_line, side, kind, severity, title, body, suggestion, source, signal_id, anchor_hash, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ),
    setNoteState: db.prepare<[string, number, string]>(`UPDATE notes SET state = ?, updated_at = ? WHERE id = ?`),
    setNoteBody: db.prepare<[string, number, string]>(`UPDATE notes SET body = ?, updated_at = ? WHERE id = ?`),
    setNoteLine: db.prepare<[number, number | null, string, number, string]>(`UPDATE notes SET line = ?, start_line = ?, head_sha = ?, updated_at = ? WHERE id = ?`),
    deleteNote: db.prepare<[string]>(`DELETE FROM notes WHERE id = ?`),
    seen: db.prepare<[string], { review_id: string; seen_head_sha: string; prev_head_sha: string | null; seen_at: number }>(`SELECT * FROM review_seen WHERE review_id = ?`),
    upsertSeen: db.prepare<[string, string, string | null, number]>(
      `INSERT INTO review_seen (review_id, seen_head_sha, prev_head_sha, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(review_id) DO UPDATE SET seen_head_sha = excluded.seen_head_sha, prev_head_sha = excluded.prev_head_sha, seen_at = excluded.seen_at`,
    ),
    stackCache: db.prepare<[string, string, number], { json: string; fetched_at: number }>(`SELECT json, fetched_at FROM stack_cache WHERE owner = ? AND repo = ? AND number = ?`),
    upsertStackCache: db.prepare<[string, string, number, string, number]>(
      `INSERT INTO stack_cache (owner, repo, number, json, fetched_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner, repo, number) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`,
    ),
    deleteStackCache: db.prepare<[string, string, number]>(`DELETE FROM stack_cache WHERE owner = ? AND repo = ? AND number = ?`),
    dismissed: db.prepare<[string, string, number], { number: number }>(`SELECT number FROM dismissed WHERE owner = ? AND repo = ? AND number = ?`),
    dismiss: db.prepare<[string, string, number]>(`INSERT OR IGNORE INTO dismissed (owner, repo, number) VALUES (?, ?, ?)`),
    undismiss: db.prepare<[string, string, number]>(`DELETE FROM dismissed WHERE owner = ? AND repo = ? AND number = ?`),
    deleteViewedByReview: db.prepare<[string]>(`DELETE FROM viewed WHERE review_id = ?`),
    deleteFilesCache: db.prepare<[string]>(`DELETE FROM files_cache WHERE review_id = ?`),
    deleteThreadsCache: db.prepare<[string]>(`DELETE FROM threads_cache WHERE review_id = ?`),
    deleteConversationCache: db.prepare<[string]>(`DELETE FROM conversation_cache WHERE review_id = ?`),
    deleteNotesForReview: db.prepare<[string]>(`DELETE FROM notes WHERE review_id = ?`),
    deleteSeen: db.prepare<[string]>(`DELETE FROM review_seen WHERE review_id = ?`),
  };
  return { q };
}
type Store = ReturnType<typeof createStore>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function prIsOpen(state: string): boolean {
  return state.toUpperCase() === "OPEN";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function parseJson<T>(json: string | null, fallback: T): T {
  if (json === null) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function toReview(row: ReviewRow): Review {
  return {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    number: row.number,
    title: row.title,
    body: row.body,
    state: row.state,
    isDraft: row.is_draft === 1,
    url: row.url,
    author: row.author,
    baseRefName: row.base_ref,
    headRefName: row.head_ref,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    additions: row.additions,
    deletions: row.deletions,
    changedFiles: row.changed_files,
    reviewDecision: row.review_decision,
    mergeable: row.mergeable,
    labels: parseJson<string[]>(row.labels_json, []),
    checks: parseJson<Review["checks"]>(row.checks_json, []),
    reviewers: parseJson<Review["reviewers"]>(row.reviewers_json, []),
    assignees: parseJson<string[]>(row.assignees_json, []),
    commits: parseJson<Review["commits"]>(row.commits_json, []),
    createdAt: row.gh_created_at,
    environmentId: row.environment_id,
    hostId: row.host_id,
    syncedAt: row.synced_at,
    ghUpdatedAt: row.gh_updated_at,
  };
}

function toPending(row: PendingRow, stale = false): PendingComment {
  return {
    id: row.id,
    reviewId: row.review_id,
    path: row.path,
    line: row.line,
    startLine: row.start_line,
    side: row.side === "LEFT" ? "LEFT" : "RIGHT",
    body: row.body,
    createdAt: row.created_at,
    stale,
  };
}

function fileForPath(files: ChangedFile[], path: string): ChangedFile | undefined {
  return files.find((file) => file.path === path) ?? files.find((file) => file.oldPath === path);
}

function pendingHitsDiff(hunks: { old: Set<number>; new: Set<number> }, side: string, line: number, startLine: number | null): boolean {
  const lines = side === "LEFT" ? hunks.old : hunks.new;
  if (!lines.has(line)) return false;
  if (startLine !== null && !lines.has(startLine)) return false;
  return true;
}

function toNote(row: NoteRow): Note {
  return {
    id: row.id,
    reviewId: row.review_id,
    path: row.path,
    line: row.line,
    startLine: row.start_line,
    side: row.side === "LEFT" ? "LEFT" : "RIGHT",
    body: row.body,
    state: row.state === "dismissed" || row.state === "promoted" || row.state === "stale" ? row.state : "open",
    createdAt: row.created_at,
  };
}

/** Content hash of a line, so notes can follow their line across pushes. */
function anchorHash(text: string): string {
  let h = 5381;
  const t = text.trim();
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

/** owner/repo#N, a GitHub PR URL, or owner/repo/stack/N (a gh stack number). */
function parseOpenRef(ref: string): { kind: "pr"; owner: string; repo: string; number: number } | { kind: "stack"; owner: string; repo: string; stackNumber: number } | null {
  const stackUrl = ref.match(/github\.com\/([^/\s]+)\/([^/\s#]+)\/stacks?\/(\d+)/i);
  if (stackUrl) return { kind: "stack", owner: stackUrl[1], repo: stackUrl[2].replace(/\.git$/, ""), stackNumber: Number(stackUrl[3]) };
  const stackShort = ref.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/stacks?\/(\d+)$/);
  if (stackShort) return { kind: "stack", owner: stackShort[1], repo: stackShort[2].replace(/\.git$/, ""), stackNumber: Number(stackShort[3]) };
  const pr = parsePrRef(ref);
  return pr === null ? null : { kind: "pr", ...pr };
}

/** owner/repo#N, owner/repo/pull/N, or a full GitHub URL. */
function parsePrRef(ref: string): { owner: string; repo: string; number: number } | null {
  const url = ref.match(/github\.com\/([^/\s]+)\/([^/\s#]+)\/pull\/(\d+)/i);
  if (url) return { owner: url[1], repo: url[2].replace(/\.git$/, ""), number: Number(url[3]) };
  const short = ref.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:#|\/pull\/|\s+)(\d+)$/);
  if (short) return { owner: short[1], repo: short[2].replace(/\.git$/, ""), number: Number(short[3]) };
  return null;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const { q }: Store = createStore(db);
  const stacks = createStackStore(db);
  // Import previously opened stacks once, without preparing any extra PRs.
  for (const row of q.reviews.all()) {
    const cache = q.stackCache.get(row.owner, row.repo, row.number);
    const stack = prStackSchema.safeParse(parseJson(cache?.json ?? "null", null));
    if (stack.success && stacks.forPr(row.owner, row.repo, row.number) === undefined) {
      stacks.save(row.owner, row.repo, stack.data, row.host_id, undefined, cache!.fetched_at, row.updated_at);
    }
  }
  db.exec("UPDATE stack_cache SET json = 'null' WHERE json != 'null'");
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const syncErrors = new Map<string, string>();
  const detailsRefreshedAt = new Map<string, number>();
  const commitsRefreshedHead = new Map<string, string>();

  const publish = (reviewId: string, what: string) => bb.realtime.publish(REVIEW_CHANGED, { reviewId, what });
  const reads = createReadCache(db, (id) => q.review.get(id) !== undefined, (id, key) => {
    if (key === "merge-options" || key === "description") publish(id, key);
  }, (cause) => bb.log.warn(`cached read refresh: ${errorMessage(cause)}`));

  const reportSyncError = (reviewId: string, cause: unknown) => {
    const error = errorMessage(cause);
    if (syncErrors.get(reviewId) === error) return;
    syncErrors.set(reviewId, error);
    publish(reviewId, "sync-error");
  };

  function requireReview(reviewId: string): ReviewRow {
    const row = q.review.get(reviewId);
    if (row === undefined) throw new Error(`review ${reviewId} not found`);
    return row;
  }

  const hostOptions = (row: ReviewRow) => ({ hostId: row.host_id });
  // Cloning or fetching a large repository can take minutes, past the 30 s default.
  const REPO_SETUP_TIMEOUT_MS = 10 * 60_000;

  /** Take a review out of Review Desk. Does not close the pull request on GitHub. */
  function forgetReview(row: ReviewRow, dismiss: boolean): void {
    activeReviews.delete(row.id);
    reads.remove(row.id);
    q.clearPending.run(row.id);
    q.deleteViewedByReview.run(row.id);
    q.deleteFilesCache.run(row.id);
    q.deleteThreadsCache.run(row.id);
    q.deleteConversationCache.run(row.id);
    q.deleteNotesForReview.run(row.id);
    q.deleteSeen.run(row.id);
    if (dismiss) q.dismiss.run(row.owner, row.repo, row.number);
    q.deleteReview.run(row.id);
  }

  // Reviews read Git objects directly. Earlier versions also kept a worktree per review.
  async function removeLegacyWorktree(row: ReviewRow): Promise<void> {
    if (row.worktree === "") return;
    try {
      await host.call("repo_release", { repoPath: row.repo_path, worktree: row.worktree }, hostOptions(row));
      q.clearWorktree.run(row.id);
    } catch (cause) {
      bb.log.warn(`remove worktree for ${row.owner}/${row.repo}#${row.number}: ${errorMessage(cause)}`);
    }
  }

  function releaseReview(row: ReviewRow, reason: string): void {
    publish(row.id, reason);
    void removeLegacyWorktree(row);
  }

  function dropReview(row: ReviewRow, opts?: { dismiss?: boolean; reason?: string }): void {
    forgetReview(row, opts?.dismiss === true);
    releaseReview(row, opts?.reason ?? "removed");
  }

  function stackCacheRow(owner: string, repo: string, number: number): { json: string; fetched_at: number } | undefined {
    return q.stackCache.get(owner, repo, number);
  }

  function cachedPrStack(owner: string, repo: string, number: number): PrStack | null {
    return stacks.forPr(owner, repo, number)?.stack ?? null;
  }

  function reviewablePr(owner: string, repo: string, pr: { number: number; state: string; merged?: boolean }): boolean {
    const local = q.reviewByKey.get(owner, repo, pr.number);
    const status = prStatuses.get(`${owner}/${repo}#${pr.number}`)?.pr;
    return prIsOpen(pr.state) && !pr.merged && (status === undefined || prIsOpen(status.state)) && (local === undefined || prIsOpen(local.state));
  }

  function activePrStack(owner: string, repo: string, stack: PrStack | null): PrStack | null {
    if (stack === null) return null;
    const entries = stack.entries.filter((entry) => reviewablePr(owner, repo, entry)).map((entry, index) => ({ ...entry, position: index + 1 }));
    return entries.length === 0 ? null : { ...stack, entries };
  }

  function reviewIsActive(row: ReviewRow): boolean {
    const entry = cachedPrStack(row.owner, row.repo, row.number)?.entries.find((entry) => entry.number === row.number);
    return prIsOpen(row.state) && (entry === undefined || reviewablePr(row.owner, row.repo, entry));
  }

  function storeStack(owner: string, repo: string, number: number, stack: PrStack | null, hostId: string, previousKey?: string, fetchedAt = Date.now()): void {
    const previous = previousKey === undefined ? stacks.forPr(owner, repo, number) : stacks.get(previousKey);
    if (stack !== null && previous) {
      stack = { ...stack, entries: stack.entries.map((entry) => {
        const old = previous.stack.entries.find((e) => e.number === entry.number);
        return entry.files.length === 0 && entry.changedFiles > 0 && old?.headSha === entry.headSha
          ? { ...entry, files: old.files } : entry;
      }) };
    }
    if (stack === null) {
      if (previous) stacks.remove(previous.key);
    } else {
      stacks.save(owner, repo, stack, hostId, previous?.key, fetchedAt);
    }
    const changed = JSON.stringify(previous?.stack ?? null) !== JSON.stringify(stack);
    // The old cache now records discovery times only. Clear legacy snapshots too.
    for (const n of new Set([number, ...(previous?.stack.entries.map((entry) => entry.number) ?? []), ...(stack?.entries.map((entry) => entry.number) ?? [])])) {
      q.upsertStackCache.run(owner, repo, n, "null", fetchedAt);
      const local = q.reviewByKey.get(owner, repo, n);
      if (changed && local) publish(local.id, "stack");
    }
    if (changed) publish("", "stack");
  }

  function removeStack(key: string): void {
    const tracked = stacks.get(key);
    if (!tracked) throw new Error("stack not found");
    const removed: ReviewRow[] = [];
    db.transaction(() => {
      for (const entry of tracked.stack.entries) {
        q.dismiss.run(tracked.owner, tracked.repo, entry.number);
        const local = q.reviewByKey.get(tracked.owner, tracked.repo, entry.number);
        if (local) { forgetReview(local, true); removed.push(local); }
        q.deleteStackCache.run(tracked.owner, tracked.repo, entry.number);
      }
      stacks.remove(key);
    })();
    for (const row of removed) releaseReview(row, "removed");
    publish("", "stack");
  }

  const stackRefresh = new Map<string, { work: Promise<void>; forced: boolean }>();
  const stackFailures = new Map<string, { at: number; error: unknown }>();
  const reviewSync = new Map<string, { work: Promise<{ review: Review; headChanged: boolean }>; mode: "poll" | "visit" | "force" }>();
  const SYNC_EVERY_MS = 15_000;
  const STACK_FRESH_MS = 60_000;
  const DISCOVERY_EVERY_MS = 60_000;
  const REVIEW_SWEEP_MS = 60_000;
  const DETAILS_EVERY_MS = 10 * 60_000;
  const activeReviews = new Map<string, number>();
  const detailsAge = (id: string) => Date.now() - (activeReviews.get(id) ?? 0) < 90_000 ? 60_000 : DETAILS_EVERY_MS;

  const prKey = (pr: { owner: string; repo: string; number: number }) => `${pr.owner}/${pr.repo}#${pr.number}`;
  const prStatuses = new Map<string, { pr: PrStatus; fetchedAt: number; request: number }>();
  const prMutationRequests = new Map<string, number>();
  let statusRequest = 0;
  let statusScan: Promise<void> | undefined;
  let statusError: string | null = null;

  function rememberStatus(owner: string, repo: string, pr: PrStatus, request: number): PrStatus {
    // A completed merge is permanent, including while an older scan is in flight.
    if (q.reviewByKey.get(owner, repo, pr.number)?.state === "MERGED" && pr.state !== "MERGED") pr = { ...pr, state: "MERGED" };
    const key = prKey({ owner, repo, number: pr.number });
    const previous = prStatuses.get(key);
    if (previous && request < (prMutationRequests.get(key) ?? 0)) return previous.pr;
    if (previous && (previous.pr.updatedAt > pr.updatedAt || previous.pr.updatedAt === pr.updatedAt && previous.request > request)) return previous.pr;
    if (previous && JSON.stringify(previous.pr) === JSON.stringify(pr)) pr = previous.pr;
    prStatuses.set(key, { pr, fetchedAt: Date.now(), request });
    return pr;
  }

  async function readPrStatus(owner: string, repo: string, number: number, hostId: string, force = false): Promise<PrStatus> {
    const key = prKey({ owner, repo, number });
    const cached = () => {
      const entry = prStatuses.get(key);
      return !force && entry && Date.now() - entry.fetchedAt < SYNC_EVERY_MS ? entry.pr : undefined;
    };
    // Saved PRs share the batched scan instead of one request each.
    if (!force && !cached() && q.reviewByKey.get(owner, repo, number) !== undefined) await scanPrStatuses().catch(() => undefined);
    const hit = cached();
    if (hit) return hit;
    const request = ++statusRequest;
    const pr = rememberStatus(owner, repo, await host.call("gh_pr_status", { owner, repo, number }, { hostId }), request);
    reconcileStatus(owner, repo, pr);
    patchStackStatuses(new Map([[key, pr]]));
    return pr;
  }

  function reconcileStatus(owner: string, repo: string, pr: PrStatus): void {
    const row = q.reviewByKey.get(owner, repo, pr.number);
    if (!row) return;
    if (prIsOpen(pr.state) && (pr.headRefOid !== row.head_sha || pr.baseRefOid !== row.base_ref_sha)) {
      // Revision changes bypass the minute prefetch schedule.
      void syncReview(row.id).catch(() => undefined);
    }
    if (row.state === pr.state && row.is_draft === Number(pr.isDraft) && row.title === pr.title && row.review_decision === pr.reviewDecision && row.gh_updated_at === pr.updatedAt) return;
    q.setStatus.run(pr.state, Number(pr.isDraft), pr.title, pr.reviewDecision, pr.updatedAt, Date.now(), Date.now(), row.id);
    detailsRefreshedAt.delete(row.id);
    publish(row.id, !prIsOpen(pr.state) ? "closed" : !prIsOpen(row.state) ? "reopened" : "synced");
  }

  function patchStackStatuses(observed: Map<string, PrStatus>): void {
    for (const tracked of stacks.list()) {
      const next = { ...tracked.stack, entries: tracked.stack.entries.map((entry) => {
        const pr = observed.get(prKey({ ...tracked, number: entry.number }));
        return pr ? { ...entry, title: pr.title, state: pr.state, isDraft: pr.isDraft, merged: pr.state === "MERGED", reviewDecision: pr.reviewDecision,
          mergeable: pr.mergeable, mergeStateStatus: pr.mergeStateStatus ?? null,
          headSha: pr.headRefOid, headRefName: pr.headRefName, baseRefName: pr.baseRefName, url: pr.url,
          additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changedFiles, files: entry.headSha === pr.headRefOid ? entry.files : [] } : entry;
      }) };
      if (JSON.stringify(next) !== JSON.stringify(tracked.stack)) storeStack(tracked.owner, tracked.repo, next.entries[0]?.number ?? 0, next, tracked.hostId, tracked.key, tracked.fetchedAt);
    }
  }

  async function scanPrStatuses(): Promise<void> {
    if (statusScan) return statusScan;
    statusScan = (async () => {
      try {
        const errors: string[] = [];
        const candidates = new Map<string, { owner: string; repo: string; number: number; hostId: string }>();
        const own = cachedOwnPrs();
        if (own?.prs.length) {
          const hostId = await primaryHostId();
          for (const pr of own.prs) candidates.set(prKey(pr), { owner: pr.owner, repo: pr.repo, number: pr.number, hostId });
        }
        for (const tracked of stacks.list()) for (const pr of tracked.stack.entries) {
          if (!pr.merged && pr.state !== "MERGED") candidates.set(prKey({ ...tracked, number: pr.number }), { owner: tracked.owner, repo: tracked.repo, number: pr.number, hostId: tracked.hostId });
        }
        for (const row of q.reviews.all()) if (row.state !== "MERGED") candidates.set(prKey(row), { owner: row.owner, repo: row.repo, number: row.number, hostId: row.host_id });
        const byHost = new Map<string, { owner: string; repo: string; number: number }[]>();
        for (const pr of candidates.values()) {
          if (q.dismissed.get(pr.owner, pr.repo, pr.number)) continue;
          const group = byHost.get(pr.hostId) ?? [];
          group.push({ owner: pr.owner, repo: pr.repo, number: pr.number });
          byHost.set(pr.hostId, group);
        }
        for (const [hostId, refs] of byHost) for (let offset = 0; offset < refs.length; offset += 50) {
          const request = ++statusRequest;
          const result = await host.call("gh_pr_statuses", { prs: refs.slice(offset, offset + 50) }, { hostId });
          errors.push(...result.errors);
          const observed = new Map<string, PrStatus>();
          for (const { owner, repo, ...status } of result.prs) {
            const pr = rememberStatus(owner, repo, status, request);
            observed.set(prKey({ owner, repo, number: pr.number }), pr);
            reconcileStatus(owner, repo, pr);
          }
          patchStackStatuses(observed);
        }
        const error = errors.length ? errors.join("; ").slice(0, 600) : null;
        if (statusError !== error) { statusError = error; publish("", "status"); }
      } catch (cause) {
        const error = errorMessage(cause);
        if (statusError !== error) { statusError = error; publish("", "status"); }
        throw cause;
      } finally { statusScan = undefined; }
    })();
    return statusScan;
  }

  function mergedReview(row: ReviewRow): void {
    const now = Date.now();
    q.setStatus.run("MERGED", 0, row.title, row.review_decision, new Date(now).toISOString(), now, now, row.id);
    prStatuses.delete(prKey(row));
    publish(row.id, "closed");
    void scanPrStatuses().catch(() => undefined);
  }

  let ownPrRefresh: Promise<void> | undefined;
  let ownPrAttemptAt = 0;
  let ownPrError: string | null = null;
  function cachedOwnPrs(): OwnPrs | null {
    const parsed = ownPrsSchema.safeParse(parseJson(q.ownPrsCache.get()?.json ?? "null", null));
    return parsed.success ? parsed.data : null;
  }
  function discoveredPr(pr: OwnPrs["prs"][number]) {
    const status = prStatuses.get(prKey(pr))?.pr;
    return status && status.updatedAt >= pr.updatedAt ? { ...pr, state: status.state, isDraft: status.isDraft, updatedAt: status.updatedAt } : pr;
  }
  async function refreshOwnPrs(): Promise<void> {
    if (ownPrRefresh) return ownPrRefresh;
    if (Date.now() - Math.max(ownPrAttemptAt, q.ownPrsCache.get()?.fetched_at ?? 0) < DISCOVERY_EVERY_MS) return;
    ownPrAttemptAt = Date.now();
    ownPrRefresh = (async () => {
      try {
        const result = await host.call("gh_own_prs", null, { hostId: await primaryHostId() });
        const next = { ...result, prs: result.prs.map(discoveredPr).filter((pr) => prIsOpen(pr.state)) };
        const changed = JSON.stringify(cachedOwnPrs()) !== JSON.stringify(next) || ownPrError !== null;
        q.setOwnPrsCache.run(JSON.stringify(next), Date.now());
        ownPrError = null;
        if (changed) publish("", "own-prs");
      } catch (cause) {
        const error = errorMessage(cause);
        if (ownPrError !== error) { ownPrError = error; publish("", "own-prs"); }
        throw cause;
      } finally { ownPrRefresh = undefined; }
    })();
    return ownPrRefresh;
  }

  function stackFetchedAt(owner: string, repo: string, number: number): number | null {
    return stacks.forPr(owner, repo, number)?.fetchedAt ?? stackCacheRow(owner, repo, number)?.fetched_at ?? null;
  }

  function stackFresh(owner: string, repo: string, number: number): boolean {
    const at = stackFetchedAt(owner, repo, number);
    const interval = stacks.forPr(owner, repo, number) ? STACK_FRESH_MS : REVIEW_SWEEP_MS;
    return at !== null && Date.now() - at < interval;
  }

  async function refreshStack(row: ReviewRow, force = false): Promise<void> {
    const tracked = stacks.forPr(row.owner, row.repo, row.number);
    await refreshStackSnapshot(row.owner, row.repo, row.number, row.host_id, tracked, force);
  }

  async function refreshStackSnapshot(owner: string, repo: string, number: number, hostId: string, tracked: TrackedStack | undefined, force = false): Promise<void> {
    const key = tracked?.key ?? `${owner}/${repo}#${number}`;
    const failure = stackFailures.get(key);
    if (!force && failure && Date.now() - failure.at < SYNC_EVERY_MS) throw failure.error;
    if (!force && !failure && Date.now() - (tracked?.fetchedAt ?? stackFetchedAt(owner, repo, number) ?? 0) < (tracked ? STACK_FRESH_MS : REVIEW_SWEEP_MS)) return;
    const inflight = stackRefresh.get(key);
    if (inflight !== undefined) {
      if (!force || inflight.forced) return inflight.work;
      await inflight.work.catch(() => undefined);
      if (tracked && stacks.get(tracked.key) === undefined) return;
      return refreshStackSnapshot(owner, repo, number, hostId, tracked ? stacks.get(tracked.key) : stacks.forPr(owner, repo, number), true);
    }
    const work = (async () => {
      try {
        const probe = tracked?.stack.entries.find((entry) => entry.state === "OPEN" && !entry.merged) ?? tracked?.stack.entries[0];
        // Use the bulk GraphQL query normally. Fall back to the stable stack number
        // if the probe PR left the stack, so membership changes do not lose tracking.
        let result = await host.call("gh_stack", { owner, repo, number: probe?.number ?? number, stackNumber: null, metadataOnly: !force }, { hostId });
        if (tracked?.stack.number != null && result.stack?.number !== tracked.stack.number) {
          result = await host.call("gh_stack", { owner, repo, number: null, stackNumber: tracked.stack.number, metadataOnly: !force }, { hostId });
        }
        // Removing a stack while a refresh runs must not bring it back.
        if (tracked ? stacks.get(tracked.key) !== undefined : q.reviewByKey.get(owner, repo, number) !== undefined) {
          storeStack(owner, repo, number, result.stack, hostId, tracked?.key);
        }
        stackFailures.delete(key);
      } catch (cause) {
        stackFailures.set(key, { at: Date.now(), error: cause });
        throw cause;
      } finally {
        stackRefresh.delete(key);
      }
    })();
    stackRefresh.set(key, { work, forced: force });
    return work;
  }

  async function ensureStack(row: ReviewRow): Promise<void> {
    if (stackCacheRow(row.owner, row.repo, row.number) === undefined) {
      await refreshStack(row);
      return;
    }
    void refreshStack(row).catch((cause: unknown) => reportSyncError(row.id, cause));
  }

  const stackProbes = new Set<string>();
  function discoverStacks(rows: ReviewRow[]): void {
    const byHost = new Map<string, ReviewRow[]>();
    for (const row of rows) {
      if (stacks.forPr(row.owner, row.repo, row.number) !== undefined) {
        void refreshStack(row).catch((cause: unknown) => reportSyncError(row.id, cause));
      } else if (!stackFresh(row.owner, row.repo, row.number) && !stackProbes.has(row.id)) {
        stackProbes.add(row.id);
        byHost.set(row.host_id, [...byHost.get(row.host_id) ?? [], row]);
      }
    }
    for (const [hostId, group] of byHost) for (let offset = 0; offset < group.length; offset += 50) void probeStacks(hostId, group.slice(offset, offset + 50));
  }

  /** Most PRs have no stack. One batched query finds them, and only stacked or unknown PRs need the full lookup. */
  async function probeStacks(hostId: string, rows: ReviewRow[]): Promise<void> {
    const stacked = new Map<string, boolean | null>();
    try {
      const result = await host.call("gh_stack_probe", { prs: rows.map(({ owner, repo, number }) => ({ owner, repo, number })) }, { hostId });
      for (const pr of result.prs) stacked.set(prKey(pr), pr.stacked);
    } catch { /* Each PR falls back to the full lookup, which records its own failure. */ }
    for (const row of rows) {
      stackProbes.delete(row.id);
      if (stacked.get(prKey(row)) === false) {
        if (q.reviewByKey.get(row.owner, row.repo, row.number) !== undefined && stacks.forPr(row.owner, row.repo, row.number) === undefined) storeStack(row.owner, row.repo, row.number, null, hostId);
      } else void refreshStack(row).catch((cause: unknown) => reportSyncError(row.id, cause));
    }
  }

  function stackViewFor(row: ReviewRow): StackView | null {
    const stack = activePrStack(row.owner, row.repo, cachedPrStack(row.owner, row.repo, row.number));
    if (stack === null) return null;
    const current = stack.entries.find((e) => e.number === row.number);
    if (current === undefined) return null;
    return {
      ...stack,
      currentPosition: current.position,
      entries: stack.entries.map((entry) => {
        const local = q.reviewByKey.get(row.owner, row.repo, entry.number);
        return {
          ...entry,
          files: local?.head_sha === entry.headSha ? cachedFiles(local)?.map((file) => file.path) ?? entry.files : entry.files,
          ...stackEntryStats(local, entry),
          reviewId: local?.id ?? null,
          pendingCount: local === undefined ? 0 : q.pending.all(local.id).length,
          viewedCount: local === undefined ? 0 : q.viewed.all(local.id).length,
        };
      }),
    };
  }

  async function primaryHostId(): Promise<string> {
    const hosts = await bb.sdk.hosts.list();
    const connected = hosts.find((h) => h.status === "connected") ?? hosts[0];
    if (connected === undefined) throw new Error("no bb machine is connected");
    return connected.id;
  }

  // -- repository resolution -------------------------------------------------

  async function locateRepo(owner: string, repo: string): Promise<{ repoPath: string; hostId: string; projectId: string | null }> {
    const projects = await bb.sdk.projects.list();
    for (const project of projects) {
      if (!remoteMatches(project.gitRemoteUrl, owner, repo)) continue;
      const detail = await bb.sdk.projects.get({ projectId: project.id });
      const sources = (detail as { sources?: { type: string; path: string; hostId: string; isDefault: boolean }[] }).sources ?? [];
      const source = sources.find((s) => s.type === "local_path" && s.isDefault) ?? sources.find((s) => s.type === "local_path");
      if (!source) continue;
      const { repoPath } = await host.call("repo_find", { root: source.path, owner, repo }, { hostId: source.hostId });
      if (repoPath) return { repoPath, hostId: source.hostId, projectId: project.id };
    }
    const hostId = await primaryHostId();
    const cloned = await host.call("repo_clone", { owner, repo, dest: "" }, { hostId, timeoutMs: REPO_SETUP_TIMEOUT_MS });
    return { repoPath: cloned.repoPath, hostId, projectId: null };
  }

  // -- open and sync ---------------------------------------------------------

  async function refreshFiles(row: ReviewRow): Promise<ChangedFile[]> {
    const result = await host.call("git_files", { repoPath: row.repo_path, baseSha: row.base_sha, headSha: row.head_sha }, hostOptions(row));
    q.setFilesCache.run(row.id, row.head_sha, row.base_sha, JSON.stringify(result.files));
    return result.files;
  }

  function cachedFiles(row: ReviewRow): ChangedFile[] | null {
    const cache = q.filesCache.get(row.id);
    if (cache === undefined || cache.head_sha !== row.head_sha || cache.base_sha !== row.base_sha) return null;
    return parseJson<ChangedFile[]>(cache.json, []);
  }

  async function filesFor(row: ReviewRow): Promise<ChangedFile[]> {
    return cachedFiles(row) ?? refreshFiles(row);
  }

  function reviewStats(row: ReviewRow) {
    const files = cachedFiles(row);
    return files === null ? { additions: row.additions, deletions: row.deletions } : diffStats(files);
  }

  function stackEntryStats(local: ReviewRow | undefined, entry: Pick<PrStackEntry, "headSha" | "additions" | "deletions">) {
    // A base push can change totals before local Git catches up, with the same head.
    return local?.head_sha === entry.headSha && local.additions === entry.additions && local.deletions === entry.deletions
      ? reviewStats(local) : { additions: entry.additions, deletions: entry.deletions };
  }

  function applyPr(row: ReviewRow, pr: GhPr, prepared: { headSha: string; baseSha: string }): void {
    const now = Date.now();
    q.updateReviewMeta.run(
      pr.title, pr.body, pr.state, pr.isDraft ? 1 : 0, pr.author?.login ?? null, pr.baseRefName, pr.headRefName, prepared.headSha, prepared.baseSha,
      pr.additions, pr.deletions, pr.changedFiles, pr.reviewDecision, pr.mergeable, JSON.stringify(pr.labels), JSON.stringify(pr.checks),
      JSON.stringify(pr.reviewers), JSON.stringify(pr.assignees), JSON.stringify(pr.commits), pr.createdAt,
      pr.updatedAt, now, now, row.id,
    );
    q.setBaseRefSha.run(pr.baseRefOid, row.id);
  }

  const preparingReviews = new Map<string, Promise<Review>>();
  async function openPr(owner: string, repo: string, number: number, background = false): Promise<Review> {
    if (!background) q.undismiss.run(owner, repo, number);
    if (q.dismissed.get(owner, repo, number)) throw new Error("Review was removed");
    const key = prKey({ owner, repo, number });
    const existing = preparingReviews.get(key);
    if (existing) return existing;
    const work = preparePr(owner, repo, number);
    preparingReviews.set(key, work);
    try { return await work; }
    finally { if (preparingReviews.get(key) === work) preparingReviews.delete(key); }
  }

  async function preparePr(owner: string, repo: string, number: number): Promise<Review> {
    const existing = q.reviewByKey.get(owner, repo, number);
    if (existing !== undefined) {
      if (!reviewIsActive(existing)) await readPrStatus(owner, repo, number, existing.host_id, true);
      const row = requireReview(existing.id);
      if (!reviewIsActive(row)) throw new Error(`PR #${number} is already merged or closed`);
      void syncReview(existing.id).catch(() => undefined);
      return toReview(row);
    }
    const located = await locateRepo(owner, repo);
    const pr = await readPrStatus(owner, repo, number, located.hostId);
    if (!prIsOpen(pr.state)) throw new Error(`PR #${number} is already merged or closed`);
    const prepared = await host.call(
      "repo_prepare",
      { repoPath: located.repoPath, number, headSha: pr.headRefOid, baseRefName: pr.baseRefName },
      { hostId: located.hostId, timeoutMs: REPO_SETUP_TIMEOUT_MS },
    );
    if (q.dismissed.get(owner, repo, number)) throw new Error("Review was removed");
    const id = newId();
    const now = Date.now();
    q.insertReview.run(id, owner, repo, number, pr.title, pr.url, located.hostId, located.repoPath, located.projectId, now, now, now);
    applyPr(requireReview(id), { ...pr, checks: [], labels: [], reviewers: [], assignees: [], commits: [] }, prepared);
    const latest = prStatuses.get(prKey({ owner, repo, number }))?.pr;
    if (latest) reconcileStatus(owner, repo, latest);
    const row = requireReview(id);
    await refreshFiles(row);
    await refreshStack(row);
    if (!reviewIsActive(row)) throw new Error(`PR #${number} is already merged or closed`);
    publish(id, "opened");
    return toReview(row);
  }

  async function openReview(ref: string): Promise<Review> {
    const parsed = parseOpenRef(ref);
    if (parsed === null) throw new Error("Give a PR URL, owner/repo#123, owner/repo/pull/123, or owner/repo/stack/N");
    if (parsed.kind === "stack") {
      const located = await locateRepo(parsed.owner, parsed.repo);
      const result = await host.call(
        "gh_stack",
        { owner: parsed.owner, repo: parsed.repo, number: null, stackNumber: parsed.stackNumber, metadataOnly: true },
        { hostId: located.hostId },
      );
      if (result.stack === null || result.stack.entries.length === 0) {
        throw new Error(`no GitHub stack #${parsed.stackNumber} in ${parsed.owner}/${parsed.repo}`);
      }
      const active = activePrStack(parsed.owner, parsed.repo, result.stack);
      if (active === null) throw new Error(`No open pull requests remain in stack #${parsed.stackNumber}`);
      storeStack(parsed.owner, parsed.repo, result.stack.entries[0].number, result.stack, located.hostId);
      const pick = active.entries[0];
      return openPr(parsed.owner, parsed.repo, pick.number);
    }
    return openPr(parsed.owner, parsed.repo, parsed.number);
  }

  async function syncReview(reviewId: string, mode: "poll" | "visit" | "force" = "poll"): Promise<{ review: Review; headChanged: boolean }> {
    const inflight = reviewSync.get(reviewId);
    if (inflight !== undefined) {
      if (mode === "poll") {
        const result = await inflight.work;
        const row = requireReview(reviewId);
        const latest = prStatuses.get(prKey(row))?.pr;
        if (latest && prIsOpen(latest.state) && (latest.headRefOid !== row.head_sha || latest.baseRefOid !== row.base_ref_sha)) return syncReview(reviewId);
        return result;
      }
      if (inflight.mode === "force" || mode === inflight.mode) return inflight.work;
      await inflight.work.catch(() => undefined);
      return syncReview(reviewId, mode);
    }
    const work = (async () => {
      try {
        const result = await syncReviewOnce(reviewId, mode);
        if (syncErrors.delete(reviewId)) publish(reviewId, "sync-error");
        return result;
      } catch (cause) {
        reportSyncError(reviewId, cause);
        throw cause;
      } finally {
        reviewSync.delete(reviewId);
      }
    })();
    reviewSync.set(reviewId, { work, mode });
    return work;
  }

  async function syncReviewOnce(reviewId: string, mode: "poll" | "visit" | "force"): Promise<{ review: Review; headChanged: boolean }> {
    const force = mode === "force";
    const freshRead = mode !== "poll";
    const row = requireReview(reviewId);
    const known = prStatuses.get(prKey(row))?.pr;
    const changedRefs = known !== undefined && (known.headRefOid !== row.head_sha || known.baseRefOid !== row.base_ref_sha);
    if (!freshRead && !changedRefs && !syncErrors.has(reviewId) && detailsRefreshedAt.has(reviewId) && Date.now() - row.synced_at < SYNC_EVERY_MS && stackFresh(row.owner, row.repo, row.number)) {
      return { review: toReview(row), headChanged: false };
    }
    const pr = await readPrStatus(row.owner, row.repo, row.number, row.host_id, freshRead);
    const wasOpen = prIsOpen(row.state);
    if (!prIsOpen(pr.state)) {
      const now = Date.now();
      if (pr.state !== row.state || pr.isDraft !== (row.is_draft === 1) || pr.title !== row.title || pr.reviewDecision !== row.review_decision || pr.updatedAt !== row.gh_updated_at) {
        q.setStatus.run(pr.state, pr.isDraft ? 1 : 0, pr.title, pr.reviewDecision, pr.updatedAt, now, now, row.id);
        publish(row.id, "synced");
      } else {
        q.setSyncedAt.run(now, row.id);
      }
      if (wasOpen) publish(row.id, "closed");
      await refreshStack(row, force);
      return { review: toReview(requireReview(reviewId)), headChanged: false };
    }
    const headChanged = pr.headRefOid !== row.head_sha;
    const baseMoved = pr.baseRefName !== row.base_ref || pr.baseRefOid !== row.base_ref_sha;
    const touched = freshRead || syncErrors.has(reviewId) || headChanged || baseMoved || pr.updatedAt !== row.gh_updated_at || pr.title !== row.title || pr.body !== row.body || pr.state !== row.state || pr.isDraft !== (row.is_draft === 1) || (pr.reviewDecision ?? null) !== row.review_decision || q.threadsCache.get(row.id) === undefined;
    const detailsDue = Date.now() - (detailsRefreshedAt.get(reviewId) ?? 0) >= detailsAge(reviewId);
    if (!touched && !detailsDue) {
      q.setSyncedAt.run(Date.now(), row.id);
      await refreshStack(row);
      return { review: toReview(requireReview(reviewId)), headChanged: false };
    }
    const prepared = force || headChanged || baseMoved
      ? await host.call(
          "repo_prepare",
          { repoPath: row.repo_path, number: row.number, headSha: pr.headRefOid, baseRefName: pr.baseRefName },
          { ...hostOptions(row), timeoutMs: REPO_SETUP_TIMEOUT_MS },
        )
      : { headSha: pr.headRefOid, baseSha: row.base_sha };
    if (prStatuses.get(prKey(row))?.pr !== pr) return { review: toReview(requireReview(reviewId)), headChanged: false };
    const retainedDetails = {
      labels: parseJson<Review["labels"]>(row.labels_json, []),
      checks: parseJson<Review["checks"]>(row.checks_json, []),
      reviewers: parseJson<Review["reviewers"]>(row.reviewers_json, []),
      assignees: parseJson<Review["assignees"]>(row.assignees_json, []),
      commits: parseJson<Review["commits"]>(row.commits_json, []),
    };
    applyPr(row, { ...pr, ...retainedDetails }, prepared);
    const fresh = requireReview(reviewId);
    if (force || headChanged || baseMoved || cachedFiles(fresh) === null) await refreshFiles(fresh);
    if (headChanged || baseMoved) void warmReview(fresh).catch((cause) => reportSyncError(row.id, cause));
    // Publish the new diff before slower checks, commits and conversation queries.
    publish(reviewId, wasOpen ? "synced" : "reopened");
    const details = await host.call("gh_pr_details", {
      owner: row.owner, repo: row.repo, number: row.number,
      includeCommits: force || commitsRefreshedHead.get(reviewId) !== pr.headRefOid,
    }, hostOptions(row));
    if (prStatuses.get(prKey(row))?.pr !== pr) return { review: toReview(requireReview(reviewId)), headChanged };
    applyPr(fresh, { ...pr, ...details, commits: details.commits ?? retainedDetails.commits }, prepared);
    detailsRefreshedAt.set(reviewId, Date.now());
    if (details.commits !== null) commitsRefreshedHead.set(reviewId, pr.headRefOid);
    await refreshThreads(fresh);
    await reanchorNotes(fresh);
    await refreshConversation(fresh);
    await refreshStack(fresh, force);
    publish(reviewId, wasOpen ? "synced" : "reopened");
    return { review: toReview(q.review.get(reviewId) ?? fresh), headChanged };
  }

  /** After a push, move open notes to the line whose content they were written against, or mark them stale. */
  async function reanchorNotes(row: ReviewRow): Promise<void> {
    const notes = q.notes.all(row.id).filter((n) => (n.state === "open" || n.state === "stale") && n.head_sha !== row.head_sha);
    if (notes.length === 0) return;
    const contents = new Map<string, string[] | null>();
    const now = Date.now();
    for (const note of notes) {
      const lines = await fileLines(row, note.path, note.side === "LEFT" ? "LEFT" : "RIGHT", contents);
      let found: number | null = null;
      if (lines !== null && note.anchor_hash !== null) {
        const window = 300;
        let best = Number.POSITIVE_INFINITY;
        for (let i = Math.max(0, note.line - 1 - window); i < Math.min(lines.length, note.line - 1 + window); i++) {
          if (anchorHash(lines[i]) === note.anchor_hash && Math.abs(i + 1 - note.line) < best) {
            best = Math.abs(i + 1 - note.line);
            found = i + 1;
          }
        }
      }
      if (found === null) {
        q.setNoteState.run("stale", now, note.id);
      } else {
        const span = note.start_line === null ? null : note.line - note.start_line;
        q.setNoteLine.run(found, span === null ? null : Math.max(1, found - span), row.head_sha, now, note.id);
        if (note.state === "stale") q.setNoteState.run("open", now, note.id);
      }
    }
    publish(row.id, "notes");
  }

  async function refreshThreads(row: ReviewRow): Promise<GhThread[]> {
    const result = await host.call("gh_threads", { owner: row.owner, repo: row.repo, number: row.number }, hostOptions(row));
    q.setThreadsCache.run(row.id, JSON.stringify({ version: 2, threads: result.threads }), Date.now());
    publish(row.id, "threads");
    return result.threads;
  }

  async function refreshConversation(row: ReviewRow): Promise<void> {
    const result = await host.call("gh_conversation", { owner: row.owner, repo: row.repo, number: row.number }, hostOptions(row));
    q.setConversationCache.run(row.id, JSON.stringify({ ...result, version: 2 }), Date.now());
    publish(row.id, "conversation");
  }

  function cachedThreads(row: ReviewRow): GhThread[] | null {
    const cache = q.threadsCache.get(row.id);
    if (cache === undefined) return null;
    const stored = parseJson<{ version?: number; threads?: GhThread[] } | null>(cache.json, null);
    return stored?.version === 2 && Array.isArray(stored.threads) ? stored.threads : null;
  }

  function cachedConversation(row: ReviewRow) {
    const cache = q.conversationCache.get(row.id);
    const stored = parseJson<{ version?: number; comments: z.infer<typeof ghIssueCommentSchema>[]; reviews: z.infer<typeof ghReviewSchema>[]; events: z.infer<typeof ghEventSchema>[] } | null>(cache?.json ?? "null", null);
    return stored?.version === 2 && Array.isArray(stored.events) ? { comments: stored.comments, reviews: stored.reviews, events: stored.events, fetchedAt: cache!.fetched_at } : null;
  }

  // Entries saved in an older shape are treated as missing and read again from GitHub.
  function cachedMergeOptions(row: ReviewRow) {
    const parsed = mergeOptionsSchema.safeParse(reads.peek(row.id, "merge-options"));
    return parsed.success ? parsed.data : null;
  }

  function mergeOptionsFor(row: ReviewRow, { fresh = false, freshPolicy = fresh }: { fresh?: boolean; freshPolicy?: boolean } = {}) {
    return reads.read(row.id, "merge-options", () => host.call("gh_merge_options", { owner: row.owner, repo: row.repo, number: row.number, freshPolicy }, hostOptions(row)), detailsAge(row.id), fresh || cachedMergeOptions(row) === null);
  }

  function descriptionFor(row: ReviewRow, fresh = false) {
    return reads.read(row.id, "description", () => host.call("gh_description", { owner: row.owner, repo: row.repo, number: row.number }, hostOptions(row)), detailsAge(row.id), fresh);
  }

  function refreshOnVisit(row: ReviewRow) {
    activeReviews.set(row.id, Date.now());
    void syncReview(row.id, "visit").catch(() => undefined);
    void Promise.allSettled([mergeOptionsFor(row, { fresh: true, freshPolicy: false }), descriptionFor(row, true)]);
  }

  const patchKey = (base: string, head: string, path: string, oldPath: string | null) => JSON.stringify(["patch", base, head, path, oldPath]);
  function patchFor(row: ReviewRow, base: string, head: string, path: string, oldPath: string | null) {
    return reads.read(row.id, patchKey(base, head, path, oldPath), () => host.call("git_patch", { repoPath: row.repo_path, baseSha: base, headSha: head, path, oldPath }, hostOptions(row)), Infinity);
  }

  function fileAt(row: ReviewRow, sha: string, path: string) {
    return reads.read(row.id, JSON.stringify(["file", sha, path]), () => host.call("git_show", { repoPath: row.repo_path, sha, path }, hostOptions(row)), Infinity);
  }

  async function warmReview(row: ReviewRow) {
    const files = (cachedFiles(row) ?? []).filter((file) => !file.binary);
    await Promise.all(Array.from({ length: 2 }, async () => {
      while (files.length && q.review.get(row.id)) {
        const file = files.shift()!;
        await patchFor(row, row.base_sha, row.head_sha, file.path, file.oldPath);
        if (/\.(md|markdown)$/i.test(file.path)) await Promise.all([
          fileAt(row, row.base_sha, file.oldPath ?? file.path), fileAt(row, row.head_sha, file.path),
        ]);
      }
    }));
  }

  // -- read model ------------------------------------------------------------

  /** Mark pending comments whose path or line is gone from the current diff. */
  async function pendingFor(row: ReviewRow, files: ChangedFile[]): Promise<PendingComment[]> {
    const rows = q.pending.all(row.id);
    if (rows.length === 0) return [];
    const hunksByPath = new Map<string, { old: Set<number>; new: Set<number> } | null>();
    const out: PendingComment[] = [];
    for (const pending of rows) {
      const file = fileForPath(files, pending.path);
      let stale = file === undefined || file.binary;
      if (!stale && file !== undefined) {
        let hunks = hunksByPath.get(file.path);
        if (hunks === undefined) {
          const result = await patchFor(row, row.base_sha, row.head_sha, file.path, file.oldPath);
          hunks = result.patch.trim() === "" ? null : hunkLineNumbers(result.patch);
          hunksByPath.set(file.path, hunks);
        }
        stale = hunks === null || !pendingHitsDiff(hunks, pending.side, pending.line, pending.start_line);
      }
      out.push({ ...toPending(pending, stale), path: file?.path ?? pending.path });
    }
    return out;
  }

  async function reviewDetail(reviewId: string, path?: string, prefetch = false) {
    const row = requireReview(reviewId);
    if (!reviewIsActive(row)) throw new Error("closed");
    if (!prefetch) {
      activeReviews.set(reviewId, Date.now());
      void syncReview(reviewId).catch(() => undefined);
      void Promise.allSettled([mergeOptionsFor(row), descriptionFor(row)]);
    }
    await ensureStack(row);
    const files = await filesFor(row);
    const viewed = new Set(q.viewed.all(row.id).map((v) => v.path));
    const storedThreads = cachedThreads(row);
    const threads = storedThreads === null || storedThreads.some((thread) => thread.comments.some((comment) => typeof comment.canEdit !== "boolean"))
      ? await refreshThreads(row) : storedThreads;
    const pending = await pendingFor(row, files);
    const perPath = new Map<string, { threads: number; unresolved: number; pending: number }>();
    const bump = (p: string, field: "threads" | "unresolved" | "pending") => {
      const entry = perPath.get(p) ?? { threads: 0, unresolved: 0, pending: 0 };
      entry[field]++;
      perPath.set(p, entry);
    };
    for (const t of threads) {
      const path = fileForPath(files, t.path)?.path ?? t.path;
      bump(path, "threads");
      if (!t.isResolved) bump(path, "unresolved");
    }
    for (const p of pending) bump(fileForPath(files, p.path)?.path ?? p.path, "pending");
    return {
      review: { ...toReview(row), ...diffStats(files) },
      files: files.map((f) => {
        const counts = perPath.get(f.path) ?? { threads: 0, unresolved: 0, pending: 0 };
        return { ...f, viewed: viewed.has(f.path), threadCount: counts.threads, unresolvedCount: counts.unresolved, pendingCount: counts.pending };
      }),
      pending,
      threads,
      notes: q.notes.all(row.id).map(toNote),
      syncError: syncErrors.get(reviewId) ?? null,
      seen: seenState(row),
      stack: stackViewFor(row),
      mergeOptions: cachedMergeOptions(row),
      description: reads.peek<{ body: string; canEdit: boolean }>(row.id, "description"),
      conversation: cachedConversation(row),
      initialPatch: (() => {
        const file = files.find((file) => file.path === path) ?? files[0];
        if (!file) return null;
        const cached = reads.peek<{ patch: string }>(row.id, patchKey(row.base_sha, row.head_sha, file.path, file.oldPath));
        const oldFile = reads.peek<{ content: string | null }>(row.id, JSON.stringify(["file", row.base_sha, file.oldPath ?? file.path]));
        const newFile = reads.peek<{ content: string | null }>(row.id, JSON.stringify(["file", row.head_sha, file.path]));
        if (!cached) return null;
        const initial = { path: file.path, patch: cached.patch, contents: oldFile && newFile ? { oldContent: oldFile.content ?? "", newContent: newFile.content ?? "" } : null };
        // Large files still load individually without making the whole page response oversized.
        if (Buffer.byteLength(JSON.stringify(initial)) > 2 * 1024 * 1024) initial.contents = null;
        return Buffer.byteLength(JSON.stringify(initial)) > 2 * 1024 * 1024 ? null : initial;
      })(),
    };
  }

  function seenState(row: ReviewRow): { prevHead: string | null; seenHead: string | null } {
    const s = q.seen.get(row.id);
    return { prevHead: s?.prev_head_sha ?? null, seenHead: s?.seen_head_sha ?? null };
  }

  /** Called when the review page opens. A new head moves the old one into prevHead, which marks "new since you last looked". */
  function markSeen(row: ReviewRow): { prevHead: string | null; seenHead: string | null } {
    const s = q.seen.get(row.id);
    if (s === undefined) q.upsertSeen.run(row.id, row.head_sha, null, Date.now());
    else if (s.seen_head_sha !== row.head_sha) q.upsertSeen.run(row.id, row.head_sha, s.seen_head_sha, Date.now());
    return seenState(row);
  }

  // -- commits -----------------------------------------------------------------

  const commitCache = new Map<string, CommitInfo>();

  async function commitInfo(row: ReviewRow, sha: string): Promise<CommitInfo> {
    const key = `${row.id}:${sha}`;
    const cached = commitCache.get(key);
    if (cached !== undefined) return cached;
    const info = await host.call("git_commit", { repoPath: row.repo_path, sha }, hostOptions(row));
    commitCache.set(key, info);
    return info;
  }

  async function commitRange(row: ReviewRow, to: string, from: string | undefined, inclusive: boolean) {
    const info = await commitInfo(row, to);
    let base: string;
    if (from === undefined) base = info.parents[0] ?? row.base_sha;
    else if (inclusive) base = (await commitInfo(row, from)).parents[0] ?? row.base_sha;
    else base = from;
    const files = await host.call("git_files", { repoPath: row.repo_path, baseSha: base, headSha: info.sha }, hostOptions(row));
    // The PR's commit list, oldest first, tells which commits the range covers.
    const list = parseJson<Review["commits"]>(row.commits_json, []);
    const toIndex = list.findIndex((c) => c.sha === info.sha || c.sha.startsWith(to) || info.sha.startsWith(c.sha));
    let commits: CommitInfo[] = [info];
    if (from !== undefined && toIndex !== -1) {
      const fromIndex = list.findIndex((c) => c.sha === from || c.sha.startsWith(from) || from.startsWith(c.sha));
      const start = fromIndex === -1 ? 0 : inclusive ? fromIndex : fromIndex + 1;
      const slice = list.slice(Math.min(start, toIndex), toIndex + 1);
      commits = await Promise.all(slice.map((c) => commitInfo(row, c.sha)));
    }
    return { base, head: info.sha, info, commits, files: files.files };
  }

  // -- private notes ----------------------------------------------------------

  async function fileLines(row: ReviewRow, path: string, side: "LEFT" | "RIGHT", cache: Map<string, string[] | null>): Promise<string[] | null> {
    const key = `${side}:${path}`;
    if (!cache.has(key)) {
      const file = fileForPath(await filesFor(row), path);
      const targetPath = side === "LEFT" ? file?.oldPath ?? path : file?.path ?? path;
      const shown = await host.call("git_show", { repoPath: row.repo_path, sha: side === "LEFT" ? row.base_sha : row.head_sha, path: targetPath }, hostOptions(row));
      cache.set(key, shown.content === null ? null : shown.content.split("\n"));
    }
    return cache.get(key) ?? null;
  }

  interface NoteInput { path: string; line: number; startLine: number | null; side: "LEFT" | "RIGHT"; body: string }

  async function insertNotes(row: ReviewRow, inputs: NoteInput[]): Promise<Note[]> {
    const cache = new Map<string, string[] | null>();
    const existing = q.notes.all(row.id);
    const out: Note[] = [];
    const now = Date.now();
    for (const n of inputs) {
      // Do not add the same note twice to the same side and line.
      if (existing.some((e) => e.path === n.path && e.line === n.line && e.side === n.side && e.body === n.body && e.state !== "dismissed")) continue;
      const lines = await fileLines(row, n.path, n.side, cache);
      if (lines !== null && n.line > lines.length) continue;
      const anchor = lines === null ? null : anchorHash(lines[n.line - 1] ?? "");
      const id = newId();
      q.insertNote.run(id, row.id, row.head_sha, n.path, n.line, n.startLine, n.side, "question", "low", "", n.body, null, "me", null, anchor, now, now);
      const inserted = q.noteById.get(id);
      if (inserted !== undefined) out.push(toNote(inserted));
    }
    return out;
  }

  // -- GitHub write paths ----------------------------------------------------

  async function submitReview(reviewId: string, event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES", body: string): Promise<{ url: string | null; posted: number; dropped: number }> {
    const row = requireReview(reviewId);
    const pending = await pendingFor(row, await filesFor(row));
    const live = pending.filter((p) => !p.stale);
    if (event === "REQUEST_CHANGES" && body.trim() === "") throw new Error("Add a review summary when requesting changes");
    if (event === "COMMENT" && live.length === 0 && body.trim() === "") {
      throw new Error(pending.length > 0
        ? "pending comments no longer sit on the current diff. Remove them, or add a review body."
        : "nothing to submit: add comments or a review body");
    }
    const result = await host.call(
      "gh_submit_review",
      {
        owner: row.owner,
        repo: row.repo,
        number: row.number,
        commitId: row.head_sha,
        event,
        body,
        comments: live.map((p) => ({ path: p.path, line: p.line, side: p.side, startLine: p.startLine, body: p.body })),
      },
      hostOptions(row),
    );
    // Preserve stale drafts, new drafts, and edits made while the request was in flight.
    for (const sent of live) {
      const current = q.pendingById.get(sent.id);
      if (current?.body === sent.body) q.deletePending.run(sent.id);
    }
    await refreshThreads(row).catch((cause: unknown) => reportSyncError(row.id, cause));
    publish(row.id, "pending");
    return { url: result.url, posted: live.length, dropped: pending.length - live.length };
  }

  // -- RPC -------------------------------------------------------------------

  async function performPrAction({ owner, repo, number, action }: z.infer<typeof prActionSchema>) {
    const ref = { owner, repo, number };
    const row = q.reviewByKey.get(owner, repo, number);
    const hostId = row?.host_id ?? stacks.forPr(owner, repo, number)?.hostId ?? await primaryHostId();
    const current = await readPrStatus(owner, repo, number, hostId, true);
    if (!prIsOpen(current.state)) throw new Error("Only an open pull request can be closed or have its draft state changed.");
    let next = current;
    if (action === "close") {
      await host.call("gh_close", ref, { hostId });
      next = { ...current, state: "CLOSED" };
    } else {
      const result = await host.call("gh_set_draft", { ...ref, draft: action === "draft" }, { hostId });
      next = { ...current, isDraft: result.isDraft };
    }
    // Commit accepted mutations locally without depending on another GitHub read.
    const latest = prStatuses.get(prKey(ref))?.pr ?? current;
    next = action === "close" ? { ...latest, state: "CLOSED" } : { ...latest, isDraft: next.isDraft };
    const request = ++statusRequest;
    prMutationRequests.set(prKey(ref), request);
    next = rememberStatus(owner, repo, next, request);
    const ownCache = q.ownPrsCache.get();
    const own = cachedOwnPrs();
    if (own && ownCache) q.setOwnPrsCache.run(JSON.stringify({ ...own, prs: own.prs.map((pr) => prKey(pr) === prKey(ref)
      ? { ...pr, state: next.state, isDraft: next.isDraft, updatedAt: next.updatedAt } : pr) }), ownCache.fetched_at);
    patchStackStatuses(new Map([[prKey(ref), next]]));
    reconcileStatus(owner, repo, next);
    if (row && action !== "close") void mergeOptionsFor(row, { fresh: true }).catch(() => undefined);
    publish(row?.id ?? "", action === "close" ? "closed" : "draft");
    return { ok: true as const };
  }

  async function listReviews() {
    const refreshing = refreshOwnPrs().catch(() => undefined);
    if (cachedOwnPrs() === null) await refreshing;
    const own = cachedOwnPrs();
    const rows = q.reviews.all();
    const discovered = (own?.prs ?? []).map(discoveredPr);
    const owned = new Map(discovered.map((pr) => [prKey(pr), pr]));
    discoverStacks(rows.filter((row) => prIsOpen(row.state)));
    return {
      discoveryError: ownPrError ?? statusError,
      reviews: [
        ...stacks.list().flatMap((tracked): ReviewSummary[] => {
          const stack = activePrStack(tracked.owner, tracked.repo, tracked.stack);
          // Match gh's immediately mergeable states, including nonblocking check failures.
          const mergeReady = stack !== null && stack.entries.every((entry) => !entry.isDraft
            && (entry.reviewDecision === "APPROVED" || entry.reviewDecision === null)
            && entry.mergeable === "MERGEABLE" && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(entry.mergeStateStatus ?? ""));
          return stack?.entries.map((entry) => {
            const local = q.reviewByKey.get(tracked.owner, tracked.repo, entry.number);
            const activity = owned.get(prKey({ owner: tracked.owner, repo: tracked.repo, number: entry.number }))?.updatedAt ?? local?.gh_updated_at;
            return {
              id: local?.id ?? null, owner: tracked.owner, repo: tracked.repo,
              number: entry.number, title: entry.title, state: entry.state,
              isDraft: entry.isDraft, reviewDecision: entry.reviewDecision, headSha: entry.headSha,
              ...stackEntryStats(local, entry),
              pendingCount: local ? q.pending.all(local.id).length : 0,
              updatedAt: Date.parse(activity ?? "") || tracked.openedAt,
              stack: { number: stack.number, position: entry.position, size: stack.entries.length, key: tracked.key, mergeReady },
            };
          }) ?? [];
        }),
        ...discovered.filter((pr) => reviewablePr(pr.owner, pr.repo, pr) && cachedPrStack(pr.owner, pr.repo, pr.number) === null && !q.dismissed.get(pr.owner, pr.repo, pr.number)).map((pr): ReviewSummary => {
          const local = q.reviewByKey.get(pr.owner, pr.repo, pr.number);
          return {
            ...pr, id: local?.id ?? null, ...stackEntryStats(local, pr),
            pendingCount: local ? q.pending.all(local.id).length : 0,
            updatedAt: Date.parse(pr.updatedAt), stack: null,
          };
        }),
        ...rows.filter((row) => prIsOpen(row.state) && cachedPrStack(row.owner, row.repo, row.number) === null && !owned.has(prKey(row))).map((row) => ({
          id: row.id,
          owner: row.owner,
          repo: row.repo,
          number: row.number,
          title: row.title,
          state: row.state,
          isDraft: row.is_draft === 1,
          reviewDecision: row.review_decision,
          headSha: row.head_sha,
          ...reviewStats(row),
          pendingCount: q.pending.all(row.id).length,
          updatedAt: Date.parse(row.gh_updated_at) || row.created_at,
          stack: null,
        })),
      ].sort((a, b) => b.updatedAt - a.updatedAt),
    };
  }

  bb.rpc.register(rpcContract, {
    render_failure: ({ view, kind, frames }) => {
      bb.log.warn(`render failure in ${view}: ${kind} ${frames.join(" ")}`);
      return null;
    },
    reviews_list: listReviews,
    reviews_open: async ({ ref }) => ({ review: await openReview(ref) }),
    reviews_get: ({ reviewId, path, prefetch }) => reviewDetail(reviewId, path, prefetch),
    reviews_refresh: ({ reviewId }) => { refreshOnVisit(requireReview(reviewId)); return { ok: true as const }; },
    reviews_sync: ({ reviewId }) => syncReview(reviewId, "force"),
    pr_action: performPrAction,
    reviews_remove: async (input) => {
      const { owner, repo, number } = "reviewId" in input ? requireReview(input.reviewId) : input;
      const row = q.reviewByKey.get(owner, repo, number);
      const tracked = stacks.forPr(owner, repo, number);
      if (tracked) removeStack(tracked.key);
      else if (row) dropReview(row, { dismiss: true, reason: "removed" });
      else { q.dismiss.run(owner, repo, number); publish("", "removed"); }
      return { ok: true as const };
    },
    stacks_remove: ({ key }) => { removeStack(key); return { ok: true as const }; },
    review_patch: async ({ reviewId, path, revision }) => {
      const row = requireReview(reviewId);
      const files = await filesFor(row);
      const file = files.find((f) => f.path === path) ?? null;
      const result = await patchFor(row, revision?.base ?? row.base_sha, revision?.head ?? row.head_sha, path, revision ? revision.oldPath : file?.oldPath ?? null);
      return { patch: result.patch, file };
    },
    review_file: async ({ reviewId, path, side }) => {
      const row = requireReview(reviewId);
      const files = await filesFor(row);
      const file = files.find((f) => f.path === path);
      const targetPath = side === "old" ? file?.oldPath ?? path : path;
      const sha = side === "old" ? row.base_sha : row.head_sha;
      return fileAt(row, sha, targetPath);
    },
    review_conversation: async ({ reviewId, refresh }) => {
      const row = requireReview(reviewId);
      const cache = q.conversationCache.get(row.id);
      if (cache !== undefined && !refresh) {
        const stored = parseJson<{ comments: z.infer<typeof ghIssueCommentSchema>[]; reviews: z.infer<typeof ghReviewSchema>[]; events?: z.infer<typeof ghEventSchema>[]; version?: number } | null>(cache.json, null);
        if (stored?.version === 2 && stored.events !== undefined && [...stored.comments, ...stored.reviews].every((comment) => typeof comment.canEdit === "boolean" && typeof comment.nodeId === "string")) {
          return { ...stored, events: stored.events, fetchedAt: cache.fetched_at };
        }
      }
      const result = await host.call("gh_conversation", { owner: row.owner, repo: row.repo, number: row.number }, hostOptions(row));
      q.setConversationCache.run(row.id, JSON.stringify({ ...result, version: 2 }), Date.now());
      return { ...result, fetchedAt: Date.now() };
    },
    review_threads_refresh: async ({ reviewId }) => ({ threads: await refreshThreads(requireReview(reviewId)) }),
    review_description: ({ reviewId }) => descriptionFor(requireReview(reviewId)),
    review_merge_options: ({ reviewId, refresh }) => mergeOptionsFor(requireReview(reviewId), { fresh: refresh }),
    review_merge: async ({ reviewId, ...input }) => {
      const row = requireReview(reviewId);
      const result = await host.call("gh_merge", { owner: row.owner, repo: row.repo, number: row.number, ...input }, hostOptions(row));
      if (result.status === "merged") mergedReview(row);
      return result;
    },
    review_merge_result: async ({ reviewId, requestId }) => {
      const row = requireReview(reviewId);
      const result = await host.call("gh_merge_result", { owner: row.owner, repo: row.repo, number: row.number, requestId }, hostOptions(row));
      if (result.status === "merged") mergedReview(row);
      return result;
    },
    review_edit_body: async ({ reviewId, ...input }) => {
      const row = requireReview(reviewId);
      const result = await host.call("gh_edit_body", { owner: row.owner, repo: row.repo, number: row.number, ...input }, hostOptions(row));
      // Update the local read model after GitHub accepts the edit. A later
      // refresh failure must not turn a successful save into a failed save.
      if (input.target.kind === "description") {
        q.setBody.run(result.body, Date.now(), row.id);
        const previous = reads.peek<{ canEdit: boolean }>(row.id, "description");
        reads.update(row.id, "description", { body: result.body, canEdit: previous?.canEdit ?? true });
        publish(row.id, "description");
      } else if (input.target.kind === "inline") {
        const id = input.target.id;
        const threads = (cachedThreads(row) ?? []).map((thread) => ({ ...thread, comments: thread.comments.map((comment) => comment.id === id ? { ...comment, body: result.body } : comment) }));
        q.setThreadsCache.run(row.id, JSON.stringify({ version: 2, threads }), Date.now());
        publish(row.id, "threads");
      } else {
        const cached = q.conversationCache.get(row.id);
        const conversation = z.object({ comments: z.array(ghIssueCommentSchema), reviews: z.array(ghReviewSchema), events: z.array(ghEventSchema).default([]) }).parse(parseJson(cached?.json ?? null, { comments: [], reviews: [] }));
        const id = input.target.id;
        conversation.comments = conversation.comments.map((comment) => comment.nodeId === id ? { ...comment, body: result.body } : comment);
        conversation.reviews = conversation.reviews.map((review) => review.nodeId === id ? { ...review, body: result.body } : review);
        q.setConversationCache.run(row.id, JSON.stringify({ ...conversation, version: 2 }), Date.now());
        publish(row.id, "conversation");
      }
      return result;
    },
    viewed_set: ({ reviewId, path, viewed }) => {
      if (viewed) q.setViewed.run(reviewId, path, Date.now());
      else q.unsetViewed.run(reviewId, path);
      publish(reviewId, "viewed");
      return { ok: true as const };
    },
    pending_add: ({ reviewId, path, line, startLine, side, body }) => {
      requireReview(reviewId);
      const id = newId();
      q.insertPending.run(id, reviewId, path, line, startLine ?? null, side, body, Date.now());
      publish(reviewId, "pending");
      const row = q.pendingById.get(id);
      if (row === undefined) throw new Error("pending vanished");
      return { pending: toPending(row) };
    },
    pending_update: ({ id, body }) => {
      q.updatePending.run(body, id);
      const row = q.pendingById.get(id);
      if (row === undefined) throw new Error("pending comment not found");
      publish(row.review_id, "pending");
      return { pending: toPending(row) };
    },
    pending_delete: ({ id }) => {
      const row = q.pendingById.get(id);
      q.deletePending.run(id);
      if (row !== undefined) publish(row.review_id, "pending");
      return { ok: true as const };
    },
    pending_clear: async ({ reviewId }) => {
      const row = requireReview(reviewId);
      const stale = (await pendingFor(row, await filesFor(row))).filter((p) => p.stale);
      for (const pending of stale) q.deletePending.run(pending.id);
      if (stale.length > 0) publish(row.id, "pending");
      return { removed: stale.length };
    },
    review_submit: ({ reviewId, event, body }) => submitReview(reviewId, event, body),
    review_set_draft: async ({ reviewId, draft }) => {
      const row = requireReview(reviewId);
      await performPrAction({ owner: row.owner, repo: row.repo, number: row.number, action: draft ? "draft" : "ready" });
      return { review: toReview(requireReview(row.id)) };
    },
    thread_reply: async ({ reviewId, commentId, body }) => {
      const row = requireReview(reviewId);
      await host.call("gh_reply", { owner: row.owner, repo: row.repo, number: row.number, commentId, body }, hostOptions(row));
      await refreshThreads(row);
      return { ok: true as const };
    },
    thread_resolve: async ({ reviewId, threadId, resolve }) => {
      const row = requireReview(reviewId);
      await host.call("gh_resolve", { threadId, resolve }, hostOptions(row));
      await refreshThreads(row);
      return { ok: true as const };
    },
    note_add: async ({ reviewId, path, line, startLine, side, body }) => {
      const row = requireReview(reviewId);
      const [note] = await insertNotes(row, [{ path, line, startLine: startLine ?? null, side, body }]);
      if (note === undefined) throw new Error("a note with the same text already sits on that line");
      publish(row.id, "notes");
      return { note };
    },
    note_update: ({ id, state, body }) => {
      const existing = q.noteById.get(id);
      if (existing === undefined) throw new Error("note not found");
      const now = Date.now();
      if (state !== undefined) q.setNoteState.run(state, now, id);
      if (body !== undefined) q.setNoteBody.run(body, now, id);
      publish(existing.review_id, "notes");
      const fresh = q.noteById.get(id);
      if (fresh === undefined) throw new Error("note vanished");
      return { note: toNote(fresh) };
    },
    note_delete: ({ id }) => {
      const existing = q.noteById.get(id);
      q.deleteNote.run(id);
      if (existing !== undefined) publish(existing.review_id, "notes");
      return { ok: true as const };
    },
    note_promote: ({ id }) => {
      const note = q.noteById.get(id);
      if (note === undefined) throw new Error("note not found");
      const pendingId = newId();
      q.insertPending.run(pendingId, note.review_id, note.path, note.line, note.start_line, note.side === "LEFT" ? "LEFT" : "RIGHT", note.body, Date.now());
      q.setNoteState.run("promoted", Date.now(), id);
      publish(note.review_id, "pending");
      publish(note.review_id, "notes");
      const pending = q.pendingById.get(pendingId);
      if (pending === undefined) throw new Error("pending vanished");
      return { pending: toPending(pending) };
    },
    review_seen: ({ reviewId }) => markSeen(requireReview(reviewId)),
    commit_get: ({ reviewId, to, from, inclusive }) => commitRange(requireReview(reviewId), to, from, inclusive === true),
    commit_patch: async ({ reviewId, base, head, path, oldPath }) => {
      const row = requireReview(reviewId);
      return patchFor(row, base, head, path, oldPath);
    },
    commit_file: ({ reviewId, sha, path }) => {
      const row = requireReview(reviewId);
      return fileAt(row, sha, path);
    },
  });

  // -- CLI -------------------------------------------------------------------

  bb.cli.register({
    name: "review-desk",
    summary: "Open and review GitHub pull requests",
    commands: [
      { name: "open", summary: "Open or refresh a PR review", usage: "bb review-desk open <url | owner/repo#N | owner/repo/stack/N>" },
      { name: "list", summary: "List reviews", usage: "bb review-desk list [--json]" },
      { name: "stack", summary: "Print the GitHub stack for a review", usage: "bb review-desk stack <reviewId> [--json]" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const args = argv.filter((a) => a !== "--json");
      const positional = args.filter((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1].startsWith("--")));
      const [command, ...rest] = positional;
      const ok = (value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : text });
      try {
        switch (command) {
          case "open": {
            const review = await openReview(rest.join(" "));
            return ok(review, `Opened ${review.owner}/${review.repo}#${review.number} "${review.title}" as ${review.id} (${review.changedFiles} files)`);
          }
          case "list": {
            const rows = q.reviews.all().filter(reviewIsActive);
            return ok(rows.map(toReview), rows.length === 0 ? "No reviews." : rows.map((r) => `${r.id}  ${r.owner}/${r.repo}#${r.number}  ${r.title}  [${r.state}]`).join("\n"));
          }
          case "stack": {
            const row = requireReview(rest[0] ?? "");
            await refreshStack(row, true);
            const stack = stackViewFor(requireReview(row.id));
            if (stack === null) return ok(null, `${row.owner}/${row.repo}#${row.number} is not in a stack.`);
            const label = stack.number !== null ? `GitHub stack #${stack.number}` : "inferred stack";
            const text = [
              `${label} on ${stack.baseRefName} (${stack.source}, ${stack.entries.length} PRs). Current layer ${stack.currentPosition}/${stack.entries.length}.`,
              ...stack.entries.map((e) => `  ${e.position}. #${e.number} ${e.state}${e.merged ? " merged" : ""}  ${e.title}  +${e.additions}/-${e.deletions}${e.number === row.number ? "  ←" : ""}`),
            ].join("\n");
            return ok(stack, text);
          }
          default:
            return { exitCode: 1, stderr: "usage: bb review-desk open|list|stack" };
        }
      } catch (cause) {
        return { exitCode: 1, stderr: errorMessage(cause) };
      }
    },
  });

  // Host calls are unavailable while the plugin registers, so startup cleanup runs as a service.
  bb.background.service("remove-legacy-worktrees", {
    async start(signal) {
      for (const row of q.reviews.all()) {
        if (signal.aborted) return;
        await removeLegacyWorktree(row);
      }
    },
  });

  bb.background.service("sync-open-reviews", {
    async start(signal) {
      while (!signal.aborted) {
        const started = Date.now();
        try { await refreshOwnPrs(); await scanPrStatuses(); }
        catch (cause) { bb.log.warn(`prefetch discovery: ${errorMessage(cause)}`); }
        const queue = (await listReviews()).reviews;
        await Promise.all(
          Array.from({ length: 2 }, async () => {
            while (queue.length > 0 && !signal.aborted) {
              const ref = queue.shift()!;
              try {
                const review = await openPr(ref.owner, ref.repo, ref.number, true);
                if (!signal.aborted) {
                  const row = requireReview(review.id);
                  await Promise.all([syncReview(review.id), Promise.allSettled([mergeOptionsFor(row), descriptionFor(row)])]);
                  if (!signal.aborted) await warmReview(requireReview(review.id));
                }
              } catch (cause) { bb.log.warn(`prefetch ${ref.owner}/${ref.repo}#${ref.number}: ${errorMessage(cause)}`); }
            }
          }),
        );
        await sleep(Math.max(0, REVIEW_SWEEP_MS - (Date.now() - started)), signal);
      }
    },
  });

  // Keep membership and totals updating while review Git or conversation work is slow.
  bb.background.service("sync-stacks", {
    async start(signal) {
      while (!signal.aborted) {
        await Promise.all(stacks.list().map(async (tracked) => {
          try {
            await refreshStackSnapshot(tracked.owner, tracked.repo, tracked.stack.entries[0]?.number ?? 0, tracked.hostId, tracked);
          } catch (cause) {
            bb.log.warn(`sync stack ${tracked.key}: ${errorMessage(cause)}`);
          }
        }));
        discoverStacks(q.reviews.all().filter((row) => prIsOpen(row.state) && stacks.forPr(row.owner, row.repo, row.number) === undefined));
        await sleep(STACK_FRESH_MS, signal);
      }
    },
  });

  bb.background.service("sync-own-prs", {
    async start(signal) {
      while (!signal.aborted) {
        try { await refreshOwnPrs(); }
        catch (cause) { bb.log.warn(`sync authored PRs: ${errorMessage(cause)}`); }
        await sleep(DISCOVERY_EVERY_MS, signal);
      }
    },
  });

  bb.background.service("scan-pr-status", {
    async start(signal) {
      while (!signal.aborted) {
        try { await scanPrStatuses(); }
        catch (cause) { bb.log.warn(`scan PR status: ${errorMessage(cause)}`); }
        await sleep(SYNC_EVERY_MS, signal);
      }
    },
  });

  bb.onDispose(() => {
    reads.dispose();
    bb.log.info("disposed");
  });
  bb.log.info("loaded");
}
