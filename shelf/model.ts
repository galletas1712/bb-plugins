/**
 * Shelf's policy as pure functions: which shelf a thread tree sits on, when
 * a tree is done on its own, which environments an archive would remove,
 * the active-day clock, and Later presets. The server and the app both
 * reduce bb's thread rows to `ThreadFacts` and ask this module.
 */

/** Needs you: something waits on the user. Active: agents running now. Working: open threads the user has not filed. */
export type Shelf = "needs" | "active" | "working" | "later" | "backlog" | "done";
export const SHELVES: readonly Shelf[] = ["needs", "active", "working", "later", "backlog", "done"];

export type ThreadStatus = "pending" | "starting" | "active" | "stopping" | "idle" | "error";
export type QueuedWork = "none" | "waiting" | "failed";

/** What the policy reads from a thread, the same on the server and in the app. */
export interface ThreadFacts {
  id: string;
  parentThreadId: string | null;
  /** Owner whose archive also archives this thread, such as a side chat's parent. */
  lifecycleOwnerThreadId: string | null;
  hidden: boolean;
  environmentId: string | null;
  createdAt: number;
  lastReadAt: number | null;
  latestAttentionAt: number;
  status: ThreadStatus;
  queuedWork: QueuedWork;
  hasPendingInteraction: boolean;
  /** Background agents, commands, workflows, and plan mode still running. */
  liveActivity: number;
}

/** A request to put a tree on Later, Backlog, or Done. */
export type Filing = { shelf: "later"; until: number } | { shelf: "backlog" } | { shelf: "done" };

/**
 * A filing asked for while the tree ran. It takes effect once the tree
 * stops. `by` is the thread that asked from inside the tree, or null. A new
 * turn in that thread overtakes the filing.
 */
export type HeldFiling = Filing & { by: string | null };

/** What the user decided for a tree, stored per root thread. */
export interface ShelfRecord {
  threadId: string;
  /** Later: when the tree comes back. Null when it is not deferred. */
  laterUntil: number | null;
  /** When the user deferred it. */
  laterAt: number | null;
  /** Backlog: when the user set it aside with no return time. Never done on its own. */
  backlogAt: number | null;
  /** Done: when it was marked done. Null when it is not done. */
  doneAt: number | null;
  doneBy: "user" | "auto" | null;
  /** Why it could not be archived yet, from the last safety check. */
  blocked: Blocked | null;
  /** When the safety check last ran. */
  checkedAt: number | null;
  /**
   * When the user last kept the tree open: put it back on Working, or
   * unarchived it. The auto-done clock starts again from here.
   */
  keptAt: number | null;
  /** The filing that waits for the tree to stop. Null when none does. */
  whenIdle: HeldFiling | null;
}

export interface UnsavedEntry {
  repo: string | null;
  path: string;
  kind: "changed" | "untracked" | "extra" | "clone";
}

/**
 * One environment an archive would remove. `trash` means Workspaces keeps
 * the unsaved work in its trash. `delete` means the folder's files would be
 * deleted for good, as a personal workspace is not restored. The user may
 * archive anyway in both cases. `blocked` means it could not be checked.
 */
export type EnvironmentVerdict =
  | { environmentId: string; label: string; status: "safe" }
  | { environmentId: string; label: string; status: "trash"; entries: UnsavedEntry[]; truncated: boolean }
  | { environmentId: string; label: string; status: "delete"; files: string[]; truncated: boolean }
  | { environmentId: string; label: string; status: "blocked"; reason: string };

export interface Blocked {
  /** A few words for the row, such as "3 unsaved files". Review shows the details. */
  summary: string;
  /** True when the user may archive anyway: every folder was checked, and its files go to trash or are listed for deletion. */
  archivable: boolean;
  environments: Exclude<EnvironmentVerdict, { status: "safe" }>[];
}

export function isWorking(thread: ThreadFacts): boolean {
  return (
    thread.status === "starting" ||
    thread.status === "active" ||
    thread.status === "stopping" ||
    thread.liveActivity > 0
  );
}

export function isUnread(thread: ThreadFacts): boolean {
  return thread.latestAttentionAt > (thread.lastReadAt ?? 0);
}

/** Something the user must look at: a question, a failed send, or an error not yet seen. */
export function needsUser(thread: ThreadFacts): boolean {
  return (
    thread.hasPendingInteraction ||
    thread.queuedWork === "failed" ||
    (thread.status === "error" && isUnread(thread))
  );
}

