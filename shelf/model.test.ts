import { describe, expect, it } from "vitest";
import {
  ActiveDayClock,
  activityDays,
  blockedBy,
  dayKey,
  descendantsOf,
  environmentsToRetire,
  groupTrees,
  heldFilingOutcome,
  isAutoDoneDue,
  isRecordSpent,
  parseLaterTime,
  placeTree,
  presetTime,
  relativeAge,
  type ShelfRecord,
  type ThreadFacts,
  type Tree,
} from "./model";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 30, 20, 0); // Mon 2026-11-30 12:00 in Los Angeles
const LA = "America/Los_Angeles";

function thread(id: string, overrides: Partial<ThreadFacts> = {}): ThreadFacts {
  return {
    id,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    hidden: false,
    environmentId: `env-${id}`,
    createdAt: NOW - 30 * DAY,
    lastReadAt: NOW - 2 * DAY,
    latestAttentionAt: NOW - 2 * DAY,
    status: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    liveActivity: 0,
    ...overrides,
  };
}

function record(threadId: string, overrides: Partial<ShelfRecord> = {}): ShelfRecord {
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
    ...overrides,
  };
}

function tree(...threads: ThreadFacts[]): Tree {
  const trees = groupTrees(threads);
  expect(trees.size).toBe(1);
  return [...trees.values()][0]!;
}

describe("groupTrees", () => {
  it("folds children and hidden threads into the highest visible ancestor", () => {
    const trees = groupTrees([
      thread("root"),
      thread("child", { parentThreadId: "root" }),
      thread("grandchild", { parentThreadId: "child", hidden: true }),
      thread("orphan", { parentThreadId: "archived-parent" }),
      thread("hidden-root", { hidden: true }),
    ]);
    expect([...trees.keys()].sort()).toEqual(["orphan", "root"]);
    expect(trees.get("root")!.members.map((member) => member.id)).toEqual(["root", "child", "grandchild"]);
  });

  it("rolls up work, questions, queued messages, reads, and attention", () => {
    const rolled = tree(
      thread("root", { latestAttentionAt: NOW - 5 * DAY }),
      thread("child", { parentThreadId: "root", hasPendingInteraction: true, latestAttentionAt: NOW - HOUR, lastReadAt: null }),
      thread("worker", { parentThreadId: "root", liveActivity: 1, queuedWork: "waiting" }),
    );
    expect(rolled).toMatchObject({ working: true, needsUser: true, queued: true, allRead: false, latestAttentionAt: NOW - HOUR });
  });
});

