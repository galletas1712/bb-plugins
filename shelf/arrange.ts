import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { groupTrees, placeTree, SHELVES, type Placement, type Shelf, type ShelfRecord, type ThreadFacts } from "./model.js";

export interface ShelfRow {
  thread: PluginSidebarThread;
  /** Sub-threads the row can expand to show. */
  children: PluginSidebarThread[];
  /** Every thread folded into the row, hidden ones included. Their status rolls up into the row's. */
  folded: PluginSidebarThread[];
  placement: Placement;
  record: ShelfRecord | undefined;
  latestAttentionAt: number;
}

export interface ShelfGroup {
  shelf: Shelf;
  rows: ShelfRow[];
}

export function factsOfSidebarThread(thread: PluginSidebarThread): ThreadFacts {
  return {
    id: thread.id,
    parentThreadId: thread.parentThreadId,
    lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId,
    hidden: thread.isHidden,
    environmentId: thread.environment?.id ?? null,
    createdAt: thread.createdAt,
    lastReadAt: thread.lastReadAt,
    latestAttentionAt: thread.latestAttentionAt,
    status: thread.status,
    queuedWork: thread.queuedWork,
    hasPendingInteraction: thread.hasPendingInteraction,
    liveActivity:
      thread.activity.workflows + thread.activity.backgroundAgents + thread.activity.backgroundCommands + thread.activity.planMode,
  };
}

/**
 * Sorts the sidebar's threads onto shelves, in shelf order. Needs you,
 * Active, and Working show the newest activity first, Later the soonest return, and
 * Backlog the latest decision. Done shows the threads still waiting on a
 * review first, then archived threads, most recently archived first.
 */
export function arrangeShelves(
  threads: readonly PluginSidebarThread[],
  records: ReadonlyMap<string, ShelfRecord>,
  now: number,
): ShelfGroup[] {
  const open = threads.filter((thread) => !thread.isArchived);
  const byId = new Map(open.map((thread) => [thread.id, thread]));
  const groups = new Map<Shelf, ShelfRow[]>(SHELVES.map((shelf) => [shelf, []]));
  for (const tree of groupTrees(open.map(factsOfSidebarThread)).values()) {
    const record = records.get(tree.root.id);
    const placement = placeTree(tree, record, now);
    const folded = tree.members.slice(1).map((member) => byId.get(member.id)!);
    groups.get(placement.shelf)!.push({
      thread: byId.get(tree.root.id)!,
      children: folded.filter((thread) => !thread.isHidden),
      folded,
      placement,
      record,
      latestAttentionAt: tree.latestAttentionAt,
    });
  }
  const openIds = new Set(byId.keys());
  const archived = threads.filter((thread) => thread.isArchived);
  const archivedById = new Map(archived.map((thread) => [thread.id, thread]));
  for (const tree of groupTrees(archived.map(factsOfSidebarThread)).values()) {
    const root = archivedById.get(tree.root.id)!;
    // A sub-thread archived on its own belongs to its parent's open row.
    if (root.parentThreadId !== null && openIds.has(root.parentThreadId)) continue;
    const folded = tree.members.slice(1).map((member) => archivedById.get(member.id)!);
    groups.get("done")!.push({
      thread: root,
      children: folded.filter((thread) => !thread.isHidden),
      folded,
      placement: { shelf: "done", woke: false },
      record: undefined,
      latestAttentionAt: tree.latestAttentionAt,
    });
  }
  const doneAt = (row: ShelfRow) => (row.thread.isArchived ? row.thread.archivedAt : row.record?.doneAt) ?? 0;
  const order: Record<Shelf, (a: ShelfRow, b: ShelfRow) => number> = {
    needs: (a, b) => b.latestAttentionAt - a.latestAttentionAt,
    working: (a, b) => b.latestAttentionAt - a.latestAttentionAt,
    active: (a, b) => b.latestAttentionAt - a.latestAttentionAt,
    later: (a, b) => (a.record?.laterUntil ?? 0) - (b.record?.laterUntil ?? 0),
    backlog: (a, b) => (b.record?.backlogAt ?? 0) - (a.record?.backlogAt ?? 0),
    done: (a, b) => Number(a.thread.isArchived) - Number(b.thread.isArchived) || doneAt(b) - doneAt(a),
  };
  return SHELVES.map((shelf) => ({ shelf, rows: groups.get(shelf)!.sort(order[shelf]) }));
}
