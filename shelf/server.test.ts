import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 30, 20, 0);

interface Row {
  id: string;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  visibility: "visible" | "hidden";
  environmentId: string | null;
  createdAt: number;
  lastReadAt: number | null;
  latestAttentionAt: number;
  status: string;
  queuedWork: string;
  hasPendingInteraction: boolean;
  activity: Record<string, number>;
  archivedAt: number | null;
  deletedAt: number | null;
  title: string | null;
  titleFallback: string | null;
  originPluginId: string | null;
}

interface Env {
  id: string;
  environmentProviderId: string;
  managed: boolean;
  path: string | null;
  hostId: string;
  name: string | null;
  status: string;
  lifecycle: { phase: string };
}

type Unsaved =
  | { status: "clean" }
  | { status: "unsaved"; entries: { repo: string | null; path: string; kind: string }[]; truncated: boolean }
  | { status: "unavailable"; reason: string };

/** A small bb: threads, environments, Workspaces answers, and personal folder contents. */
function world() {
  const threads = new Map<string, Row>();
  const environments = new Map<string, Env>();
  const unsaved = new Map<string, Unsaved>();
  const folders = new Map<string, string[]>();

  const thread = (id: string, overrides: Partial<Row> = {}) => {
    const row: Row = {
      id,
      parentThreadId: null,
      lifecycleOwnerThreadId: null,
      visibility: "visible",
      environmentId: `env-${id}`,
      createdAt: NOW - 30 * DAY,
      lastReadAt: NOW - 2 * DAY,
      latestAttentionAt: NOW - 2 * DAY,
      status: "idle",
      queuedWork: "none",
      hasPendingInteraction: false,
      activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
      archivedAt: null,
      deletedAt: null,
      title: `Thread ${id}`,
      titleFallback: null,
      originPluginId: null,
      ...overrides,
    };
    threads.set(id, row);
    const environmentId = row.environmentId;
    if (environmentId !== null && !environments.has(environmentId)) workspace(environmentId);
    return row;
  };
  const workspace = (id: string, overrides: Partial<Env> = {}) =>
    environments.set(id, {
      id,
      environmentProviderId: "workspaces",
      managed: true,
      path: `/workspaces/${id}`,
      hostId: "host-1",
      name: null,
      status: "ready",
      lifecycle: { phase: "active" },
      ...overrides,
    });

  const descendants = (rootId: string, includeHidden: boolean) => {
    const result = [rootId];
    for (let index = 0; index < result.length; index += 1) {
      for (const row of threads.values()) {
        const owned = row.parentThreadId === result[index] || row.lifecycleOwnerThreadId === result[index];
        if (owned && row.archivedAt === null && !result.includes(row.id) && (includeHidden || row.visibility === "visible")) {
          result.push(row.id);
        }
      }
    }
    return result;
  };

  const sdk = {
    threads: {
      list: async ({ archived, offset = 0, limit = 50 }: { archived?: boolean; offset?: number; limit?: number }) =>
        [...threads.values()].filter((row) => (archived === true) === (row.archivedAt !== null)).slice(offset, offset + limit),
      archive: async ({ threadId }: { threadId: string }) => {
        const archivedThreadIds = descendants(threadId, true);
        for (const id of archivedThreadIds) threads.get(id)!.archivedAt = Date.now();
        return { ok: true, archivedThreadIds };
      },
      experimental_listCascade: async ({ threadIds }: { threadIds: readonly string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: descendants(threadId, false).slice(1) })),
      }),
    },
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        const environment = environments.get(environmentId);
        if (environment === undefined) throw new Error(`No environment ${environmentId}`);
        return environment;
      },
    },
    plugins: {
      callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input?: unknown }) => {
        if (pluginId !== "workspaces" || method !== "unsavedWork") throw new Error("unexpected RPC");
        return unsaved.get((input as { environmentId: string }).environmentId) ?? { status: "clean" };
      },
    },
    files: {
      list: async ({ path }: { path: string }) => ({
        files: (folders.get(path) ?? []).map((name) => ({ name, path: `${path}/${name}` })),
        truncated: false,
      }),
    },
  };
  return { threads, environments, unsaved, folders, thread, workspace, sdk };
}