describe("placeTree", () => {
  it("puts running trees on Active and the rest on Working", () => {
    expect(placeTree(tree(thread("a", { status: "active" })), undefined, NOW)).toEqual({ shelf: "active", woke: false });
    expect(placeTree(tree(thread("a")), undefined, NOW)).toEqual({ shelf: "working", woke: false });
  });

  it("puts a tree that needs the user on Needs you, even while it runs", () => {
    const asking = thread("a", { hasPendingInteraction: true });
    expect(placeTree(tree(asking), undefined, NOW)).toEqual({ shelf: "needs", woke: false });
    expect(placeTree(tree({ ...asking, status: "active" }), undefined, NOW).shelf).toBe("needs");
    const childAsking = thread("child", { parentThreadId: "a", hasPendingInteraction: true });
    expect(placeTree(tree(thread("a", { status: "active" }), childAsking), undefined, NOW).shelf).toBe("needs");
    const failed = thread("a", { status: "error", latestAttentionAt: NOW - HOUR });
    expect(placeTree(tree(failed), undefined, NOW).shelf).toBe("needs");
    expect(placeTree(tree({ ...failed, lastReadAt: NOW }), undefined, NOW).shelf).toBe("working");
  });

  it("keeps Later until its time, then wakes the tree until it is opened", () => {
    const deferred = record("a", { laterAt: NOW - DAY, laterUntil: NOW + HOUR });
    expect(placeTree(tree(thread("a")), deferred, NOW)).toEqual({ shelf: "later", woke: false });
    expect(placeTree(tree(thread("a")), deferred, NOW + 2 * HOUR)).toEqual({ shelf: "working", woke: true });
    const opened = thread("a", { lastReadAt: NOW + 90 * 60_000 });
    expect(placeTree(tree(opened), deferred, NOW + 2 * HOUR)).toEqual({ shelf: "working", woke: false });
    expect(isRecordSpent(tree(opened), deferred, NOW + 2 * HOUR)).toBe(true);
  });

  it("keeps Later through new output but returns it early for a question or failure", () => {
    const deferred = record("a", { laterAt: NOW - DAY, laterUntil: NOW + DAY });
    const newOutput = thread("a", { latestAttentionAt: NOW - HOUR, lastReadAt: NOW - 2 * DAY });
    expect(placeTree(tree(newOutput), deferred, NOW).shelf).toBe("later");
    const asking = thread("a", { hasPendingInteraction: true, latestAttentionAt: NOW - HOUR });
    expect(placeTree(tree(asking), deferred, NOW).shelf).toBe("needs");
    const childFailed = thread("child", { parentThreadId: "a", queuedWork: "failed" });
    expect(placeTree(tree(thread("a"), childFailed), deferred, NOW).shelf).toBe("needs");
  });

  it("returns Later early once the user picks the tree up and reads its new output", () => {
    const deferred = record("a", { laterAt: NOW - DAY, laterUntil: NOW + DAY });
    const pickedUp = thread("a", { latestAttentionAt: NOW - HOUR, lastReadAt: NOW - HOUR });
    expect(isRecordSpent(tree(pickedUp), deferred, NOW)).toBe(true);
  });

  it("keeps Backlog with no return time until the tree needs the user or is picked up", () => {
    const shelved = record("a", { backlogAt: NOW - DAY });
    expect(placeTree(tree(thread("a")), shelved, NOW + 365 * DAY).shelf).toBe("backlog");
    const newOutput = thread("a", { latestAttentionAt: NOW - HOUR, lastReadAt: NOW - 2 * DAY });
    expect(placeTree(tree(newOutput), shelved, NOW).shelf).toBe("backlog");
    expect(isRecordSpent(tree(newOutput), shelved, NOW)).toBe(false);
    const asking = thread("a", { hasPendingInteraction: true, latestAttentionAt: NOW - HOUR });
    expect(placeTree(tree(asking), shelved, NOW).shelf).toBe("needs");
    const pickedUp = thread("a", { latestAttentionAt: NOW - HOUR, lastReadAt: NOW - HOUR });
    expect(isRecordSpent(tree(pickedUp), shelved, NOW)).toBe(true);
  });

  it("shows a deferred tree on Active while it runs", () => {
    const running = tree(thread("a", { status: "active" }));
    expect(placeTree(running, record("a", { backlogAt: NOW - DAY }), NOW).shelf).toBe("active");
    expect(placeTree(running, record("a", { laterAt: NOW - DAY, laterUntil: NOW + DAY }), NOW).shelf).toBe("active");
  });

  it("keeps Done until the tree gets something new", () => {
    const done = record("a", { doneAt: NOW - HOUR, doneBy: "user" });
    expect(placeTree(tree(thread("a")), done, NOW).shelf).toBe("done");
    expect(placeTree(tree(thread("a", { hasPendingInteraction: true })), done, NOW).shelf).toBe("done");
    const newer = thread("a", { latestAttentionAt: NOW - 10 * 60_000 });
    expect(placeTree(tree(newer), done, NOW).shelf).toBe("working");
    expect(isRecordSpent(tree(newer), done, NOW)).toBe(true);
  });
});

describe("heldFilingOutcome", () => {
  it("waits while the tree runs or has messages to send, then files", () => {
    expect(heldFilingOutcome(tree(thread("a", { status: "active" })))).toBe("wait");
    expect(heldFilingOutcome(tree(thread("a"), thread("child", { parentThreadId: "a", liveActivity: 1 })))).toBe("wait");
    expect(heldFilingOutcome(tree(thread("a", { queuedWork: "waiting" })))).toBe("wait");
    expect(heldFilingOutcome(tree(thread("a")))).toBe("file");
  });

  it("lapses when the tree stopped because it needs the user", () => {
    expect(heldFilingOutcome(tree(thread("a", { hasPendingInteraction: true })))).toBe("lapse");
    expect(heldFilingOutcome(tree(thread("a", { queuedWork: "failed" })))).toBe("lapse");
    expect(heldFilingOutcome(tree(thread("a", { status: "error", latestAttentionAt: NOW })))).toBe("lapse");
    // A question in a turn that still runs is not a stop.
    expect(heldFilingOutcome(tree(thread("a", { status: "active", hasPendingInteraction: true })))).toBe("wait");
  });
});

