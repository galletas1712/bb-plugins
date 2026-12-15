import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ThreadTitle,
  experimental_Icon as Icon,
  experimental_resolveThreadStatus as resolveThreadStatus,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useSidebarThreadSplit as useSidebarThreadSplit,
  experimental_useSidebarThreads as useSidebarThreads,
  useRpc,
  useSidebarThreadDraft,
  useSidebarThreadShortcut,
  type PluginSidebarThread,
  type PluginSidebarThreadIndicator,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import { useShelfActions, type ShelfActions } from "./actions.js";
import { arrangeShelves, type ShelfRow } from "./arrange.js";
import { rpcContract } from "./contract.js";
import { browserTimeZone, formatReturn } from "./time.js";
import { presetTime, relativeAge, type Shelf } from "./model.js";
import { ReviewDialog } from "./review-dialog.js";
import { RowMenu } from "./row-menu.js";
import { useRowSwipe, type SwipeAction } from "./swipe.js";

const SHELF_LABEL: Record<Shelf, string> = {
  needs: "Needs you",
  working: "Working",
  active: "Active",
  later: "Later",
  backlog: "Backlog",
  done: "Done",
};
const COLLAPSIBLE: ReadonlySet<Shelf> = new Set(["active", "later", "backlog", "done"]);
/**
 * Each shelf's color, filling its section edge to edge so sections stand apart
 * while scrolling: amber for threads that need you, green for running agents,
 * blue for Working, yellow for Later, orange for Backlog, and gray for Done.
 * Needs you is the one to see first, so its tint is the strongest. Working is
 * the largest, so its tint is the lightest.
 */
const SHELF_TINT: Record<Shelf, string> = {
  needs: "bg-[color-mix(in_oklch,var(--warning)_16%,transparent)]",
  active: "bg-[color-mix(in_oklch,var(--success)_8%,transparent)]",
  working: "bg-[color-mix(in_oklch,var(--primary)_6%,transparent)]",
  later: "bg-[color-mix(in_oklch,var(--attention)_8%,transparent)]",
  backlog: "bg-[color-mix(in_oklch,var(--warning)_7%,transparent)]",
  done: "bg-[color-mix(in_oklch,var(--foreground)_4%,transparent)]",
};
const SHELF_INK: Record<Shelf, string> = {
  needs: "text-foreground",
  active: "text-[var(--success)]",
  working: "text-foreground/80",
  later: "text-[var(--attention)]",
  backlog: "text-[var(--warning)]",
  done: "text-muted-foreground",
};
const COLLAPSED_KEY = "shelf:collapsed";
const EXPANDED_KEY = "shelf:expanded";
const SHOW_ARCHIVED_KEY = "shelf:showArchived";
// Ages and Later returns are shown to the minute.
const TICK_MS = 30_000;

