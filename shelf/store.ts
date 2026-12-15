import type Database from "better-sqlite3";
import { blockedSchema, heldFilingSchema } from "./contract.js";
import type { ShelfRecord } from "./model.js";

/** Append only: never edit or reorder a statement that has shipped. */
export const MIGRATIONS = [
  `CREATE TABLE records (
    thread_id TEXT PRIMARY KEY,
    later_until INTEGER,
    later_at INTEGER,
    done_at INTEGER,
    done_by TEXT,
    blocked TEXT,
    checked_at INTEGER,
    kept_at INTEGER
  )`,
  `CREATE TABLE active_days (day TEXT PRIMARY KEY)`,
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `ALTER TABLE records ADD COLUMN backlog_at INTEGER`,
  // Blocked reasons changed shape (archivable, delete verdicts). Check them again on the next pass.
  `UPDATE records SET checked_at = NULL WHERE blocked IS NOT NULL`,
  `ALTER TABLE records ADD COLUMN when_idle TEXT`,
];

interface RecordRow {
  thread_id: string;
  later_until: number | null;
  later_at: number | null;
  backlog_at: number | null;
  done_at: number | null;
  done_by: string | null;
  blocked: string | null;
  checked_at: number | null;
  kept_at: number | null;
  when_idle: string | null;
}

/** Shelf's saved state: decisions per root thread, the active days, and a few settings of its own. */
export class Store {
  constructor(private readonly db: Database.Database) {}

  records(): Map<string, ShelfRecord> {
    const rows = this.db.prepare(`SELECT * FROM records`).all() as RecordRow[];
    return new Map(rows.map((row) => [row.thread_id, toRecord(row)]));
  }

  record(threadId: string): ShelfRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM records WHERE thread_id = ?`).get(threadId) as RecordRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  put(record: ShelfRecord): void {
    this.db
      .prepare(
        `INSERT INTO records (thread_id, later_until, later_at, backlog_at, done_at, done_by, blocked, checked_at, kept_at, when_idle)
         VALUES (@threadId, @laterUntil, @laterAt, @backlogAt, @doneAt, @doneBy, @blocked, @checkedAt, @keptAt, @whenIdle)
         ON CONFLICT(thread_id) DO UPDATE SET
           later_until = excluded.later_until, later_at = excluded.later_at, backlog_at = excluded.backlog_at, done_at = excluded.done_at,
           done_by = excluded.done_by, blocked = excluded.blocked, checked_at = excluded.checked_at,
           kept_at = excluded.kept_at, when_idle = excluded.when_idle`,
      )
      .run({
        ...record,
        blocked: record.blocked === null ? null : JSON.stringify(record.blocked),
        whenIdle: record.whenIdle === null ? null : JSON.stringify(record.whenIdle),
      });
  }

  remove(threadIds: Iterable<string>): number {
    const statement = this.db.prepare(`DELETE FROM records WHERE thread_id = ?`);
    let removed = 0;
    this.db.transaction(() => {
      for (const threadId of threadIds) removed += statement.run(threadId).changes;
    })();
    return removed;
  }

  /** Adds days, returning how many were new. */
  addDays(days: Iterable<string>): number {
    const statement = this.db.prepare(`INSERT OR IGNORE INTO active_days (day) VALUES (?)`);
    let added = 0;
    this.db.transaction(() => {
      for (const day of days) added += statement.run(day).changes;
    })();
    return added;
  }

  days(): string[] {
    return (this.db.prepare(`SELECT day FROM active_days ORDER BY day`).all() as { day: string }[]).map((row) => row.day);
  }

  /** Forgets the active days and their seed, which were keyed in the old zone. The next pass seeds them again. */
  changeTimeZone(timeZone: string): void {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM active_days`).run();
      this.db.prepare(`DELETE FROM meta WHERE key = 'seededAt'`).run();
      this.setMeta("timeZone", timeZone);
    })();
  }

  meta(key: "timeZone" | "seededAt"): string | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: "timeZone" | "seededAt", value: string): void {
    this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }
}

function toRecord(row: RecordRow): ShelfRecord {
  const blocked = row.blocked === null ? null : blockedSchema.safeParse(JSON.parse(row.blocked));
  const whenIdle = row.when_idle === null ? null : heldFilingSchema.safeParse(JSON.parse(row.when_idle));
  return {
    threadId: row.thread_id,
    laterUntil: row.later_until,
    laterAt: row.later_at,
    backlogAt: row.backlog_at,
    doneAt: row.done_at,
    doneBy: row.done_by === "user" || row.done_by === "auto" ? row.done_by : null,
    blocked: blocked?.success ? blocked.data : null,
    checkedAt: row.checked_at,
    keptAt: row.kept_at,
    whenIdle: whenIdle?.success ? whenIdle.data : null,
  };
}