/** A root thread with every live thread that folds into its row. */
export interface Tree {
  root: ThreadFacts;
  /** The root first, then its descendants, hidden ones included. */
  members: ThreadFacts[];
  working: boolean;
  needsUser: boolean;
  /** Messages wait to be sent somewhere in the tree. */
  queued: boolean;
  allRead: boolean;
  latestAttentionAt: number;
}

/**
 * Folds live threads into trees. A thread's root is its highest visible
 * ancestor among `threads`, so a child whose parent was archived gets its
 * own row, and hidden threads count toward the visible row above them.
 * Threads with no visible ancestor or self are left out.
 */
export function groupTrees(threads: readonly ThreadFacts[]): Map<string, Tree> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const members = new Map<string, ThreadFacts[]>();
  for (const thread of threads) {
    const root = rootOf(thread, byId);
    if (root === null) continue;
    const list = members.get(root.id);
    if (list === undefined) members.set(root.id, [thread]);
    else list.push(thread);
  }
  const trees = new Map<string, Tree>();
  for (const [rootId, list] of members) {
    const root = byId.get(rootId)!;
    const ordered = [root, ...list.filter((thread) => thread.id !== rootId)];
    trees.set(rootId, {
      root,
      members: ordered,
      working: ordered.some(isWorking),
      needsUser: ordered.some(needsUser),
      queued: ordered.some((thread) => thread.queuedWork !== "none"),
      allRead: ordered.every((thread) => !isUnread(thread)),
      latestAttentionAt: Math.max(...ordered.map((thread) => thread.latestAttentionAt)),
    });
  }
  return trees;
}

function rootOf(thread: ThreadFacts, byId: ReadonlyMap<string, ThreadFacts>): ThreadFacts | null {
  let root: ThreadFacts | null = thread.hidden ? null : thread;
  const seen = new Set([thread.id]);
  let parentId = thread.parentThreadId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (parent === undefined) break;
    if (!parent.hidden) root = parent;
    seen.add(parentId);
    parentId = parent.parentThreadId;
  }
  return root;
}

export interface Placement {
  shelf: Shelf;
  /** Back from Later and not opened since. */
  woke: boolean;
}

/**
 * Where a tree sits now. Done holds while nothing new happened after it was
 * marked done. A tree that needs the user shows on Needs you, running or
 * deferred. Other running work shows on Active. Later holds until its time
 * and Backlog until the user picks the tree up. The rest is Working.
 */
export function placeTree(tree: Tree, record: ShelfRecord | undefined, now: number): Placement {
  if (record?.doneAt != null && tree.latestAttentionAt <= record.doneAt) {
    return { shelf: "done", woke: false };
  }
  if (tree.needsUser) return { shelf: "needs", woke: false };
  if (tree.working) return { shelf: "active", woke: false };
  let woke = false;
  if (record?.laterUntil != null) {
    const returnedAt = laterReturnedAt(tree, record, now);
    if (returnedAt === null) return { shelf: "later", woke: false };
    woke = (tree.root.lastReadAt ?? 0) < returnedAt;
  } else if (record?.backlogAt != null) {
    return { shelf: "backlog", woke: false };
  }
  return { shelf: "working", woke };
}

/** When a Later tree came back, or null while it is still deferred. */
export function laterReturnedAt(tree: Tree, record: ShelfRecord, now: number): number | null {
  if (record.laterUntil === null) return null;
  if (tree.needsUser) return Math.max(record.laterAt ?? 0, tree.latestAttentionAt);
  return now >= record.laterUntil ? record.laterUntil : null;
}

/**
 * What becomes of a held filing. It waits while the tree runs or has
 * messages still to send. Once the tree stops it takes effect, unless the
 * tree stopped because it needs the user, which overtakes it.
 */
export function heldFilingOutcome(tree: Tree): "wait" | "file" | "lapse" {
  if (tree.working) return "wait";
  if (tree.needsUser) return "lapse";
  return tree.queued ? "wait" : "file";
}

/**
 * Whether a stored record no longer says anything: the tree got new
 * activity after Done, came back from Later and the user opened it, or the
 * user picked a deferred tree up and read what it said since.
 */