/** The sidebar thread list: every open thread on a shelf, and archived threads on Done when asked. */
export function ShelfList({ activeThreadId, onNavigate }: PluginThreadListProps) {
  const [showArchived, setShowArchived] = useStoredFlag(SHOW_ARCHIVED_KEY);
  const { status, threads, projects, experimental_archived: archived } = useSidebarThreads({
    experimental_lifecycles: showArchived ? ["active", "archived"] : ["active"],
  });
  const { data } = useRpcQuery({ contract: rpcContract, method: "state", input: {} });
  const rpc = useRpc<typeof rpcContract>();
  useEffect(() => {
    rpc.call("setTimeZone", { timeZone: browserTimeZone() }).catch(() => undefined);
  }, [rpc]);
  const now = useNow();
  const records = useMemo(() => new Map((data?.records ?? []).map((record) => [record.threadId, record])), [data]);
  const groups = useMemo(
    () => arrangeShelves(showArchived ? threads : threads.filter((thread) => !thread.isArchived), records, now),
    [threads, showArchived, records, now],
  );
  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const [collapsed, toggle] = useStoredSet<Shelf>(COLLAPSED_KEY, (value) => COLLAPSIBLE.has(value as Shelf));
  const [expanded, toggleExpanded] = useStoredSet<string>(EXPANDED_KEY, () => true);
  const actions = useShelfActions();

  if (status === "loading") return <p className="px-3 py-2 text-sm text-muted-foreground">Loading threads…</p>;
  if (status === "error") return <p className="px-3 py-2 text-sm text-destructive">Could not load threads.</p>;
  return (
    <div className="flex flex-col">
      {groups.map(({ shelf, rows }) =>
        rows.length === 0 && shelf !== "working" && shelf !== "done" ? null : (
          <section key={shelf} aria-label={SHELF_LABEL[shelf]} data-shelf={shelf} className={cn("px-1 py-2", SHELF_TINT[shelf])}>
            <ShelfHeader
              shelf={shelf}
              count={rows.length}
              collapsed={collapsed.has(shelf)}
              more={shelf === "done" && showArchived && archived?.hasNextPage === true}
              onToggle={COLLAPSIBLE.has(shelf) ? () => toggle(shelf) : undefined}
              extra={
                shelf === "done" ? (
                  <button
                    type="button"
                    aria-pressed={showArchived}
                    className={cn(
                      "flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-xs hover:bg-state-hover hover:text-foreground",
                      showArchived ? "text-foreground" : "text-muted-foreground/70",
                    )}
                    onClick={() => setShowArchived(!showArchived)}
                  >
                    <Icon name="Archive" className="size-3" />
                    Archived
                  </button>
                ) : undefined
              }
            />
            {!collapsed.has(shelf) && (
              <div className="mt-1 flex flex-col gap-px">
                {rows.length === 0 ? (
                  shelf === "working" && <p className="px-2 py-1 text-xs text-muted-foreground">Nothing here.</p>
                ) : (
                  rows.map((row) => (
                    <ThreadRow
                      key={row.thread.id}
                      row={row}
                      expanded={expanded.has(row.thread.id)}
                      onToggleExpanded={() => toggleExpanded(row.thread.id)}
                      activeThreadId={activeThreadId}
                      projectName={projectNames.get(row.thread.projectId) ?? null}
                      now={now}
                      actions={actions}
                      onNavigate={onNavigate}
                    />
                  ))
                )}
                {shelf === "done" && showArchived && archived !== null && (archived.hasNextPage || archived.status === "loading") && (
                  <button
                    type="button"
                    className="mx-2 mt-1 cursor-pointer self-start rounded px-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:cursor-default"
                    disabled={archived.isFetchingNextPage || archived.status === "loading"}
                    onClick={() => void archived.fetchNextPage()}
                  >
                    {archived.isFetchingNextPage || archived.status === "loading" ? "Loading archived threads…" : "Show more archived"}
                  </button>
                )}
              </div>
            )}
          </section>
        ),
      )}
    </div>
  );
}

/** A shelf's label and count, with the collapse chevron at the right end. */
function ShelfHeader({
  shelf,
  count,
  more = false,
  collapsed,
  onToggle,
  extra,
}: {
  shelf: Shelf;
  count: number;
  /** More rows exist than were loaded. */
  more?: boolean;
  collapsed: boolean;
  onToggle: (() => void) | undefined;
  /** A control at the right end, outside the collapse button. */
  extra?: ReactNode;
}) {
  const label = (
    <>
      <span className={SHELF_INK[shelf]}>{SHELF_LABEL[shelf]}</span>
      {(collapsed || shelf !== "working") && (
        <span className="tabular-nums text-muted-foreground/60">
          {count}
          {more && "+"}
        </span>
      )}
      {onToggle !== undefined && (
        <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="ml-auto size-3.5 text-muted-foreground/60" />
      )}
    </>
  );
  const className = "flex w-full min-w-0 items-center gap-2 px-2 text-xs font-medium text-muted-foreground/80";
  const header =
    onToggle === undefined ? (
      <div className={className}>{label}</div>
    ) : (
      <button type="button" className={cn(className, "cursor-pointer")} aria-expanded={!collapsed} onClick={onToggle}>
        {label}
      </button>
    );
  return extra === undefined ? (
    header
  ) : (
    <div className="flex items-center gap-1 pr-1">
      {header}
      {extra}
    </div>
  );
}

