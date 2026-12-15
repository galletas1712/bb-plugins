import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { SHELF_TAG, rpcContract, type ArchiveResult, type DoneResult } from "./contract.js";
import {
  ActiveDayClock,
  activityDays,
  dayKey,
  groupTrees,
  heldFilingOutcome,
  isAutoDoneDue,
  isRecordSpent,
  isTimeZone,
  parseLaterTime,
  placeTree,
  relativeAge,
  SHELVES,
  type Filing,
  type ShelfRecord,
  type ThreadFacts,
  type Tree,
} from "./model.js";
import { checkArchive } from "./safety.js";
import { MIGRATIONS, Store } from "./store.js";

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

const PAGE = 500;
const RECHECK_MS = 10 * 60_000;
// Thread events come in bursts. One pass a moment later covers the burst.
const EVENT_PASS_DELAY_MS = 2_000;
const LIST_LIMIT = 100;

interface Live {
  facts: ThreadFacts[];
  titles: Map<string, string>;
}

export default async function shelfPlugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    autoDoneActiveDays: {
      type: "number",
      label: "Done after this many active days",
      description:
        "A thread moves to Done on its own after this many days you used bb with nothing new in it, once you have read it. 15 is about three weeks. 0 turns it off.",
      default: 0,
      experimental_schema: z.number().int().min(0).max(365),
    },
  });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = new Store(db);
  let disposed = false;

  const timeZone = () => store.meta("timeZone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const clock = () => new ActiveDayClock(store.days(), timeZone());
  const changed = () => bb.rpc.experimental_invalidate([SHELF_TAG]);

  async function loadThreads(archived: boolean): Promise<ThreadRow[]> {
    const rows: ThreadRow[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await bb.sdk.threads.list({ archived, includeHidden: true, limit: PAGE, offset });
      rows.push(...page);
      if (page.length < PAGE) return rows.filter((row) => row.deletedAt === null && (archived || row.archivedAt === null));
    }
  }

  async function loadLive(): Promise<Live> {
    const rows = await loadThreads(false);
    return {
      facts: rows.map(factsOf),
      titles: new Map(rows.map((row) => [row.id, row.title ?? row.titleFallback ?? "Untitled"])),
    };
  }

  /** Records the days the user was active, from reads and threads they started. */
  function recordDays(rows: readonly ThreadRow[]): number {
    return store.addDays(
      activityDays(
        rows.map((row) => ({
          lastReadAt: row.lastReadAt,
          createdAt: row.createdAt,
          startedByUser: row.parentThreadId === null && row.originPluginId === null,
        })),
        timeZone(),
      ),
    );
  }

  async function rootFor(threadId: string, live: Live): Promise<Tree> {
    for (const tree of groupTrees(live.facts).values()) {
      if (tree.members.some((member) => member.id === threadId)) return tree;
    }
    throw new PluginCliError(`Thread ${threadId} is not an open thread in the sidebar.`, { code: "thread_not_found" });
  }

  /** The tree to archive anyway. Refused while it runs: the archive would stop it and give up its unsaved work. */
  async function idleTreeFor(threadId: string, live: Live): Promise<Tree> {
    const tree = await rootFor(threadId, live);
    if (tree.working) {
      throw new PluginCliError("This thread is still working. Archive it once it finishes.", { code: "thread_working" });
    }
    return tree;
  }

  /**
   * Holds a filing for a running tree and reports true. Later or Backlog
   * would hide a live agent and Done would stop it, so the filing takes
   * effect once the tree stops. Reports false for a stopped tree.
   */
  function hold(tree: Tree, filing: Filing, callerId: string | undefined): boolean {
    if (!tree.working) return false;
    const by = callerId !== undefined && tree.members.some((member) => member.id === callerId) ? callerId : null;
    store.put({ ...(store.record(tree.root.id) ?? emptyRecord(tree.root.id)), whenIdle: { ...filing, by } });
    changed();
    return true;
  }

  /** Later or Backlog for a thread's tree, held while it runs. */
  async function defer(
    threadId: string,
    filing: Exclude<Filing, { shelf: "done" }>,
    callerId?: string,
  ): Promise<{ threadId: string; held: boolean }> {
    const tree = await rootFor(threadId, await loadLive());
    const held = hold(tree, filing, callerId);
    if (!held) {
      store.put(filed(tree.root.id, filing, Date.now()));
      changed();
    }
    return { threadId: tree.root.id, held };
  }

  /**
   * Archives a Done tree when nothing would be lost, or when the only loss
   * is work the user agreed to let go of (`anyway`): unsaved work Workspaces
   * keeps in its trash, or a personal workspace's files, which are deleted.
   * Otherwise it saves why. It gives up quietly when the user changed the
   * record while the check ran.
   */
  async function tryArchive(rootId: string, live: Live, anyway: boolean): Promise<ArchiveResult | null> {
    const started = store.record(rootId);
    if (started?.doneAt == null) return null;
    const blocked = await checkArchive(bb.sdk, rootId, live.facts);
    if (store.record(rootId)?.doneAt !== started.doneAt) return null;
    if (blocked === null || (anyway && blocked.archivable)) {
      const { archivedThreadIds } = await bb.sdk.threads.archive({ threadId: rootId });
      store.remove([rootId]);
      // Later checks in the same pass must see these environments leave.
      const gone = new Set(archivedThreadIds);
      live.facts = live.facts.filter((thread) => !gone.has(thread.id));
      return { status: "archived", archivedThreadIds };
    }
    store.put({ ...started, blocked, checkedAt: Date.now() });
    return { status: "blocked", blocked };
  }

  /** Back on Working, with the auto-done clock started again. */
  function keep(rootId: string): void {
    store.put({ ...emptyRecord(rootId), keptAt: Date.now() });
  }

  /** Done for a thread's tree, held while it runs. Archiving anyway is never held. */
  async function markDone(threadId: string, anyway: boolean, callerId?: string): Promise<DoneResult> {
    const live = await loadLive();
    const tree = anyway ? await idleTreeFor(threadId, live) : await rootFor(threadId, live);
    if (hold(tree, { shelf: "done" }, callerId)) return { status: "held" };
    if (store.record(tree.root.id)?.doneAt == null) store.put(filed(tree.root.id, { shelf: "done" }, Date.now()));
    try {
      const result = await tryArchive(tree.root.id, live, anyway);
      if (result === null) throw new Error("The thread changed while Shelf checked it. Try again.");
      return result;
    } finally {
      changed();
    }
  }

  async function pass(): Promise<void> {
    if (store.meta("seededAt") === null) {
      recordDays(await loadThreads(true));
      store.setMeta("seededAt", new Date().toISOString());
    }
    const rows = await loadThreads(false);
    const live: Live = {
      facts: rows.map(factsOf),
      titles: new Map(),
    };
    let dirty = recordDays(rows) > 0;
    const now = Date.now();
    const trees = groupTrees(live.facts);
    for (let record of store.records().values()) {
      const tree = trees.get(record.threadId);
      if (tree !== undefined && record.whenIdle !== null) {
        const outcome = heldFilingOutcome(tree);
        if (outcome === "wait") continue;
        record = outcome === "file" ? filed(record.threadId, record.whenIdle, now) : { ...record, whenIdle: null };
        store.put(record);
        dirty = true;
      }
      if (tree !== undefined && !isRecordSpent(tree, record, now)) continue;
      // A thread back from Later was wanted. Its auto-done clock starts again.
      if (tree !== undefined && record.laterUntil !== null) keep(record.threadId);
      else store.remove([record.threadId]);
      dirty = true;
    }

    const { autoDoneActiveDays } = await settings.get();
    const days = clock();
    for (const tree of trees.values()) {
      if (disposed) return;
      // Read afresh: the user may have acted while earlier trees were checked.
      const record = store.record(tree.root.id);
      if (isAutoDoneDue(tree, record, days, autoDoneActiveDays)) {
        store.put({ ...emptyRecord(tree.root.id), doneAt: now, doneBy: "auto" });
      } else if (record?.doneAt == null || (record.checkedAt !== null && now - record.checkedAt < RECHECK_MS)) {
        continue;
      }
      try {
        await tryArchive(tree.root.id, live, false);
      } catch (error) {
        bb.log.warn(`Could not archive ${tree.root.id}: ${messageOf(error)}`);
      }
      dirty = true;
    }
    if (dirty) changed();
  }

  let running: Promise<void> | null = null;
  let again = false;
  function requestPass(): Promise<void> {
    if (running !== null) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          try {
            await pass();
          } catch (error) {
            if (!disposed) bb.log.warn(`Shelf pass failed: ${messageOf(error)}`);
          }
        } while (again && !disposed);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  function passSoon(): void {
    clearTimeout(timer);
    timer = setTimeout(() => void requestPass(), EVENT_PASS_DELAY_MS);
  }
  bb.onDispose(() => {
    disposed = true;
    clearTimeout(timer);
  });

  // An unarchived thread starts its auto-done clock again, so the next pass does not take it straight back.
  bb.events.on("thread.unarchived", ({ thread }) => {
    keep(thread.id);
    changed();
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    if (store.remove([thread.id]) > 0) changed();
  });
  bb.events.on("experimental_thread.read", ({ thread }) => {
    store.addDays([dayKey(thread.lastReadAt ?? Date.now(), timeZone())]);
    passSoon();
  });
  // A new turn in the thread that asked overtakes its held filing. What that turn decides stands.
  const overtake = (threadId: string) => {
    for (const record of store.records().values()) {
      if (record.whenIdle?.by !== threadId) continue;
      store.put({ ...record, whenIdle: null });
      changed();
    }
  };
  bb.events.on("thread.active", ({ thread }) => overtake(thread.id));
  bb.events.on("message.dispatched", ({ entry }) => overtake(entry.threadId));
  bb.events.on("thread.idle", passSoon);
  bb.events.on("thread.failed", passSoon);
  bb.events.on("interaction.pending", passSoon);
  bb.background.schedule("pass", "*/5 * * * *", requestPass);

  bb.rpc.register(rpcContract, {
    state: async () => ({ records: [...store.records().values()] }),
    later: async ({ threadId, until }) => {
      if (until <= Date.now()) throw new Error("Pick a time in the future.");
      return { ...(await defer(threadId, { shelf: "later", until })), laterUntil: until };
    },
    backlog: ({ threadId }) => defer(threadId, { shelf: "backlog" }),
    done: ({ threadId }) => markDone(threadId, false),
    archive: ({ threadId }) => markDone(threadId, true),
    restore: async ({ threadId }) => {
      const tree = await rootFor(threadId, await loadLive());
      keep(tree.root.id);
      changed();
      return { threadId: tree.root.id };
    },
    setTimeZone: async ({ timeZone: next }) => {
      if (!isTimeZone(next)) throw new Error(`${next} is not a time zone.`);
      if (store.meta("timeZone") !== next) {
        store.changeTimeZone(next);
        passSoon();
      }
      return { timeZone: next };
    },
  });

  const threadOption = {
    thread: { type: "string", description: "Thread to act on. Defaults to the current thread." },
  } as const;
  const targetThread = (option: string | undefined, threadId: string | undefined) => {
    const target = option ?? threadId;
    if (target === undefined) {
      throw new PluginCliError("No thread to act on.", {
        code: "thread_required",
        hint: "Run this from an agent's shell, or pass --thread <thread-id>.",
      });
    }
    return target;
  };
  const reply = (json: boolean, value: unknown, text: string) => ({
    exitCode: 0,
    stdout: `${json ? JSON.stringify(value, null, 2) : text}\n`,
  });

  bb.cli.register(
    defineCli({
      name: "shelf",
      summary: "See and move threads on the Shelf sidebar",
      commands: {
        list: cliCommand({
          summary: "List open threads with their shelf",
          options: {
            shelf: { type: "enum", values: SHELVES, description: "Only this shelf" },
            limit: { type: "integer", min: 1, max: 1000, default: LIST_LIMIT, description: "Most rows to print" },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run(input) {
            const live = await loadLive();
            const now = Date.now();
            const records = store.records();
            const rows = [...groupTrees(live.facts).values()]
              .map((tree) => {
                const record = records.get(tree.root.id);
                const placement = placeTree(tree, record, now);
                return {
                  threadId: tree.root.id,
                  shelf: placement.shelf,
                  woke: placement.woke,
                  title: live.titles.get(tree.root.id) ?? "Untitled",
                  children: tree.members.length - 1,
                  latestAttentionAt: tree.latestAttentionAt,
                  laterUntil: record?.laterUntil ?? null,
                  blocked: record?.blocked?.summary ?? null,
                  whenIdle: record?.whenIdle?.shelf ?? null,
                };
              })
              .filter((row) => input.options.shelf === undefined || row.shelf === input.options.shelf)
              .sort((a, b) => SHELVES.indexOf(a.shelf) - SHELVES.indexOf(b.shelf) || b.latestAttentionAt - a.latestAttentionAt);
            const shown = rows.slice(0, input.options.limit);
            const lines = shown.map((row) => {
              const detail =
                row.shelf === "later" && row.laterUntil !== null
                  ? `until ${new Date(row.laterUntil).toISOString()}`
                  : row.whenIdle !== null
                    ? `${row.whenIdle} once it stops`
                    : row.blocked ?? relativeAge(row.latestAttentionAt, now);
              return `${row.threadId}\t${row.shelf}${row.woke ? " (woke)" : ""}\t${detail}\t${row.title}`;
            });
            if (rows.length > shown.length) lines.push(`… ${rows.length - shown.length} more. Pass --limit to see them.`);
            return reply(input.options.json === true, { threads: shown, total: rows.length }, lines.join("\n") || "No threads.");
          },
        }),
        later: cliCommand({
          summary: "Put a thread on Later until a time",
          description:
            "When is a preset (1h, evening, tomorrow, monday, 2w), a duration such as 30m, 5h, 3d, or 2w, or a date and time such as 2026-12-24T09:00.",
          positionals: [{ name: "when", description: "When the thread comes back", required: true }],
          options: threadOption,
          async run(input, ctx) {
            const until = parseLaterTime(input.positionals.when, Date.now(), timeZone());
            if (until === null) {
              throw new PluginCliError(`"${input.positionals.when}" is not a time in the future.`, {
                code: "invalid_time",
                hint: "Use 1h, evening, tomorrow, monday, 2w, a duration such as 3d, or a date such as 2026-12-24T09:00.",
              });
            }
            const { threadId, held } = await defer(targetThread(input.options.thread, ctx.threadId), { shelf: "later", until }, ctx.threadId);
            const at = new Date(until).toISOString();
            return reply(false, null, held ? `${threadId} goes on Later until ${at} once it stops.` : `${threadId} is on Later until ${at}.`);
          },
        }),
        done: cliCommand({
          summary: "Mark a thread done, and archive it when nothing would be lost",
          options: {
            ...threadOption,
            anyway: {
              type: "boolean",
              description: "Archive even with unsaved work. Workspaces moves a workspace's unsaved work to its trash. A personal workspace's files are deleted.",
            },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run(input, ctx) {
            const result = await markDone(targetThread(input.options.thread, ctx.threadId), input.options.anyway === true, ctx.threadId);
            const text =
              result.status === "held"
                ? "Still working. It is marked done once it stops."
                : result.status === "archived"
                  ? `Archived ${result.archivedThreadIds.length} thread(s).`
                  : `Kept on Done: ${result.blocked.summary}.${result.blocked.archivable ? " Pass --anyway to archive anyway." : ""}`;
            return reply(input.options.json === true, result, text);
          },
        }),
        backlog: cliCommand({
          summary: "Set a thread aside on Backlog, with no return time",
          options: threadOption,
          async run(input, ctx) {
            const { threadId, held } = await defer(targetThread(input.options.thread, ctx.threadId), { shelf: "backlog" }, ctx.threadId);
            return reply(false, null, held ? `${threadId} goes on Backlog once it stops.` : `${threadId} is on Backlog.`);
          },
        }),
        restore: cliCommand({
          summary: "Put a thread back on Working",
          options: threadOption,
          async run(input, ctx) {
            const tree = await rootFor(targetThread(input.options.thread, ctx.threadId), await loadLive());
            keep(tree.root.id);
            changed();
            return reply(false, null, `${tree.root.id} is back on Working.`);
          },
        }),
        preview: cliCommand({
          summary: "Show which threads auto-done would archive, and which it would keep",
          description:
            "Uses the autoDoneActiveDays setting, or 15 while the setting is 0, unless --days is given. Checks each candidate's folders unless --skip-check is given. Changes nothing.",
          options: {
            days: { type: "integer", min: 1, max: 365, description: "Active days to preview" },
            "skip-check": { type: "boolean", description: "List candidates without checking their folders" },
            limit: { type: "integer", min: 1, max: 1000, default: LIST_LIMIT, description: "Most candidates to check and print" },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run(input) {
            const configured = (await settings.get()).autoDoneActiveDays;
            const days = input.options.days ?? (configured > 0 ? configured : 15);
            const live = await loadLive();
            const records = store.records();
            const activeDays = clock();
            const candidates = [...groupTrees(live.facts).values()]
              .filter((tree) => isAutoDoneDue(tree, records.get(tree.root.id), activeDays, days))
              .sort((a, b) => a.latestAttentionAt - b.latestAttentionAt);
            const checked = [];
            for (const tree of candidates.slice(0, input.options.limit)) {
              const blocked = input.options["skip-check"] === true ? undefined : await checkArchive(bb.sdk, tree.root.id, live.facts);
              checked.push({
                threadId: tree.root.id,
                title: live.titles.get(tree.root.id) ?? "Untitled",
                lastActivity: new Date(tree.latestAttentionAt).toISOString(),
                activeDaysSince: activeDays.daysAfter(tree.latestAttentionAt),
                outcome: blocked === undefined ? "unchecked" : blocked === null ? "archive" : "keep",
                reason: blocked?.summary ?? null,
              });
            }
            const archive = checked.filter((row) => row.outcome === "archive").length;
            const keep = checked.filter((row) => row.outcome === "keep").length;
            const lines = [
              `${candidates.length} thread(s) are due at ${days} active days.${input.options["skip-check"] === true ? "" : ` Checked ${checked.length}: ${archive} would archive, ${keep} would stay on Done.`}`,
              ...checked.map((row) => `${row.threadId}\t${row.outcome}\t${row.activeDaysSince}d\t${row.reason ?? ""}\t${row.title}`),
            ];
            if (candidates.length > checked.length) lines.push(`… ${candidates.length - checked.length} more. Pass --limit to check them.`);
            return reply(input.options.json === true, { days, total: candidates.length, threads: checked }, lines.join("\n"));
          },
        }),
        days: cliCommand({
          summary: "Show the active-day clock",
          options: { json: { type: "boolean", description: "Print JSON" } },
          async run(input) {
            const activeDays = clock();
            const recent = activeDays.recent(14);
            return reply(
              input.options.json === true,
              { timeZone: activeDays.timeZone, count: activeDays.count, recent },
              `${activeDays.count} active days in ${activeDays.timeZone}. Most recent: ${recent.join(", ") || "none"}.`,
            );
          },
        }),
      },
    }),
  );

  void requestPass();
}

function factsOf(row: ThreadRow): ThreadFacts {
  return {
    id: row.id,
    parentThreadId: row.parentThreadId,
    lifecycleOwnerThreadId: row.lifecycleOwnerThreadId,
    hidden: row.visibility === "hidden",
    environmentId: row.environmentId,
    createdAt: row.createdAt,
    lastReadAt: row.lastReadAt,
    latestAttentionAt: row.latestAttentionAt,
    status: row.status,
    queuedWork: row.queuedWork,
    hasPendingInteraction: row.hasPendingInteraction,
    liveActivity:
      row.activity.activeBackgroundAgentCount +
      row.activity.activeBackgroundCommandCount +
      row.activity.activePlanModeCount +
      row.activity.activeWorkflowCount,
  };
}

function emptyRecord(threadId: string): ShelfRecord {
  return {
    threadId,
    laterUntil: null,
    laterAt: null,
    backlogAt: null,
    doneAt: null,
    doneBy: null,
    blocked: null,
    checkedAt: null,
    keptAt: null,
    whenIdle: null,
  };
}

/** The record that puts a stopped tree on the shelf a filing asks for. */
function filed(threadId: string, filing: Filing, now: number): ShelfRecord {
  const record = emptyRecord(threadId);
  if (filing.shelf === "later") return { ...record, laterUntil: filing.until, laterAt: now };
  if (filing.shelf === "backlog") return { ...record, backlogAt: now };
  return { ...record, doneAt: now, doneBy: "user" };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