export function isRecordSpent(tree: Tree, record: ShelfRecord, now: number): boolean {
  if (record.doneAt !== null) return tree.latestAttentionAt > record.doneAt;
  if (record.laterUntil !== null) {
    const returnedAt = laterReturnedAt(tree, record, now);
    return (returnedAt !== null && (tree.root.lastReadAt ?? 0) >= returnedAt) || pickedUpSince(tree, record.laterAt);
  }
  if (record.backlogAt !== null) return pickedUpSince(tree, record.backlogAt);
  if (record.keptAt !== null) return tree.latestAttentionAt > record.keptAt;
  return true;
}

/** New output after `since` that the user has read: they took the tree up again. */
function pickedUpSince(tree: Tree, since: number | null): boolean {
  return since !== null && tree.latestAttentionAt > since && tree.allRead;
}

/**
 * A tree is done on its own after `activeDays` days of use in which it got
 * nothing new, once the user has read all of it, and while nothing in it
 * runs, waits on the user, or holds queued messages. Zero turns this off.
 */
export function isAutoDoneDue(
  tree: Tree,
  record: ShelfRecord | undefined,
  clock: ActiveDayClock,
  activeDays: number,
): boolean {
  if (activeDays <= 0) return false;
  if (record !== undefined && (record.laterUntil !== null || record.backlogAt !== null || record.doneAt !== null)) return false;
  if (!tree.allRead || tree.working || tree.needsUser || tree.queued) return false;
  return clock.daysAfter(Math.max(tree.latestAttentionAt, record?.keptAt ?? 0)) >= activeDays;
}

/**
 * The environments archiving would remove: those the archived threads use
 * that no live thread outside them still uses.
 */
export function environmentsToRetire(
  archivedIds: ReadonlySet<string>,
  liveThreads: readonly Pick<ThreadFacts, "id" | "environmentId">[],
): string[] {
  const leaving = new Set<string>();
  const staying = new Set<string>();
  for (const thread of liveThreads) {
    if (thread.environmentId === null) continue;
    (archivedIds.has(thread.id) ? leaving : staying).add(thread.environmentId);
  }
  return [...leaving].filter((id) => !staying.has(id)).sort();
}

/**
 * Every live thread archiving `rootId` takes with it, by parent and by
 * lifecycle owner, hidden ones included.
 */
export function descendantsOf(
  rootId: string,
  liveThreads: readonly Pick<ThreadFacts, "id" | "parentThreadId" | "lifecycleOwnerThreadId">[],
): Set<string> {
  const children = new Map<string, string[]>();
  for (const thread of liveThreads) {
    for (const owner of new Set([thread.parentThreadId, thread.lifecycleOwnerThreadId])) {
      if (owner === null) continue;
      const list = children.get(owner);
      if (list === undefined) children.set(owner, [thread.id]);
      else list.push(thread.id);
    }
  }
  const result = new Set([rootId]);
  const pending = [rootId];
  while (pending.length > 0) {
    for (const child of children.get(pending.pop()!) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        pending.push(child);
      }
    }
  }
  return result;
}

/** Folds environment verdicts into what blocks an archive, or null when it is safe. */
export function blockedBy(verdicts: readonly EnvironmentVerdict[]): Blocked | null {
  const problems = verdicts.filter(
    (verdict): verdict is Exclude<EnvironmentVerdict, { status: "safe" }> => verdict.status !== "safe",
  );
  if (problems.length === 0) return null;
  const hard = problems.filter((verdict) => verdict.status === "blocked");
  let summary: string;
  if (problems.every((verdict) => verdict.status === "trash")) {
    const files = problems.reduce((sum, verdict) => sum + (verdict.status === "trash" ? verdict.entries.length : 0), 0);
    const more = problems.some((verdict) => verdict.status === "trash" && verdict.truncated) ? "+" : "";
    summary = `${files}${more} unsaved ${files === 1 && more === "" ? "file" : "files"}`;
  } else if (problems.every((verdict) => verdict.status === "delete")) {
    summary = "Folder has files";
  } else if (problems.every((verdict) => verdict.status === "blocked")) {
    summary = "Can't check";
  } else {
    summary = "Needs a look";
  }
  return { summary, archivable: hard.length === 0, environments: problems };
}

/**
 * Days the user used bb, as calendar days in one time zone. A day counts
 * when the user read or created a thread on it.
 */
export class ActiveDayClock {
  private readonly days: string[];

  constructor(
    days: Iterable<string>,
    readonly timeZone: string,
  ) {
    this.days = [...new Set(days)].sort();
  }