describe("isAutoDoneDue", () => {
  const days = (count: number) =>
    new ActiveDayClock(
      Array.from({ length: count }, (_, index) => dayKey(NOW - index * DAY, LA)),
      LA,
    );
  const quiet = (overrides: Partial<ThreadFacts> = {}) =>
    tree(thread("a", { latestAttentionAt: NOW - 40 * DAY, lastReadAt: NOW - 39 * DAY, ...overrides }));

  it("counts active days after the last output, not calendar days", () => {
    expect(isAutoDoneDue(quiet(), undefined, days(15), 15)).toBe(true);
    expect(isAutoDoneDue(quiet(), undefined, days(14), 15)).toBe(false);
    // Thirty calendar days of vacation with no active days do not count.
    const vacation = new ActiveDayClock([dayKey(NOW, LA)], LA);
    expect(isAutoDoneDue(quiet(), undefined, vacation, 15)).toBe(false);
  });

  it("never auto-dones unread, waiting, working, queued, deferred, or disabled trees", () => {
    const clock = days(30);
    expect(isAutoDoneDue(quiet({ lastReadAt: NOW - 41 * DAY }), undefined, clock, 15)).toBe(false);
    expect(isAutoDoneDue(quiet({ hasPendingInteraction: true }), undefined, clock, 15)).toBe(false);
    expect(isAutoDoneDue(quiet({ liveActivity: 1 }), undefined, clock, 15)).toBe(false);
    expect(isAutoDoneDue(quiet({ queuedWork: "waiting" }), undefined, clock, 15)).toBe(false);
    expect(isAutoDoneDue(quiet(), record("a", { laterUntil: NOW + DAY, laterAt: NOW }), clock, 15)).toBe(false);
    expect(isAutoDoneDue(quiet(), record("a", { backlogAt: NOW - 60 * DAY }), clock, 15)).toBe(false);
    expect(isAutoDoneDue(quiet(), undefined, clock, 0)).toBe(false);
  });

  it("starts the clock again when the user kept the tree", () => {
    const kept = record("a", { keptAt: NOW - DAY });
    expect(isAutoDoneDue(quiet(), kept, days(30), 15)).toBe(false);
    expect(isRecordSpent(quiet(), kept, NOW)).toBe(false);
    expect(isRecordSpent(quiet({ latestAttentionAt: NOW }), kept, NOW)).toBe(true);
  });

  it("uses the newest attention in the tree", () => {
    const child = thread("child", { parentThreadId: "a", latestAttentionAt: NOW - DAY, lastReadAt: NOW });
    const withChild = tree(thread("a", { latestAttentionAt: NOW - 40 * DAY, lastReadAt: NOW - 39 * DAY }), child);
    expect(isAutoDoneDue(withChild, undefined, days(30), 15)).toBe(false);
  });
});

describe("ActiveDayClock", () => {
  it("collects read days and days the user started threads", () => {
    const days = activityDays(
      [
        { lastReadAt: NOW, createdAt: NOW - 3 * DAY, startedByUser: true },
        { lastReadAt: null, createdAt: NOW - 5 * DAY, startedByUser: false },
      ],
      LA,
    );
    expect([...days].sort()).toEqual(["2026-11-27", "2026-11-30"]);
    const clock = new ActiveDayClock(days, LA);
    expect(clock.daysAfter(NOW - 4 * DAY)).toBe(2);
    expect(clock.daysAfter(NOW)).toBe(0);
    expect(clock.recent(1)).toEqual(["2026-11-30"]);
  });

  it("uses the user's time zone for the day boundary", () => {
    const lateEvening = Date.UTC(2026, 11, 1, 6, 30); // Nov 30 22:30 in Los Angeles
    expect(dayKey(lateEvening, LA)).toBe("2026-11-30");
    expect(dayKey(lateEvening, "UTC")).toBe("2026-12-01");
  });
});

describe("archive scope", () => {
  it("follows parents and lifecycle owners, hidden threads included", () => {
    const live = [
      thread("root"),
      thread("child", { parentThreadId: "root" }),
      thread("side", { lifecycleOwnerThreadId: "child", hidden: true }),
      thread("other"),
    ];
    expect([...descendantsOf("root", live)].sort()).toEqual(["child", "root", "side"]);
  });

  it("retires only environments no remaining thread uses", () => {
    const live = [
      thread("root", { environmentId: "shared" }),
      thread("child", { environmentId: "own" }),
      thread("other", { environmentId: "shared" }),
      thread("bare", { environmentId: null }),
    ];
    expect(environmentsToRetire(new Set(["root", "child", "bare"]), live)).toEqual(["own"]);
  });
});