function ThreadRow({
  row,
  expanded,
  onToggleExpanded,
  activeThreadId,
  projectName,
  now,
  actions,
  onNavigate,
}: {
  row: ShelfRow;
  expanded: boolean;
  onToggleExpanded: () => void;
  activeThreadId: string | null;
  projectName: string | null;
  now: number;
  actions: ShelfActions;
  onNavigate: () => void;
}) {
  const { thread, children, folded, placement, record } = row;
  const [reviewing, setReviewing] = useState(false);
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const hiddenThreads = expanded ? folded.filter((member) => member.isHidden) : folded;
  const status = resolveThreadStatus({ thread, hiddenThreads, hasUnsubmittedDraft, rowStatus: null });
  const childActive = !expanded && children.some((child) => child.id === activeThreadId);
  const blocked = placement.shelf === "done" ? record?.blocked ?? null : null;
  const archived = thread.isArchived;

  let detail: ReactNode = null;
  if (placement.shelf === "later" && record?.laterUntil != null) detail = `Back ${formatReturn(record.laterUntil, now)}`;
  else if (placement.shelf === "done" && !archived) detail = blocked?.summary ?? "Archiving…";
  else if (record?.whenIdle != null) detail = `${SHELF_LABEL[record.whenIdle.shelf]} once it stops`;

  return (
    <div>
      <RowShell
        thread={thread}
        active={thread.id === activeThreadId || childActive}
        tone={archived ? null : blocked !== null ? "blocked" : toneOf([thread, ...folded])}
        onSwipe={placement.shelf === "active" || placement.shelf === "done" ? null : (action) => file(actions, thread.id, action)}
        onNavigate={onNavigate}
      >
        {/* Every row keeps the toggle's column, so all titles start at the same place. */}
        <span className="flex h-4 w-3.5 shrink-0 self-center">
        {children.length > 0 && (
          <button
            type="button"
            className="flex h-4 w-3.5 cursor-pointer items-center justify-center rounded text-[0.6875rem] tabular-nums text-muted-foreground hover:bg-state-hover hover:text-foreground"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Hide" : "Show"} ${children.length} ${children.length === 1 ? "sub-thread" : "sub-threads"}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onToggleExpanded();
            }}
          >
            {expanded ? <Icon name="ChevronDown" className="size-3" /> : children.length}
          </button>
        )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          {/* The title runs up to the age. Everything else goes on the second line, which has room to spare. */}
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn("min-w-0 flex-1 truncate text-sm leading-5", thread.isUnread ? "font-medium text-foreground" : "text-sidebar-foreground")}>
              <ThreadTitle threadId={thread.id} />
            </span>
            {!status.isWorking && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title={archived ? "Archived" : undefined}>
                {relativeAge(archived ? thread.archivedAt ?? row.latestAttentionAt : row.latestAttentionAt, now)}
              </span>
            )}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              {placement.woke && <span className="shrink-0 font-medium text-foreground">Woke</span>}
              {projectName !== null && <span className={cn("truncate", detail !== null && "shrink-0")}>{projectName}</span>}
              {blocked !== null ? (
                // The reason opens Review, so it works on phones, which show no row buttons.
                <button
                  type="button"
                  className="min-w-0 cursor-pointer truncate rounded text-left text-foreground underline-offset-2 hover:underline"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setReviewing(true);
                  }}
                >
                  {blocked.summary}
                </button>
              ) : (
                detail !== null && <span className="truncate">{detail}</span>
              )}
            </span>
            {/* Phones show no buttons and file threads from the long-press menu. Running threads are not filed. */}
            {placement.shelf !== "active" && <RowActions
              shelf={archived ? "archived" : placement.shelf}
              canReview={blocked !== null}
              onFile={(action) => file(actions, thread.id, action)}
              onRestore={() => void (archived ? actions.unarchive(thread.id) : actions.restore(thread.id))}
              onReview={() => setReviewing(true)}
            />}
          </span>
        </span>
      </RowShell>
      {expanded && (
        <div className="ml-[0.6875rem] flex flex-col gap-px border-l border-border pl-2.5">
          {children.map((child) => (
            <ChildRow key={child.id} thread={child} active={child.id === activeThreadId} now={now} onNavigate={onNavigate} />
          ))}
        </div>
      )}
      {blocked !== null && (
        <ReviewDialog
          open={reviewing}
          onOpenChange={setReviewing}
          title={thread.displayTitle}
          blocked={blocked}
          onArchive={() => void actions.archive(thread.id)}
        />
      )}
    </div>
  );
}

function ChildRow({
  thread,
  active,
  now,
  onNavigate,
}: {
  thread: PluginSidebarThread;
  active: boolean;
  now: number;
  onNavigate: () => void;
}) {
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const status = resolveThreadStatus({ thread, hiddenThreads: [], hasUnsubmittedDraft, rowStatus: null });
  return (
    <RowShell thread={thread} active={active} tone={toneOf([thread])} onNavigate={onNavigate}>
      <span className={cn("min-w-0 flex-1 truncate text-sm leading-5", thread.isUnread ? "font-medium text-foreground" : "text-sidebar-foreground")}>
        <ThreadTitle threadId={thread.id} />
      </span>
      <span className="flex h-5 shrink-0 items-center text-xs tabular-nums text-muted-foreground">
        {status.isWorking ? "" : relativeAge(thread.latestAttentionAt, now)}
      </span>
    </RowShell>
  );
}

