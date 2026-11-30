import { existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRepoSpec } from "./repo-spec.js";
import { clone, git, multiRepoProject, remote, useTempDir } from "./test-repos.js";
import { listTrash, moveToTrash, pruneTrash, restoreFromTrash, unsavedWork } from "./trash.js";
import { ensureWorkspace, removeWorkspace } from "./workspace.js";

const temp = useTempDir();

/** A workspace of alpha and beta on branch bb/task at `<tmp>/ws/<key>`, and the trash beside it. */
async function setup(key = "thr_1") {
  const { project, alpha } = multiRepoProject(temp());
  const root = await create(project, key);
  return { project, alpha, root, trash: path.join(temp(), "trash") };
}

async function create(project: string, key: string) {
  const root = path.join(temp(), "ws", key);
  await ensureWorkspace({ root, projectPath: project, branch: "bb/task", repos: ["alpha", "beta"].map(parseRepoSpec) });
  return root;
}

/** Archive then unarchive: what the provider's remove and restore do. */
async function removeAndRestore(project: string, root: string, trash: string, key: string, newKey: string) {
  await moveToTrash(root, trash, key);
  await removeWorkspace(root);
  const restored = await create(project, newKey);
  return { restored, result: await restoreFromTrash(trash, key, restored) };
}

describe("unsavedWork", () => {
  it("lists changed, staged, deleted and untracked files, extra files and clones with work, and nothing ignored", async () => {
    const { root } = await setup();
    const alpha = path.join(root, "alpha");
    writeFileSync(path.join(alpha, "README.md"), "edited\n");
    writeFileSync(path.join(alpha, "staged.txt"), "new\n");
    git(alpha, "add", "staged.txt");
    git(path.join(root, "beta"), "rm", "-q", "README.md");
    mkdirSync(path.join(alpha, "notes"));
    writeFileSync(path.join(alpha, "notes", "a.md"), "a\n");
    writeFileSync(path.join(alpha, ".gitignore"), "build/\n");
    mkdirSync(path.join(alpha, "build"));
    writeFileSync(path.join(alpha, "build", "out.bin"), "rebuildable\n");
    writeFileSync(path.join(root, "evidence.log"), "kept\n");
    mkdirSync(path.join(root, ".claude"));
    const pushed = clone(temp(), remote(temp(), "pushed"), path.join(root, "pushed"));
    const unpushed = clone(temp(), remote(temp(), "unpushed"), path.join(root, "unpushed"));
    writeFileSync(path.join(unpushed, "local.txt"), "commit\n");
    git(unpushed, "add", ".");
    git(unpushed, "commit", "-q", "-m", "local only");

    const { entries, truncated } = await unsavedWork(root);

    expect(truncated).toBe(false);
    expect(entries).toEqual([
      { repo: "alpha", path: "README.md", kind: "changed" },
      { repo: "alpha", path: "staged.txt", kind: "changed" },
      { repo: "alpha", path: ".gitignore", kind: "untracked" },
      { repo: "alpha", path: "notes/", kind: "untracked" },
      { repo: "beta", path: "README.md", kind: "changed" },
      { repo: null, path: "evidence.log", kind: "extra" },
      { repo: null, path: "unpushed", kind: "clone" },
    ]);
    expect(entries.map((entry) => entry.path)).not.toContain(path.basename(pushed));
  });

  it("finds nothing in a workspace whose work is committed", async () => {
    const { root } = await setup();
    writeFileSync(path.join(root, "alpha", "done.txt"), "done\n");
    git(path.join(root, "alpha"), "add", ".");
    git(path.join(root, "alpha"), "commit", "-q", "-m", "done");

    expect((await unsavedWork(root)).entries).toEqual([]);
  });
});

