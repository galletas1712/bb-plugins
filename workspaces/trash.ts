import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { SAFE_NAME, type UnsavedItem } from "./contract.js";
import { git, tryGit } from "./git.js";

/**
 * The trash keeps the unsaved work of removed workspaces, so archiving a
 * thread never loses it. Removal moves the work here and deletes the rest of
 * the folder. Restoring the workspace moves it back. Old entries are pruned.
 *
 *   <dataDir>/trash/<pathKey>/
 *     manifest.json                   when it was trashed and each repo's HEAD
 *     repos/<repo>/changes.patch      tracked changes against HEAD
 *     repos/<repo>/untracked/...      files git does not track or ignore
 *     root/...                        other files in the folder, and clones
 *                                     with unpushed or uncommitted work
 *
 * Files move by rename, so even large ones cost no copy. The folders are the
 * record: restore moves back whatever is still there, which keeps a retry
 * after an interrupted removal or restore correct.
 */

/** Written into every workspace by the plugin, or by tools, and never anyone's work. */
const GENERATED = new Set(["AGENTS.md", "CLAUDE.md", ".claude"]);
// What HEAD would be in a repo with no commits yet.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_TIMEOUT_MS = 60_000;
/** Enough to show what a workspace holds without a huge reply. */
const MAX_ITEMS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Manifest {
  pathKey: string;
  trashedAt: number;
  /** Each worktree's HEAD when it was trashed, null before its first commit. */
  heads: Record<string, string | null>;
}

export interface TrashEntry {
  pathKey: string;
  path: string;
  trashedAt: number;
  files: number;
}

/** `<dataDir>/trash`. */
export function trashRoot(dataDir: string): string {
  return path.join(dataDir, "trash");
}

/** The unsaved work in a workspace folder, at most 200 entries. */
export async function unsavedWork(root: string): Promise<{ entries: UnsavedItem[]; truncated: boolean }> {
  const items: UnsavedItem[] = [];
  const { worktrees, others } = await scan(root);
  for (const tree of worktrees) {
    const status = await worktreeStatus(tree.dir);
    items.push(...status.changed.map((file) => ({ repo: tree.name, path: file, kind: "changed" as const })));
    items.push(...status.untracked.map((file) => ({ repo: tree.name, path: file, kind: "untracked" as const })));
  }
  for (const other of others) items.push({ repo: null, path: other.name, kind: other.kind });
  return { entries: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS };
}

/**
 * Moves the unsaved work of the workspace at `root` into its trash entry and
 * returns how many items moved. Worktrees keep their tracked changes, as a
 * patch was written for them, so the caller still deletes them. Running it
 * again after an interruption moves what is left into the same entry.
 */