describe("blockedBy", () => {
  it("is null when every environment is safe", () => {
    expect(blockedBy([{ environmentId: "e", label: "dynamo", status: "safe" }])).toBeNull();
  });

  it("summarizes unsaved work that can go to trash", () => {
    const blocked = blockedBy([
      { environmentId: "e1", label: "dynamo", status: "trash", truncated: false, entries: [
        { repo: "dynamo", path: "a.py", kind: "changed" },
        { repo: "dynamo", path: "b.py", kind: "untracked" },
      ] },
      { environmentId: "e2", label: "arx", status: "trash", truncated: true, entries: [{ repo: null, path: "notes.md", kind: "extra" }] },
    ]);
    expect(blocked).toMatchObject({ summary: "3+ unsaved files", archivable: true });
  });

  it("lets the user archive anyway when every folder was checked, and not otherwise", () => {
    const personal = { environmentId: "e1", label: "personal workspace", status: "delete" as const, files: ["notes.md"], truncated: false };
    expect(blockedBy([personal])).toMatchObject({ summary: "Folder has files", archivable: true });
    const unchecked = { environmentId: "e2", label: "x", status: "blocked" as const, reason: "Workspaces did not answer" };
    expect(blockedBy([unchecked])).toMatchObject({ summary: "Can't check", archivable: false });
    const trash = { environmentId: "e3", label: "dynamo", status: "trash" as const, truncated: false, entries: [{ repo: "dynamo", path: "a.py", kind: "changed" as const }] };
    expect(blockedBy([trash, personal])).toMatchObject({ summary: "Needs a look", archivable: true });
    expect(blockedBy([trash, unchecked])).toMatchObject({ summary: "Needs a look", archivable: false });
  });
});

describe("Later times", () => {
  it("resolves presets in the user's time zone", () => {
    expect(presetTime("1h", NOW, LA)).toBe(NOW + HOUR);
    expect(new Date(presetTime("evening", NOW, LA)!).toISOString()).toBe("2026-12-01T02:00:00.000Z");
    expect(new Date(presetTime("tomorrow", NOW, LA)!).toISOString()).toBe("2026-12-01T17:00:00.000Z");
    // NOW is a Monday, so next Monday is a week out.
    expect(new Date(presetTime("monday", NOW, LA)!).toISOString()).toBe("2026-12-07T17:00:00.000Z");
    expect(presetTime("2w", NOW, LA)).toBe(NOW + 14 * DAY);
  });

  it("has no evening once 18:00 has passed", () => {
    expect(presetTime("evening", Date.UTC(2026, 11, 1, 3, 0), LA)).toBeNull();
  });

  it("follows daylight saving time changes", () => {
    const beforeSpringForward = Date.UTC(2026, 2, 7, 20, 0); // Sat Mar 7, PST
    expect(new Date(presetTime("tomorrow", beforeSpringForward, LA)!).toISOString()).toBe("2026-03-08T16:00:00.000Z");
  });

  it("parses durations, presets, and dates from the CLI", () => {
    expect(parseLaterTime("3d", NOW, LA)).toBe(NOW + 3 * DAY);
    expect(parseLaterTime("tomorrow", NOW, LA)).toBe(presetTime("tomorrow", NOW, LA));
    expect(parseLaterTime("2026-12-24T09:00:00Z", NOW, LA)).toBe(Date.UTC(2026, 11, 24, 9));
    expect(parseLaterTime("2020-01-01", NOW, LA)).toBeNull();
    expect(parseLaterTime("soon", NOW, LA)).toBeNull();
    expect(parseLaterTime("0h", NOW, LA)).toBeNull();
  });
});

describe("relativeAge", () => {
  it("shortens ages", () => {
    expect(relativeAge(NOW - 20_000, NOW)).toBe("now");
    expect(relativeAge(NOW - 5 * 60_000, NOW)).toBe("5m");
    expect(relativeAge(NOW - 2 * HOUR, NOW)).toBe("2h");
    expect(relativeAge(NOW - 3 * DAY, NOW)).toBe("3d");
    expect(relativeAge(NOW - 15 * DAY, NOW)).toBe("2w");
    expect(relativeAge(NOW - 400 * DAY, NOW)).toBe("1y");
  });
});