  /** Active days strictly after the day `at` falls on. */
  daysAfter(at: number): number {
    const day = dayKey(at, this.timeZone);
    let low = 0;
    let high = this.days.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.days[mid]! <= day) low = mid + 1;
      else high = mid;
    }
    return this.days.length - low;
  }

  get count(): number {
    return this.days.length;
  }

  recent(limit: number): string[] {
    return this.days.slice(-limit).reverse();
  }
}

/** The days a set of threads shows the user was active: reads, and threads they started. */
export function activityDays(
  threads: readonly { lastReadAt: number | null; createdAt: number; startedByUser: boolean }[],
  timeZone: string,
): Set<string> {
  const days = new Set<string>();
  for (const thread of threads) {
    if (thread.lastReadAt !== null) days.add(dayKey(thread.lastReadAt, timeZone));
    if (thread.startedByUser) days.add(dayKey(thread.createdAt, timeZone));
  }
  return days;
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** The calendar day `at` falls on in `timeZone`, as YYYY-MM-DD. */
export function dayKey(at: number, timeZone: string): string {
  let format = dayFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormats.set(timeZone, format);
  }
  return format.format(at);
}

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const LATER_PRESETS = [
  { id: "1h", label: "In 1 hour" },
  { id: "evening", label: "This evening" },
  { id: "tomorrow", label: "Tomorrow morning" },
  { id: "monday", label: "Next Monday" },
  { id: "2w", label: "In 2 weeks" },
] as const;
export type LaterPreset = (typeof LATER_PRESETS)[number]["id"];

const MORNING_HOUR = 9;
const EVENING_HOUR = 18;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** When a Later preset returns a thread, or null when it has passed (this evening, after 18:00). */
export function presetTime(preset: LaterPreset, now: number, timeZone: string): number | null {
  const today = zonedParts(now, timeZone);
  switch (preset) {
    case "1h":
      return now + HOUR_MS;
    case "evening": {
      const evening = zonedTime(today.year, today.month, today.day, EVENING_HOUR, timeZone);
      return evening > now ? evening : null;
    }
    case "tomorrow":
      return atHour(today, 1, MORNING_HOUR, timeZone);
    case "monday":
      return atHour(today, ((8 - today.weekday) % 7) || 7, MORNING_HOUR, timeZone);
    case "2w":
      return now + 14 * DAY_MS;
  }
}

/**
 * Parses a Later time from the CLI: a preset id, a duration such as 30m,
 * 5h, 3d, or 2w, or a date and time that `Date.parse` reads. Null when it
 * is not one of those or is not in the future.
 */
export function parseLaterTime(text: string, now: number, timeZone: string): number | null {
  const value = text.trim();
  const preset = LATER_PRESETS.find((candidate) => candidate.id === value);
  if (preset !== undefined) return presetTime(preset.id, now, timeZone);
  const duration = /^(\d+)\s*(m|h|d|w)$/i.exec(value);
  if (duration !== null) {
    const unit = { m: 60_000, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS }[duration[2]!.toLowerCase() as "m" | "h" | "d" | "w"];
    const amount = Number(duration[1]);
    return amount > 0 ? now + amount * unit : null;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) && at > now ? at : null;
}

/** Short age for a row: now, 5m, 2h, 3d, 2w, 1y. */
export function relativeAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 52) return `${weeks}w`;
  return `${Math.floor(days / 365)}y`;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  /** 0 is Sunday. */
  weekday: number;
}

const partFormats = new Map<string, Intl.DateTimeFormat>();

function zonedParts(at: number, timeZone: string): ZonedParts & { hour: number; minute: number } {
  let format = partFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    partFormats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday!),
  };
}

function atHour(today: ZonedParts, daysAhead: number, hour: number, timeZone: string): number {
  // Date.UTC normalizes a day past the month's end into the next month.
  const date = new Date(Date.UTC(today.year, today.month - 1, today.day + daysAhead));
  return zonedTime(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, timeZone);
}

/** The instant a wall-clock hour on a calendar day happens in `timeZone`. */
function zonedTime(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour);
  let at = wall - offsetAt(wall, timeZone);
  // A second pass settles days when the offset changes, such as DST.
  at = wall - offsetAt(at, timeZone);
  return at;
}

function offsetAt(at: number, timeZone: string): number {
  const parts = zonedParts(at, timeZone);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return wall - Math.floor(at / 60_000) * 60_000;
}