async function load(w: ReturnType<typeof world>, settings: Record<string, number> = {}) {
  const host = createFakePluginHost({ pluginId: "shelf", settings, sdk: w.sdk as never });
  await plugin(host.bb);
  await host.harness.behavior.runSchedule("pass");
  return host;
}

type Harness = Awaited<ReturnType<typeof load>>["harness"];
const call = (harness: Harness, method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<any>;
const records = async (harness: Harness) => ((await call(harness, "state", {})) as { records: { threadId: string }[] }).records;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Done", () => {
  it("archives a tree at once when its folder holds no unsaved work", async () => {
    const w = world();
    w.thread("a");
    const { harness } = await load(w);
    expect(await call(harness, "done", { threadId: "a" })).toEqual({ status: "archived", archivedThreadIds: ["a"] });
    expect(w.threads.get("a")!.archivedAt).not.toBeNull();
    expect(await records(harness)).toEqual([]);
  });

  it("keeps a workspace with unsaved work on Done until the user archives anyway", async () => {
    const w = world();
    w.thread("a");
    w.unsaved.set("env-a", {
      status: "unsaved",
      truncated: false,
      entries: [
        { repo: "dynamo", path: "a.py", kind: "changed" },
        { repo: "dynamo", path: "notes.txt", kind: "untracked" },
      ],
    });
    const { harness } = await load(w);
    const result = await call(harness, "done", { threadId: "a" });
    expect(result).toMatchObject({ status: "blocked", blocked: { summary: "2 unsaved files", archivable: true } });
    expect(w.threads.get("a")!.archivedAt).toBeNull();
    expect(await records(harness)).toMatchObject([{ threadId: "a", doneBy: "user", blocked: { archivable: true } }]);

    expect(await call(harness, "archive", { threadId: "a" })).toEqual({ status: "archived", archivedThreadIds: ["a"] });
    expect(await records(harness)).toEqual([]);
  });

  it("keeps a personal workspace with files on Done, and archives it only when asked", async () => {
    const w = world();
    w.thread("a", { environmentId: "personal" });
    w.workspace("personal", { environmentProviderId: "personal-workspace", path: "/personal/a" });
    w.folders.set("/personal/a", ["draft.md"]);
    const { harness } = await load(w);
    const result = await call(harness, "done", { threadId: "a" });
    expect(result).toMatchObject({ status: "blocked", blocked: { summary: "Folder has files", archivable: true } });
    // Review lists what would be deleted.
    expect(result.blocked.environments).toMatchObject([{ status: "delete", files: ["draft.md"], truncated: false }]);
    expect(w.threads.get("a")!.archivedAt).toBeNull();
    expect(await call(harness, "archive", { threadId: "a" })).toMatchObject({ status: "archived" });
    expect(w.threads.get("a")!.archivedAt).not.toBeNull();
  });

  it("archives with an empty personal workspace or an unmanaged project checkout", async () => {
    const w = world();
    w.thread("a", { environmentId: "personal" });
    w.workspace("personal", { environmentProviderId: "personal-workspace", path: "/personal/a" });
    w.thread("b", { environmentId: "checkout" });
    w.workspace("checkout", { environmentProviderId: "project-checkout", managed: false });
    const { harness } = await load(w);
    expect((await call(harness, "done", { threadId: "a" })).status).toBe("archived");
    expect((await call(harness, "done", { threadId: "b" })).status).toBe("archived");
  });

  it("does not check an environment another open thread still uses", async () => {
    const w = world();
    w.thread("a", { environmentId: "shared" });
    w.thread("b", { environmentId: "shared" });
    w.unsaved.set("shared", { status: "unsaved", truncated: false, entries: [{ repo: "dynamo", path: "a.py", kind: "changed" }] });
    const { harness } = await load(w);
    expect((await call(harness, "done", { threadId: "a" })).status).toBe("archived");
    expect(harness.inspection.sdk.callsTo("plugins.callRpc")).toEqual([]);
  });

  it("checks the folders of child threads the archive takes along", async () => {
    const w = world();
    w.thread("a");
    w.thread("child", { parentThreadId: "a" });
    w.thread("side", { lifecycleOwnerThreadId: "a", visibility: "hidden" });
    w.unsaved.set("env-side", { status: "unsaved", truncated: true, entries: [{ repo: "arx", path: "x.rs", kind: "changed" }] });
    const { harness } = await load(w);
    const result = await call(harness, "done", { threadId: "child" });
    expect(result).toMatchObject({ status: "blocked", blocked: { summary: "1+ unsaved files" } });
    expect(await records(harness)).toMatchObject([{ threadId: "a" }]);
  });

  it("blocks when Workspaces cannot answer", async () => {
    const w = world();
    w.thread("a");
    w.unsaved.set("env-a", { status: "unavailable", reason: "The machine is offline" });
    const { harness } = await load(w);
    expect(await call(harness, "archive", { threadId: "a" })).toMatchObject({
      status: "blocked",
      blocked: { summary: "Can't check", archivable: false, environments: [{ reason: "The machine is offline" }] },
    });
  });
});