/** The row's link, Shelf's thread menu on right click or long press, and split dragging. */
function RowShell({
  thread,
  active,
  tone,
  onSwipe = null,
  onNavigate,
  children,
}: {
  thread: PluginSidebarThread;
  active: boolean;
  tone: Tone | null;
  /** Filing by swipe on touch screens, or null for rows that cannot be filed. */
  onSwipe?: ((action: SwipeAction) => void) | null;
  onNavigate: () => void;
  children: ReactNode;
}) {
  const { splitProps } = useSidebarThreadSplit(thread.id);
  const shortcut = useSidebarThreadShortcut(thread.id);
  const swipe = useRowSwipe(onSwipe);
  return (
    <RowMenu thread={actionTarget(thread)}>
      <div
        className={cn("relative rounded-md", onSwipe !== null && "touch-pan-y")}
        // bb's own sidebar swipe (closing the drawer) leaves these rows to us.
        data-no-sidebar-swipe={onSwipe !== null ? "" : undefined}
        data-vaul-no-drag={onSwipe !== null ? "" : undefined}
        {...swipe.handlers}
      >
      {swipe.dx !== 0 && <SwipeReveal dx={swipe.dx} pending={swipe.pending} />}
      <div
        className={cn(
          "group/row relative flex items-start gap-1.5 rounded-md py-1.5 pl-1 pr-1.5",
          active ? "bg-sidebar-accent" : "hover:bg-state-hover",
          swipe.dx === 0 ? "transition-transform duration-150" : "bg-sidebar",
        )}
        style={swipe.dx === 0 ? undefined : { transform: `translateX(${swipe.dx}px)` }}
      >
        {tone !== null && (
          <span
            data-tone={tone}
            className={cn("absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-full", TONE_CLASS[tone])}
          >
            <span className="sr-only">{TONE_LABEL[tone]}</span>
          </span>
        )}
        <a
          href={thread.href}
          draggable={false}
          data-sidebar-thread-shortcut-target=""
          data-sidebar-thread-id={thread.id}
          aria-label={thread.displayTitle}
          aria-current={active ? "page" : undefined}
          aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
          className="absolute inset-0 rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          {...splitProps}
          onClick={(event) => {
            if (swipe.consumeClick()) event.preventDefault();
            else onNavigate();
          }}
        />
        <div className="pointer-events-none relative flex min-w-0 flex-1 items-start gap-1 [&_button]:pointer-events-auto">
          {children}
        </div>
      </div>
      </div>
    </RowMenu>
  );
}

/** Filing buttons on hover: one click each, and the same three actions as a swipe. */
function RowActions({
  shelf,
  canReview,
  onFile,
  onRestore,
  onReview,
}: {
  /** Where the row sits, or "archived" for an archived thread on Done. */
  shelf: Shelf | "archived";
  canReview: boolean;
  onFile: (action: SwipeAction) => void;
  onRestore: () => void;
  onReview: () => void;
}) {
  return (
    <span className="-my-0.5 hidden shrink-0 items-center gap-0.5 group-hover/row:flex group-has-[a:focus-visible]/row:flex pointer-coarse:hidden">
      {shelf === "archived" ? (
        <RowButton icon="ArchiveRestore" label="Unarchive" onClick={onRestore} />
      ) : shelf === "done" ? (
        <>
          {canReview && <RowButton icon="AlertTriangle" label="Review" onClick={onReview} />}
          <RowButton icon="RotateCcw" label="Back to Working" onClick={onRestore} />
        </>
      ) : (
        <>
          {shelf !== "later" && <RowButton icon="Clock" label="Tomorrow" onClick={() => onFile("tomorrow")} />}
          {shelf !== "backlog" && <RowButton icon="ListTodo" label="Backlog" onClick={() => onFile("backlog")} />}
          {(shelf === "later" || shelf === "backlog") && <RowButton icon="RotateCcw" label="Back to Working" onClick={onRestore} />}
          <RowButton icon="Check" label="Done" onClick={() => onFile("done")} />
        </>
      )}
    </span>
  );
}