export async function moveToTrash(root: string, trash: string, pathKey: string, now = Date.now()): Promise<number> {
  const entry = entryDir(trash, pathKey);
  const { worktrees, others } = await scan(root);
  const statuses = await Promise.all(worktrees.map(async (tree) => ({ tree, ...(await worktreeStatus(tree.dir)) })));
  const dirty = statuses.filter(({ changed, untracked }) => changed.length > 0 || untracked.length > 0);
  if (dirty.length === 0 && others.length === 0) return 0;

  const heads: Manifest["heads"] = {};
  for (const { tree } of dirty) heads[tree.name] = await head(tree.dir);
  // The manifest goes first, so an entry with files in it always has one.
  await mkdir(entry, { recursive: true });
  const manifest: Manifest = { pathKey, trashedAt: now, heads };
  await writeFile(path.join(entry, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  let moved = 0;
  for (const { tree, changed, untracked } of dirty) {
    const repo = path.join(entry, "repos", tree.name);
    await mkdir(repo, { recursive: true });
    if (changed.length > 0) {
      await git(tree.dir, ["diff", "--binary", "--no-color", "--no-ext-diff", `--output=${path.join(repo, "changes.patch")}`, heads[tree.name] ?? EMPTY_TREE], {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      moved += changed.length;
    }
    for (const file of untracked) {
      await moveInto(path.join(tree.dir, file), path.join(repo, "untracked", file));
      moved += 1;
    }
  }
  for (const other of others) {
    await moveInto(path.join(root, other.name), path.join(entry, "root", other.name));
    moved += 1;
  }
  return moved;
}

/**
 * Moves the trashed work of `pathKey` back into the workspace at `root`,
 * whose worktrees were recreated on their branches. A repo whose HEAD moved
 * since gets a three-way apply. Anything that does not fit, such as a
 * conflicting patch or a file that exists again, stays in the trash and is
 * listed in `problems`. The entry is deleted once it is empty.
 */
export async function restoreFromTrash(
  trash: string,
  pathKey: string,
  root: string,
): Promise<{ found: boolean; problems: string[] }> {
  const entry = entryDir(trash, pathKey);
  const manifest = await readManifest(entry);
  if (manifest === null) return { found: false, problems: [] };
  const problems: string[] = [];
  for (const name of await children(path.join(entry, "repos"))) {
    const repo = path.join(entry, "repos", name);
    const dir = path.join(root, name);
    if ((await lstat(path.join(dir, ".git")).catch(() => null)) === null) {
      problems.push(`${name} is not in the workspace, so its work stays in ${repo}`);
      continue;
    }
    const patch = path.join(repo, "changes.patch");
    if ((await lstat(patch).catch(() => null)) !== null) {
      const moved = (await head(dir)) !== (manifest.heads[name] ?? null);
      const applied = await tryGit(dir, ["apply", "--binary", "--whitespace=nowarn", ...(moved ? ["--3way"] : []), patch], {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      if (applied === null) problems.push(`${name}: the changes did not apply, so ${patch} stays`);
      else await rm(patch);
    }
    for (const conflict of await mergeMove(path.join(repo, "untracked"), dir)) {
      problems.push(`${name}/${conflict} exists again, so the trashed copy stays in ${path.join(repo, "untracked")}`);
    }
  }
  for (const conflict of await mergeMove(path.join(entry, "root"), root)) {
    problems.push(`${conflict} exists again, so the trashed copy stays in ${path.join(entry, "root")}`);
  }
  if (problems.length === 0) await rm(entry, { recursive: true, force: true });
  return { found: true, problems };
}

/** Every entry in the trash, newest first. */
export async function listTrash(trash: string): Promise<TrashEntry[]> {
  const entries: TrashEntry[] = [];
  for (const pathKey of await children(trash)) {
    if (!SAFE_NAME.test(pathKey)) continue;
    const entry = path.join(trash, pathKey);
    const files = (await countFiles(path.join(entry, "repos"))) + (await countFiles(path.join(entry, "root")));
    entries.push({ pathKey, path: entry, trashedAt: await trashedAt(entry), files });
  }
  return entries.sort((a, b) => b.trashedAt - a.trashedAt);
}

/** Deletes the entries trashed at least `days` ago and returns their keys. */
export async function pruneTrash(trash: string, days: number, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  for (const entry of await listTrash(trash)) {
    if (now - entry.trashedAt < days * DAY_MS) continue;
    await rm(entry.path, { recursive: true, force: true });
    removed.push(entry.pathKey);
  }
  return removed;
}

interface Scan {
  worktrees: { name: string; dir: string }[];
  others: { name: string; kind: "extra" | "clone" }[];
}

/**
 * Sorts the folder's entries: worktrees, which lose only their unsaved
 * files, and everything else worth keeping, which moves whole. A clone
 * the agent made is kept only when it holds uncommitted or unpushed work,
 * since anything else can be cloned again.
 */
async function scan(root: string): Promise<Scan> {
  const result: Scan = { worktrees: [], others: [] };
  for (const name of await children(root)) {
    if (GENERATED.has(name)) continue;
    const dir = path.join(root, name);
    const dotGit = await lstat(path.join(dir, ".git")).catch(() => null);
    if (dotGit?.isFile()) result.worktrees.push({ name, dir });
    else if (dotGit?.isDirectory()) {
      if (await cloneHasWork(dir)) result.others.push({ name, kind: "clone" });
    } else result.others.push({ name, kind: "extra" });
  }
  return result;
}

/**
 * Tracked files that differ from HEAD, and untracked files that are not
 * ignored. A wholly untracked folder is one entry ending in `/`.
 */
async function worktreeStatus(dir: string): Promise<{ changed: string[]; untracked: string[] }> {
  const output = await git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  const records = output.split("\0").filter(Boolean);
  const changed: string[] = [];
  const untracked: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const file = record.slice(3);
    if (record.startsWith("??")) untracked.push(file);
    else changed.push(file);
    // A rename or copy is followed by its source path.
    if (record[0] === "R" || record[0] === "C") index += 1;
  }
  return { changed, untracked };
}

async function cloneHasWork(dir: string): Promise<boolean> {
  const status = await git(dir, ["status", "--porcelain", "--untracked-files=normal"], { timeoutMs: GIT_TIMEOUT_MS });
  if (status.trim() !== "") return true;
  // Commits no remote has. Fails before the first commit, when there are none.
  const unpushed = await tryGit(dir, ["rev-list", "-n", "1", "HEAD", "--branches", "--tags", "--not", "--remotes"]);
  return (unpushed ?? "").trim() !== "";
}

async function head(dir: string): Promise<string | null> {
  return (await tryGit(dir, ["rev-parse", "-q", "--verify", "HEAD"]))?.trim() || null;
}

function entryDir(trash: string, pathKey: string): string {
  if (!SAFE_NAME.test(pathKey)) throw new Error(`"${pathKey}" is not a valid workspace key`);
  return path.join(trash, pathKey);
}

async function readManifest(entry: string): Promise<Manifest | null> {
  const text = await readFile(path.join(entry, "manifest.json"), "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as Manifest);
}

/** The manifest's time, or the folder's for an entry whose manifest was lost. */
async function trashedAt(entry: string): Promise<number> {
  return (await readManifest(entry))?.trashedAt ?? (await stat(entry)).mtimeMs;
}

async function moveInto(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  await rename(from.replace(/\/$/, ""), to.replace(/\/$/, ""));
}

/**
 * Moves everything under `from` to the same place under `to`, merging
 * folders that exist on both sides. Returns the paths it could not move
 * because something is already there, and deletes the folders it emptied.
 */
async function mergeMove(from: string, to: string, prefix = ""): Promise<string[]> {
  const conflicts: string[] = [];
  for (const name of await children(from)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    const existing = await lstat(target).catch(() => null);
    if (existing === null) {
      await moveInto(source, target);
    } else if (existing.isDirectory() && (await lstat(source)).isDirectory()) {
      conflicts.push(...(await mergeMove(source, target, `${prefix}${name}/`)));
    } else {
      conflicts.push(`${prefix}${name}`);
    }
  }
  if ((await lstat(from).catch(() => null)) !== null && conflicts.length === 0) await rmdir(from);
  return conflicts;
}

async function children(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [])).sort();
}

async function countFiles(dir: string): Promise<number> {
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    count += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
  }
  return count;
}
