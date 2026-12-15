// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { presetTime } from "./model.js";
import type { PluginSidebarThread, PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./contract";
import type { ShelfRecord } from "./model";

const app = await loadPluginApp(() => import("./app"));
const list = app.threadLists[0]!;
const onNavigate = vi.fn();
const props = { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate, searchQuery: "" };

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30, 20, 0);

function thread(id: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    projectId: "dynamo",
    title: `Thread ${id}`,
    titleFallback: null,
    displayTitle: `Thread ${id}`,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "claude-code",
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: `/threads/${id}`,
    isHidden: false,
    environment: { id: `env-${id}`, name: null, branchName: null, path: null, isWorktree: null, providerId: "workspaces", workspaceDisplayKind: null },
    host: null,
    createdAt: NOW - 10 * DAY,
    updatedAt: NOW - DAY,
    lastReadAt: NOW - DAY,
    latestAttentionAt: NOW - DAY,
    ...overrides,
  } as PluginSidebarThread;
}

function record(threadId: string, overrides: Partial<ShelfRecord>): ShelfRecord {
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

const blocked = {
  summary: "2 unsaved files in dynamo",
  archivable: true,
  environments: [
    {
      environmentId: "env-d",
      label: "dynamo",
      status: "trash" as const,
      truncated: false,
      entries: [
        { repo: "dynamo", path: "lib/a.py", kind: "changed" as const },
        { repo: "dynamo", path: "notes.txt", kind: "untracked" as const },
      ],
    },
  ],
};

function render(threads: PluginSidebarThread[], records: ShelfRecord[] = [], state: Record<string, unknown> = {}) {
  const handlers = {
    state: vi.fn(() => ({ records })),
    setTimeZone: vi.fn((input: { timeZone: string }) => input),
    later: vi.fn((input: { threadId: string; until: number }) => ({ threadId: input.threadId, laterUntil: input.until, held: false })),
    backlog: vi.fn((input: { threadId: string }) => ({ ...input, held: false })),
    done: vi.fn(() => ({ status: "archived" as const, archivedThreadIds: ["a"] })),
    archive: vi.fn(() => ({ status: "archived" as const, archivedThreadIds: ["d"] })),
    restore: vi.fn((input: { threadId: string }) => input),
  };
  const slot = renderSlot<PluginThreadListProps, typeof rpcContract>(list, props, {
    threadActions: state.threadActions as never,
    sidebarThreads: { status: "ready", threads, ...state, projects: [{ id: "dynamo", name: "dynamo", isPersonal: false, href: "/p/dynamo", settingsHref: "/p/dynamo/settings" }] },
    rpc: handlers,
    experimental_rpcContract: rpcContract,
  });
  return { slot, handlers };
}

const shelves = (container: HTMLElement) => [...container.querySelectorAll("[data-shelf]")].map((node) => node.getAttribute("data-shelf"));
const rowOf = (title: string) => screen.getAllByText(title).find((node) => node.closest(".group\\/row"))!.closest(".group\\/row") as HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ShelfList", () => {
  it("shows Active, Working, Later, and Done in that order and hides empty shelves except Done's header", async () => {
    const { slot } = render(
      [thread("w", { status: "active", indicator: "runtime" }), thread("a"), thread("l"), thread("d")],
      [record("l", { laterUntil: NOW + DAY, laterAt: NOW }), record("d", { doneAt: NOW, doneBy: "user", blocked })],
    );
    await waitFor(() => expect(shelves(slot.container)).toEqual(["active", "working", "later", "done"]));
    const later = slot.container.querySelector('[data-shelf="later"]') as HTMLElement;
    expect(within(later).getByText("Thread l")).toBeTruthy();
    expect(within(later).getByText(/^Back /)).toBeTruthy();
    const done = slot.container.querySelector('[data-shelf="done"]') as HTMLElement;
    expect(within(done).getByText("2 unsaved files in dynamo")).toBeTruthy();

    const { slot: quiet } = render([thread("a")]);
    await waitFor(() => expect(shelves(quiet.container)).toEqual(["working", "done"]));
  });

  it("lists threads that need you first, running or not, and hides the section when none do", async () => {
    const { slot } = render([
      thread("w", { status: "active", indicator: "runtime" }),
      thread("q", { status: "active", indicator: "waiting-for-input", hasPendingInteraction: true }),
      thread("f", { status: "error", indicator: "unread-error", isUnread: true, lastReadAt: NOW - 2 * DAY }),
      thread("a"),
    ]);
    await waitFor(() => expect(shelves(slot.container)).toEqual(["needs", "active", "working", "done"]));
    const needs = slot.container.querySelector('[data-shelf="needs"]') as HTMLElement;
    expect(needs.getAttribute("aria-label")).toBe("Needs you");
    expect(within(needs).getByText("Thread q")).toBeTruthy();
    expect(within(needs).getByText("Thread f")).toBeTruthy();
    expect(within(rowOf("Thread q")).getByRole("button", { name: "Done" })).toBeTruthy();
    expect(within(rowOf("Thread q")).queryByRole("button", { name: "Back to Working" })).toBeNull();
  });

  it("says on a running row which shelf it goes to once it stops", async () => {
    render(
      [thread("w", { status: "active", indicator: "runtime" })],
      [record("w", { whenIdle: { shelf: "done", by: "w" } })],
    );
    expect(await screen.findByText("Done once it stops")).toBeTruthy();
  });

  it("folds sub-threads into their parent and shows them on request", async () => {
    render([thread("p"), thread("c", { parentThreadId: "p" })]);
    await screen.findByText("Thread p");
    expect(screen.queryByText("Thread c")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Show 1 sub-thread" });
    expect(toggle.textContent).toBe("1");
    fireEvent.click(toggle);
    expect(screen.getByText("Thread c")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("shelf:expanded")!)).toEqual(["p"]);
  });

  it("shows how many sub-threads a row folds, in place of a status icon", async () => {
    render([thread("p"), thread("c1", { parentThreadId: "p" }), thread("c2", { parentThreadId: "p" })]);
    const toggle = await screen.findByRole("button", { name: "Show 2 sub-threads" });
    expect(toggle.textContent).toBe("2");
    // Rows without sub-threads spend no width on a toggle.
    render([thread("solo")]);
    expect(within(rowOf("Thread solo")).queryByRole("button", { name: /sub-thread/ })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Hide 2 sub-threads" })).toBeTruthy();
  });

  it("marks waiting, failed, and unread rows on their left edge, and leaves the rest plain", async () => {
    const { slot } = render([
      thread("f", { indicator: "unread-error", isUnread: true }),
      thread("w", { indicator: "waiting-for-input", hasPendingInteraction: true }),
      thread("u", { indicator: "unread-success", isUnread: true }),
      thread("r"),
    ]);
    await screen.findByText("Thread f");
    const tone = (title: string) => rowOf(title).querySelector("[data-tone]")?.getAttribute("data-tone") ?? null;
    expect(tone("Thread f")).toBe("failed");
    expect(tone("Thread w")).toBe("waiting");
    expect(tone("Thread u")).toBe("unread");
    expect(tone("Thread r")).toBeNull();
    expect(slot.container.querySelectorAll("[data-tone]")).toHaveLength(3);
  });

  it("shows a sub-thread's question on its parent's edge", async () => {
    render([thread("p"), thread("c", { parentThreadId: "p", hasPendingInteraction: true, indicator: "waiting-for-input" })]);
    await screen.findByText("Thread p");
    expect(rowOf("Thread p").querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("waiting");
  });

  it("shows no filing buttons on a running thread", async () => {
    render([thread("w", { status: "active", indicator: "runtime" }), thread("a")]);
    await screen.findByText("Thread w");
    expect(within(rowOf("Thread w")).queryByRole("button", { name: "Done" })).toBeNull();
    expect(within(rowOf("Thread a")).getByRole("button", { name: "Done" })).toBeTruthy();
  });

  it("shows archived threads on Done only when Archived is on, newest archive first after the ones to review", async () => {
    const fetchNextPage = vi.fn(async () => undefined);
    const threads = [
      thread("open"),
      thread("d"),
      thread("old", { isArchived: true, archivedAt: NOW - 3 * DAY }),
      thread("new", { isArchived: true, archivedAt: NOW - DAY }),
      // Archived on its own while its parent stays open: it belongs to the parent's row.
      thread("side", { isArchived: true, archivedAt: NOW - 60_000, parentThreadId: "open" }),
    ];
    const { slot } = render(threads, [record("d", { doneAt: NOW, doneBy: "user", blocked })], {
      experimental_archived: { status: "ready", hasNextPage: true, isFetchingNextPage: false, isFetchNextPageError: false, fetchNextPage },
    });
    await screen.findByText("Thread open");
    const done = () => slot.container.querySelector('[data-shelf="done"]') as HTMLElement;
    expect(within(done()).queryByText("Thread new")).toBeNull();

    fireEvent.click(within(done()).getByRole("button", { name: "Archived", pressed: false }));
    await within(done()).findByText("Thread new");
    const titles = [...done().querySelectorAll("[data-sidebar-thread-id]")].map((node) => node.getAttribute("data-sidebar-thread-id"));
    expect(titles).toEqual(["d", "new", "old"]);
    expect(localStorage.getItem("shelf:showArchived")).toBe("true");
    expect(within(done()).getByText(/^3\+$/)).toBeTruthy();

    fireEvent.click(within(done()).getByRole("button", { name: "Show more archived" }));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    fireEvent.click(within(rowOf("Thread new")).getByRole("button", { name: "Unarchive" }));
    await waitFor(() => expect(slot.inspection.sdkCalls.some((call) => JSON.stringify(call).includes("unarchive"))).toBe(true));
  });

  it("opens bb's thread menu on right click, without Archive", async () => {
    const run = vi.fn(async () => undefined);
    const entry = (key: string, group: string, label: string, extra: Record<string, unknown> = {}) => ({
      key,
      pluginId: key.split("/")[0]!,
      group,
      action: { label, icon: "Circle", run, ...extra },
    });
    const threadActions = () => [
      entry("bb--core/rename", "2_organize", "Rename"),
      entry("shelf/later", "2_organize", "Later", { choices: { items: [{ id: "tomorrow", label: "Tomorrow morning" }] } }),
      entry("shelf/done", "2_organize", "Done"),
      entry("bb--core/archive", "4_lifecycle", "Archive"),
      entry("bb--core/delete", "4_lifecycle", "Delete", { variant: "destructive" }),
    ];
    render([thread("a")], [], { threadActions });
    await screen.findByText("Thread a");
    fireEvent.contextMenu(rowOf("Thread a"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Rename", "Later", "Done", "Delete"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Done" }));
    expect(run).toHaveBeenCalledWith();
  });

  it("keeps a row expanded across renders", async () => {
    localStorage.setItem("shelf:expanded", JSON.stringify(["p"]));
    render([thread("p"), thread("c", { parentThreadId: "p" })]);
    expect(await screen.findByText("Thread c")).toBeTruthy();
  });

  it("marks a row Woke when it came back from Later and was not opened", async () => {
    render([thread("l")], [record("l", { laterUntil: NOW - 60_000, laterAt: NOW - DAY })]);
    expect(await screen.findByText("Woke")).toBeTruthy();
  });

  it("calls Done from the row", async () => {
    const { handlers } = render([thread("a")]);
    await screen.findByText("Thread a");
    fireEvent.click(within(rowOf("Thread a")).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(handlers.done).toHaveBeenCalledWith({ threadId: "a" }));
  });

  it("defers to tomorrow morning or sets aside on Backlog with one click", async () => {
    const { handlers } = render([thread("a"), thread("b")]);
    await screen.findByText("Thread a");
    fireEvent.click(within(rowOf("Thread a")).getByRole("button", { name: "Tomorrow" }));
    const tomorrow = presetTime("tomorrow", NOW, Intl.DateTimeFormat().resolvedOptions().timeZone);
    await waitFor(() => expect(handlers.later).toHaveBeenCalledWith({ threadId: "a", until: tomorrow }));
    fireEvent.click(within(rowOf("Thread b")).getByRole("button", { name: "Backlog" }));
    await waitFor(() => expect(handlers.backlog).toHaveBeenCalledWith({ threadId: "b" }));
  });

  it("files a row by touch swipe and leaves vertical drags to scrolling", async () => {
    const { handlers } = render([thread("a"), thread("b"), thread("c"), thread("w", { status: "active", indicator: "runtime" })]);
    await screen.findByText("Thread a");
    const swipe = (title: string, dx: number, dy = 0) => {
      const row = rowOf(title).parentElement!;
      fireEvent.pointerDown(row, { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 100 });
      fireEvent.pointerMove(row, { pointerId: 1, pointerType: "touch", clientX: 100 + dx / 2, clientY: 100 + dy / 2 });
      fireEvent.pointerMove(row, { pointerId: 1, pointerType: "touch", clientX: 100 + dx, clientY: 100 + dy });
      fireEvent.pointerUp(row, { pointerId: 1, pointerType: "touch", clientX: 100 + dx, clientY: 100 + dy });
    };
    swipe("Thread a", -90);
    await waitFor(() => expect(handlers.done).toHaveBeenCalledWith({ threadId: "a" }));
    swipe("Thread b", 200);
    await waitFor(() => expect(handlers.backlog).toHaveBeenCalledWith({ threadId: "b" }));
    swipe("Thread c", 10, 120);
    swipe("Thread w", -90);
    expect(handlers.done).toHaveBeenCalledTimes(1);
    expect(handlers.later).not.toHaveBeenCalled();
    // The tap that ends a swipe does not open the thread, and the next one does.
    onNavigate.mockClear();
    fireEvent.click(rowOf("Thread a").querySelector("a")!);
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(rowOf("Thread a").querySelector("a")!);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("shows Backlog as its own shelf after Later, with Tomorrow and Back to Working", async () => {
    const { slot } = render(
      [thread("l"), thread("b"), thread("d")],
      [
        record("l", { laterUntil: NOW + DAY, laterAt: NOW }),
        record("b", { backlogAt: NOW - DAY }),
        record("d", { doneAt: NOW, doneBy: "user", blocked }),
      ],
    );
    await waitFor(() => expect(shelves(slot.container)).toEqual(["working", "later", "backlog", "done"]));
    const row = within(rowOf("Thread b"));
    expect(row.getByRole("button", { name: "Tomorrow" })).toBeTruthy();
    expect(row.getByRole("button", { name: "Back to Working" })).toBeTruthy();
    expect(row.queryByRole("button", { name: "Backlog" })).toBeNull();
  });

  it("reviews unsaved files on a Done row and archives anyway", async () => {
    const { handlers } = render([thread("d")], [record("d", { doneAt: NOW, doneBy: "user", blocked })]);
    await screen.findByText("Thread d");
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("dynamo/lib/a.py")).toBeTruthy();
    expect(within(dialog).getByText("dynamo/notes.txt")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Archive (changes go to trash)" }));
    await waitFor(() => expect(handlers.archive).toHaveBeenCalledWith({ threadId: "d" }));
  });

  it("marks a Done thread that could not be archived red on its edge", async () => {
    render([thread("d")], [record("d", { doneAt: NOW, doneBy: "user", blocked })]);
    // The row moves to Done once the stored records load.
    await screen.findByText("2 unsaved files in dynamo");
    const edge = rowOf("Thread d").querySelector("[data-tone]");
    expect(edge?.getAttribute("data-tone")).toBe("blocked");
    expect(edge?.className).toContain("bg-destructive");
  });

  it("opens Review from the Done reason, which phones can tap", async () => {
    render([thread("d")], [record("d", { doneAt: NOW, doneBy: "user", blocked })]);
    fireEvent.click(await screen.findByRole("button", { name: "2 unsaved files in dynamo" }));
    expect(within(await screen.findByRole("dialog")).getByText("dynamo/lib/a.py")).toBeTruthy();
  });

  it("offers no archive when a folder could not be checked", async () => {
    const hard = { summary: "Can't check", archivable: false, environments: [{ environmentId: "e", label: "workspace", status: "blocked" as const, reason: "The machine is offline" }] };
    render([thread("d")], [record("d", { doneAt: NOW, doneBy: "user", blocked: hard })]);
    fireEvent.click(await screen.findByRole("button", { name: "Can't check" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("The machine is offline")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Archive/ })).toBeNull();
  });

  it("lists a personal workspace's files and archives them away only on request", async () => {
    const personal = {
      summary: "Folder has files",
      archivable: true,
      environments: [{ environmentId: "e", label: "personal workspace", status: "delete" as const, files: ["topn.md", "notes/a.md"], truncated: true }],
    };
    const { handlers } = render([thread("d")], [record("d", { doneAt: NOW, doneBy: "user", blocked: personal })]);
    fireEvent.click(await screen.findByRole("button", { name: "Folder has files" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("topn.md")).toBeTruthy();
    expect(within(dialog).getByText("notes/a.md")).toBeTruthy();
    expect(within(dialog).getByText("More files not listed.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Archive and delete files" }));
    await waitFor(() => expect(handlers.archive).toHaveBeenCalledWith({ threadId: "d" }));
  });

  it("collapses a shelf and remembers it", async () => {
    const { slot } = render([thread("l")], [record("l", { laterUntil: NOW + DAY, laterAt: NOW })]);
    await screen.findByText("Thread l");
    fireEvent.click(await screen.findByRole("button", { name: /^Later/, expanded: true }));
    expect(screen.queryByText("Thread l")).toBeNull();
    expect(JSON.parse(localStorage.getItem("shelf:collapsed")!)).toEqual(["later"]);
    expect(shelves(slot.container)).toEqual(["working", "later", "done"]);
  });
});

describe("thread menu actions", () => {
  it("registers Later with presets, Backlog, Back to Working, and Done", () => {
    expect(app.threadActions.map((action) => action.id)).toEqual(["later", "backlog", "restore", "done"]);
  });

  it("hides Later and Done for a running thread", () => {
    for (const id of ["later", "done"]) {
      const action = app.threadActions.find((candidate) => candidate.id === id)!;
      const item = (status: string) =>
        action.item({ thread: { id: "a", archivedAt: null, status } as never, data: { later: vi.fn(), done: vi.fn() } as never } as never);
      expect(item("active")).toBeNull();
      expect(item("idle")).not.toBeNull();
    }
  });

  it("offers Back to Working only for threads on Later or Done", () => {
    const restore = app.threadActions.find((action) => action.id === "restore")!;
    const data = { actions: {} as never, filed: new Set(["l"]) };
    const item = (id: string) => restore.item({ thread: { id, archivedAt: null } as never, data } as never);
    expect(item("l")).toMatchObject({ label: "Back to Working" });
    expect(item("a")).toBeNull();
  });
});