describe("Later and restore", () => {
  it("defers the root of a child's tree and keeps it open on unarchive", async () => {
    const w = world();
    w.thread("a");
    w.thread("child", { parentThreadId: "a" });
    const { harness } = await load(w);
    expect(await call(harness, "later", { threadId: "child", until: NOW + DAY })).toEqual({ threadId: "a", laterUntil: NOW + DAY, held: false });
    expect(await records(harness)).toMatchObject([{ threadId: "a", laterUntil: NOW + DAY, laterAt: NOW }]);
    await harness.behavior.emitThreadEvent("thread.unarchived", { thread: makeThreadResponse({ id: "a" }) });
    expect(await records(harness)).toMatchObject([{ threadId: "a", laterUntil: null, keptAt: NOW }]);
  });

  it("rejects a time in the past", async () => {
    const w = world();
    w.thread("a");
    const { harness } = await load(w);
    await expect(call(harness, "later", { threadId: "a", until: NOW - 1 })).rejects.toThrow(/future/);
  });

  it("keeps a Backlog thread off auto-done and lists it on Backlog", async () => {
    const w = world();
    activeDays(w, 5);
    w.thread("old", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    const { harness } = await load(w);
    expect((await harness.behavior.runCli(["backlog", "--thread", "old"])).stdout).toContain("old is on Backlog.");
    await harness.behavior.setSettings({ autoDoneActiveDays: 3 });
    await harness.behavior.runSchedule("pass");
    expect(w.threads.get("old")!.archivedAt).toBeNull();
    expect((await harness.behavior.runCli(["list", "--shelf", "backlog"])).stdout).toMatch(/^old\tbacklog\t/m);
  });

  it("refuses to archive anyway while the thread or a sub-thread is working", async () => {
    const w = world();
    w.thread("a");
    w.thread("c", { parentThreadId: "a", status: "active" });
    const { harness } = await load(w);
    await expect(call(harness, "archive", { threadId: "a" })).rejects.toThrow(/still working/);
    expect((await harness.behavior.runCli(["done", "--thread", "a", "--anyway"])).exitCode).not.toBe(0);
    expect(w.threads.get("a")!.archivedAt).toBeNull();
    expect(await records(harness)).toEqual([]);
  });

  it("restore puts a Done tree back on Active", async () => {
    const w = world();
    w.thread("a");
    w.unsaved.set("env-a", { status: "unsaved", truncated: false, entries: [{ repo: "x", path: "y", kind: "changed" }] });
    const { harness } = await load(w);
    await call(harness, "done", { threadId: "a" });
    await call(harness, "restore", { threadId: "a" });
    expect(await records(harness)).toMatchObject([{ threadId: "a", doneAt: null, keptAt: NOW }]);
  });
});

describe("filing a running thread", () => {
  /** The thread's turn ends: its last output lands, it goes idle, and Shelf's pass runs. */
  async function stop(w: ReturnType<typeof world>, harness: Harness, id: string, overrides: Partial<Row> = {}) {
    Object.assign(w.threads.get(id)!, { status: "idle", latestAttentionAt: Date.now(), ...overrides });
    vi.setSystemTime(Date.now() + 2_000);
    await harness.behavior.runSchedule("pass");
  }

  it("holds Done until the thread stops, then archives it", async () => {
    const w = world();
    w.thread("a", { status: "active" });
    const { harness } = await load(w);
    expect(await call(harness, "done", { threadId: "a" })).toEqual({ status: "held" });
    expect(await records(harness)).toMatchObject([{ threadId: "a", doneAt: null, whenIdle: { shelf: "done", by: null } }]);
    expect((await harness.behavior.runCli(["list"])).stdout).toMatch(/^a\tactive\tdone once it stops\t/m);
    await harness.behavior.runSchedule("pass");
    expect(w.threads.get("a")!.archivedAt).toBeNull();

    await stop(w, harness, "a");
    expect(w.threads.get("a")!.archivedAt).not.toBeNull();
    expect(await records(harness)).toEqual([]);
  });

  it("lets an agent file its own thread from the CLI, with what it writes afterwards", async () => {
    const w = world();
    w.thread("a", { status: "active" });
    const { harness } = await load(w);
    const result = await harness.behavior.runCli(["later", "3d"], { threadId: "a" });
    expect(result.stdout).toMatch(/^a goes on Later until .* once it stops\.$/m);
    expect(await records(harness)).toMatchObject([{ threadId: "a", laterUntil: null, whenIdle: { shelf: "later", until: NOW + 3 * DAY, by: "a" } }]);

    // The user reads along, so the final message is read at once. The thread still goes on Later.
    await stop(w, harness, "a", { latestAttentionAt: NOW + 1_000, lastReadAt: NOW + 1_000 });
    expect(await records(harness)).toMatchObject([{ threadId: "a", laterUntil: NOW + 3 * DAY, laterAt: NOW + 2_000, whenIdle: null }]);
    expect((await harness.behavior.runCli(["list"])).stdout).toMatch(/^a\tlater\tuntil /m);
  });

  it("keeps a held filing through a sub-thread's work and queued messages", async () => {
    const w = world();
    w.thread("a", { status: "active" });
    w.thread("c", { parentThreadId: "a", status: "active" });
    const { harness } = await load(w);
    expect(await call(harness, "backlog", { threadId: "a" })).toEqual({ threadId: "a", held: true });
    await stop(w, harness, "a");
    expect(await records(harness)).toMatchObject([{ backlogAt: null, whenIdle: { shelf: "backlog" } }]);
    await stop(w, harness, "c", { queuedWork: "waiting" });
    expect(await records(harness)).toMatchObject([{ backlogAt: null, whenIdle: { shelf: "backlog" } }]);
    await stop(w, harness, "c", { queuedWork: "none" });
    expect(await records(harness)).toMatchObject([{ threadId: "a", backlogAt: NOW + 6_000, whenIdle: null }]);
  });

  it("drops a held filing when the thread stops with a question", async () => {
    const w = world();
    w.thread("a", { status: "active" });
    const { harness } = await load(w);
    await harness.behavior.runCli(["done"], { threadId: "a" });
    await stop(w, harness, "a", { hasPendingInteraction: true });
    expect(w.threads.get("a")!.archivedAt).toBeNull();
    expect(await records(harness)).toEqual([]);
    expect((await harness.behavior.runCli(["list"])).stdout).toMatch(/^a\tneeds\t/m);
  });

  it("drops a held filing when the thread that asked starts a new turn", async () => {
    const w = world();
    w.thread("a", { status: "active" });
    w.thread("b", { status: "active" });
    w.thread("c", { parentThreadId: "b", status: "active" });
    const { harness } = await load(w);
    await harness.behavior.runCli(["done"], { threadId: "a" });
    await harness.behavior.runCli(["done"], { threadId: "c" });
    expect(await records(harness)).toMatchObject([{ threadId: "a", whenIdle: { by: "a" } }, { threadId: "b", whenIdle: { by: "c" } }]);

    // Another thread's turn changes nothing. A queued message that reaches the asking thread does.
    await harness.behavior.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "b" }) });
    expect(await records(harness)).toHaveLength(2);
    await harness.behavior.emitThreadEvent("message.dispatched", { entry: makeQueueEntry({ threadId: "c" }) });
    await harness.behavior.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "a" }) });
    expect((await records(harness)).map((record) => (record as { whenIdle?: unknown }).whenIdle)).toEqual([null, null]);

    await stop(w, harness, "a");
    await stop(w, harness, "c");
    await stop(w, harness, "b");
    expect(w.threads.get("a")!.archivedAt).toBeNull();
    expect(w.threads.get("b")!.archivedAt).toBeNull();
  });

  it("forgets a held filing when the user puts the thread back on Working", async () => {
    const w = world();
    w.thread("a", { status: "active" });
    const { harness } = await load(w);
    await call(harness, "done", { threadId: "a" });
    await call(harness, "restore", { threadId: "a" });
    await stop(w, harness, "a");
    expect(w.threads.get("a")!.archivedAt).toBeNull();
  });
});