function RowButton({ icon, label, onClick, ...rest }: { icon: string; label: string; onClick?: () => void }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className="pointer-events-auto flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick?.();
      }}
      {...rest}
    >
      <Icon name={icon} className="size-3.5" />
    </button>
  );
}

/**
 * What a row's left edge says without taking width: amber when it or a
 * sub-thread waits on you, red when something failed or a Done thread could
 * not be archived, and a dim bar when there is output you have not read.
 */
type Tone = "failed" | "blocked" | "waiting" | "unread";
const TONE_CLASS: Record<Tone, string> = {
  failed: "bg-destructive",
  blocked: "bg-destructive",
  waiting: "bg-[var(--warning)]",
  unread: "bg-muted-foreground/50",
};
const TONE_LABEL: Record<Tone, string> = { failed: "Failed", blocked: "Not archived", waiting: "Needs you", unread: "Unread" };

function toneOf(threads: readonly PluginSidebarThread[]): Tone | null {
  if (threads.some((thread) => thread.hasPendingInteraction || thread.indicator === "waiting-for-input")) return "waiting";
  if (threads.some((thread) => FAILED.has(thread.indicator))) return "failed";
  if (threads.some((thread) => thread.isUnread)) return "unread";
  return null;
}

/** One click, swipe, or menu choice: tomorrow morning, Backlog, or Done. */
function file(actions: ShelfActions, threadId: string, action: SwipeAction): void {
  if (action === "done") {
    void actions.done(threadId);
    return;
  }
  if (action === "backlog") {
    void actions.backlog(threadId);
    return;
  }
  const until = presetTime("tomorrow", Date.now(), browserTimeZone());
  if (until !== null) void actions.later(threadId, until);
}

const SWIPE_LOOK: Record<SwipeAction, { icon: string; label: string; className: string }> = {
  tomorrow: { icon: "Clock", label: "Tomorrow", className: "bg-[color-mix(in_oklch,var(--attention)_30%,transparent)] text-foreground" },
  backlog: { icon: "ListTodo", label: "Backlog", className: "bg-[color-mix(in_oklch,var(--foreground)_18%,transparent)] text-foreground" },
  done: { icon: "Check", label: "Done", className: "bg-[color-mix(in_oklch,var(--success)_30%,transparent)] text-foreground" },
};

/** Behind a row being swiped: what letting go would do, dimmed until the swipe is far enough. */
function SwipeReveal({ dx, pending }: { dx: number; pending: SwipeAction | null }) {
  const look = SWIPE_LOOK[pending ?? (dx > 0 ? "tomorrow" : "done")];
  return (
    <div
      aria-hidden
      className={cn(
        "absolute inset-0 flex items-center rounded-md px-3 text-xs font-medium",
        dx > 0 ? "justify-start" : "justify-end",
        pending === null ? "bg-state-hover text-muted-foreground" : look.className,
      )}
    >
      <span className="flex items-center gap-1.5">
        <Icon name={look.icon} className="size-3.5" />
        {look.label}
      </span>
    </div>
  );
}
const FAILED: ReadonlySet<PluginSidebarThreadIndicator> = new Set(["unread-error", "queued-failed"]);

function actionTarget(thread: PluginSidebarThread) {
  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId,
    parentNotifications: thread.parentNotifications,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    sectionId: thread.sectionId,
    isUnread: thread.isUnread,
    status: thread.status,
    environment: thread.environment?.id == null ? null : { id: thread.environment.id, path: thread.environment.path },
  };
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A switch this browser remembers. */
function useStoredFlag(key: string): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => localStorage.getItem(key) === "true");
  const set = useCallback(
    (next: boolean) => {
      localStorage.setItem(key, String(next));
      setValue(next);
    },
    [key],
  );
  return [value, set];
}

/** A set this browser remembers, such as the collapsed shelves or the expanded rows. */
function useStoredSet<T extends string>(key: string, isValid: (value: string) => boolean): [ReadonlySet<T>, (value: T) => void] {
  const [values, setValues] = useState<ReadonlySet<T>>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      return new Set(Array.isArray(saved) ? saved.filter((value): value is T => typeof value === "string" && isValid(value)) : []);
    } catch {
      return new Set();
    }
  });
  const toggle = useCallback(
    (value: T) => {
      setValues((current) => {
        const next = new Set(current);
        if (!next.delete(value)) next.add(value);
        localStorage.setItem(key, JSON.stringify([...next]));
        return next;
      });
    },
    [key],
  );
  return [values, toggle];
}