describe("moveToTrash and restoreFromTrash", () => {
  it("keeps unsaved work through removal and puts it back in the restored workspace", async () => {
    const { project, root, trash } = await setup();
    const alpha = path.join(root, "alpha");
    writeFileSync(path.join(alpha, "README.md"), "edited\n");
    writeFileSync(path.join(alpha, "staged.txt"), "new\n");
    git(alpha, "add", "staged.txt");
    git(path.join(root, "beta"), "rm", "-q", "README.md");
    mkdirSync(path.join(alpha, "notes"));
    writeFileSync(path.join(alpha, "notes", "a.md"), "a\n");
    writeFileSync(path.join(root, "evidence.log"), "kept\n");

    expect(await moveToTrash(root, trash, "thr_1", 1000)).toBe(5);
    await removeWorkspace(root);
    expect(existsSync(root)).toBe(false);
    expect(await listTrash(trash)).toEqual([{ pathKey: "thr_1", path: path.join(trash, "thr_1"), trashedAt: 1000, files: 4 }]);

    const restored = await create(project, "thr_1-2");
    expect(await restoreFromTrash(trash, "thr_1", restored)).toEqual({ found: true, problems: [] });

    expect(readFileSync(path.join(restored, "alpha", "README.md"), "utf8")).toBe("edited\n");
    expect(readFileSync(path.join(restored, "alpha", "staged.txt"), "utf8")).toBe("new\n");
    expect(existsSync(path.join(restored, "beta", "README.md"))).toBe(false);
    expect(readFileSync(path.join(restored, "alpha", "notes", "a.md"), "utf8")).toBe("a\n");
    expect(readFileSync(path.join(restored, "evidence.log"), "utf8")).toBe("kept\n");
    expect(existsSync(path.join(trash, "thr_1"))).toBe(false);
  });

  it("moves a clone with unpushed commits whole and brings it back", async () => {
    const { project, root, trash } = await setup();
    const local = clone(temp(), remote(temp(), "tool"), path.join(root, "tool"));
    writeFileSync(path.join(local, "fix.txt"), "fix\n");
    git(local, "add", ".");
    git(local, "commit", "-q", "-m", "local fix");

    const { restored, result } = await removeAndRestore(project, root, trash, "thr_1", "thr_1-2");

    expect(result).toEqual({ found: true, problems: [] });
    expect(git(path.join(restored, "tool"), "log", "-1", "--format=%s")).toBe("local fix");
  });

  it("creates nothing for a clean workspace", async () => {
    const { root, trash } = await setup();

    expect(await moveToTrash(root, trash, "thr_1")).toBe(0);
    expect(existsSync(trash)).toBe(false);
    expect(await restoreFromTrash(trash, "thr_1", root)).toEqual({ found: false, problems: [] });
  });

  it("applies the changes with a three-way merge when the branch moved on since", async () => {
    const { project, alpha, root, trash } = await setup();
    writeFileSync(path.join(root, "alpha", "README.md"), "alpha\nedited\n");
    await moveToTrash(root, trash, "thr_1");
    await removeWorkspace(root);
    // Someone else committed an unrelated file to the branch meanwhile.
    const other = path.join(temp(), "other");
    git(alpha, "worktree", "add", "-q", other, "bb/task");
    writeFileSync(path.join(other, "other.txt"), "other\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "other");
    git(alpha, "worktree", "remove", other);

    const restored = await create(project, "thr_1-2");

    expect(await restoreFromTrash(trash, "thr_1", restored)).toEqual({ found: true, problems: [] });
    expect(readFileSync(path.join(restored, "alpha", "README.md"), "utf8")).toBe("alpha\nedited\n");
    expect(existsSync(path.join(restored, "alpha", "other.txt"))).toBe(true);
  });

  it("leaves what does not fit in the trash and reports it", async () => {
    const { project, root, trash } = await setup();
    writeFileSync(path.join(root, "alpha", "draft.txt"), "trashed\n");
    writeFileSync(path.join(root, "notes.md"), "trashed\n");
    await moveToTrash(root, trash, "thr_1");
    await removeWorkspace(root);
    const restored = await create(project, "thr_1-2");
    writeFileSync(path.join(restored, "alpha", "draft.txt"), "newer\n");

    const result = await restoreFromTrash(trash, "thr_1", restored);

    expect(result.found).toBe(true);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("alpha/draft.txt exists again");
    expect(readFileSync(path.join(restored, "alpha", "draft.txt"), "utf8")).toBe("newer\n");
    expect(readFileSync(path.join(restored, "notes.md"), "utf8")).toBe("trashed\n");
    expect(readFileSync(path.join(trash, "thr_1", "repos", "alpha", "untracked", "draft.txt"), "utf8")).toBe("trashed\n");
  });

  it("moves the rest into the same entry when a removal is retried", async () => {
    const { project, root, trash } = await setup();
    writeFileSync(path.join(root, "alpha", "first.txt"), "1\n");
    await moveToTrash(root, trash, "thr_1");
    // The removal failed after trashing, and the agent wrote more before the retry.
    writeFileSync(path.join(root, "alpha", "second.txt"), "2\n");

    const { restored, result } = await removeAndRestore(project, root, trash, "thr_1", "thr_1-2");

    expect(result).toEqual({ found: true, problems: [] });
    expect(readFileSync(path.join(restored, "alpha", "first.txt"), "utf8")).toBe("1\n");
    expect(readFileSync(path.join(restored, "alpha", "second.txt"), "utf8")).toBe("2\n");
  });
});

describe("pruneTrash", () => {
  it("deletes entries older than the given days, by manifest time or folder time", async () => {
    const { root, trash } = await setup();
    const day = 24 * 60 * 60 * 1000;
    const now = 100 * day;
    writeFileSync(path.join(root, "old.txt"), "old\n");
    await moveToTrash(root, trash, "thr_1", now - 91 * day);
    writeFileSync(path.join(root, "new.txt"), "new\n");
    await moveToTrash(root, trash, "thr_2", now - 10 * day);
    // An entry interrupted before its manifest falls back to the folder's time.
    renameSync(path.join(trash, "thr_2"), path.join(trash, "thr_3"));
    mkdirSync(path.join(trash, "thr_2"));
    utimesSync(path.join(trash, "thr_2"), (now - 95 * day) / 1000, (now - 95 * day) / 1000);

    expect(await pruneTrash(trash, 90, now)).toEqual(["thr_1", "thr_2"]);
    expect((await listTrash(trash)).map((entry) => entry.pathKey)).toEqual(["thr_3"]);
    expect(await pruneTrash(trash, 0, now)).toEqual(["thr_3"]);
  });
});