describe("pass", () => {
  it("auto-dones read, quiet trees after enough active days, and leaves unread or waiting ones", async () => {
    const w = world();
    activeDays(w, 5);
    w.thread("quiet", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.thread("unread", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 21 * DAY });
    w.thread("asking", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY, hasPendingInteraction: true });
    w.thread("dirty", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.unsaved.set("env-dirty", { status: "unsaved", truncated: false, entries: [{ repo: "d", path: "f", kind: "changed" }] });
    const { harness } = await load(w, { autoDoneActiveDays: 3 });
    expect(w.threads.get("quiet")!.archivedAt).not.toBeNull();
    expect(w.threads.get("unread")!.archivedAt).toBeNull();
    expect(w.threads.get("asking")!.archivedAt).toBeNull();
    expect(w.threads.get("dirty")!.archivedAt).toBeNull();
    expect(await records(harness)).toMatchObject([{ threadId: "dirty", doneBy: "auto", blocked: { archivable: true } }]);
  });

  it("does not take back a thread the user unarchived or brought back from Later", async () => {
    const w = world();
    activeDays(w, 5);
    w.thread("quiet", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.thread("deferred", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    const { harness } = await load(w);
    await call(harness, "later", { threadId: "deferred", until: NOW + HOUR });
    await harness.behavior.emitThreadEvent("thread.unarchived", { thread: makeThreadResponse({ id: "quiet" }) });
    vi.setSystemTime(NOW + 2 * HOUR);
    w.threads.get("deferred")!.lastReadAt = NOW + 2 * HOUR;
    await harness.behavior.setSettings({ autoDoneActiveDays: 3 });
    await harness.behavior.runSchedule("pass");
    expect(w.threads.get("quiet")!.archivedAt).toBeNull();
    expect(w.threads.get("deferred")!.archivedAt).toBeNull();
    expect(await records(harness)).toMatchObject([
      { threadId: "deferred", laterUntil: null, keptAt: NOW + 2 * HOUR },
      { threadId: "quiet", keptAt: NOW },
    ]);
  });

  it("does nothing on its own while the setting is 0", async () => {
    const w = world();
    activeDays(w, 5);
    w.thread("quiet", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    await load(w);
    expect(w.threads.get("quiet")!.archivedAt).toBeNull();
  });

  it("returns a Done tree to Active when it gets something new", async () => {
    const w = world();
    w.thread("a");
    w.unsaved.set("env-a", { status: "unsaved", truncated: false, entries: [{ repo: "x", path: "y", kind: "changed" }] });
    const { harness } = await load(w);
    await call(harness, "done", { threadId: "a" });
    vi.setSystemTime(NOW + HOUR);
    w.threads.get("a")!.latestAttentionAt = NOW + HOUR;
    await harness.behavior.runSchedule("pass");
    expect(await records(harness)).toEqual([]);
  });

  it("re-checks a blocked tree after ten minutes and archives it once it is clean", async () => {
    const w = world();
    w.thread("a");
    w.unsaved.set("env-a", { status: "unsaved", truncated: false, entries: [{ repo: "x", path: "y", kind: "changed" }] });
    const { harness } = await load(w);
    await call(harness, "done", { threadId: "a" });
    w.unsaved.delete("env-a");
    await harness.behavior.runSchedule("pass");
    expect(w.threads.get("a")!.archivedAt).toBeNull();
    vi.setSystemTime(NOW + 11 * 60_000);
    await harness.behavior.runSchedule("pass");
    expect(w.threads.get("a")!.archivedAt).not.toBeNull();
  });

  it("checks a shared environment once the other thread using it is archived in the same pass", async () => {
    const w = world();
    activeDays(w, 5);
    w.thread("first", { environmentId: "shared", latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.thread("second", { environmentId: "shared", latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.unsaved.set("shared", { status: "unsaved", truncated: false, entries: [{ repo: "d", path: "f", kind: "changed" }] });
    await load(w, { autoDoneActiveDays: 3 });
    const archived = ["first", "second"].filter((id) => w.threads.get(id)!.archivedAt !== null);
    expect(archived).toHaveLength(1);
  });
});

describe("CLI", () => {
  it("previews auto-done without changing anything", async () => {
    const w = world();
    activeDays(w, 5);
    w.thread("quiet", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.thread("dirty", { latestAttentionAt: NOW - 20 * DAY, lastReadAt: NOW - 20 * DAY });
    w.unsaved.set("env-dirty", { status: "unsaved", truncated: false, entries: [{ repo: "d", path: "f", kind: "changed" }] });
    const { harness } = await load(w);
    const result = await harness.behavior.runCli(["preview", "--days", "3"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("2 thread(s) are due at 3 active days. Checked 2: 1 would archive, 1 would stay on Done.");
    expect(result.stdout).toMatch(/quiet\tarchive/);
    expect(result.stdout).toMatch(/dirty\tkeep\t\d+d\t1 unsaved file\t/);
    expect(harness.inspection.sdk.callsTo("threads.archive")).toEqual([]);
  });

  it("lists shelves, defers with a duration, and reports the clock", async () => {
    const w = world();
    w.thread("a");
    w.thread("b", { status: "active" });
    const { harness } = await load(w);
    expect((await harness.behavior.runCli(["later", "3d", "--thread", "a"])).stdout).toContain("a is on Later until");
    const list = (await harness.behavior.runCli(["list"])).stdout!;
    expect(list.split("\n")[0]).toMatch(/^b\tactive\t/);
    expect(list).toMatch(/a\tlater\tuntil /);
    expect((await harness.behavior.runCli(["days"])).stdout).toMatch(/active days in /);
  });

  it("keys active days in the user's time zone once the app reports it", async () => {
    const w = world();
    // 07:00 UTC is still the previous day in Los Angeles.
    const read = Date.parse("2026-11-20T07:00:00Z");
    w.thread("a", { latestAttentionAt: read, lastReadAt: read });
    const { harness } = await load(w);
    expect((await harness.behavior.runCli(["days"])).stdout).toContain("2026-11-20");

    await call(harness, "setTimeZone", { timeZone: "America/Los_Angeles" });
    await harness.behavior.runSchedule("pass");

    const days = (await harness.behavior.runCli(["days"])).stdout!;
    expect(days).toContain("in America/Los_Angeles");
    expect(days).toContain("2026-11-19");
    expect(days).not.toContain("2026-11-20");
  });

  it("explains how to archive anyway when Done is blocked by unsaved work", async () => {
    const w = world();
    w.thread("a");
    w.unsaved.set("env-a", { status: "unsaved", truncated: false, entries: [{ repo: "x", path: "y", kind: "changed" }] });
    const { harness } = await load(w);
    expect((await harness.behavior.runCli(["done", "--thread", "a"])).stdout).toContain("Pass --anyway");
    expect((await harness.behavior.runCli(["done", "--thread", "a", "--anyway"])).stdout).toContain("Archived 1 thread(s).");
  });
});

/** Threads read on each of the last `count` days, each with newer unread output so none is due itself. */
function activeDays(w: ReturnType<typeof world>, count: number) {
  for (let index = 0; index < count; index += 1) {
    w.thread(`reader-${index}`, { lastReadAt: NOW - index * DAY, latestAttentionAt: NOW, environmentId: null });
  }
}
