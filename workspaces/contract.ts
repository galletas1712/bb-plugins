import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isRepoSpec } from "./repo-spec.js";

/** One path segment that is never hidden: repo folder names and workspace keys. */
export const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export const repoNameSchema = z.string().regex(SAFE_NAME);

export const repoSpecSchema = z
  .string()
  .refine(isRepoSpec, "Use <repo> or <repo>@<start>, where a start is a branch, remote/branch, tag, full commit id, or #<n> for a pull or merge request.");

export const repoEntrySchema = z
  .object({ name: repoNameSchema, from: z.string().min(1).nullable() })
  .strict();

/** What the new-thread composer submits for this provider. No repos makes an empty workspace. */
export const inputsSchema = z.object({ repos: z.array(repoSpecSchema) }).strict();

/** Uncommitted changes against HEAD, or the branch's commits since it left its base. */
export const modeSchema = z.enum(["working", "branch"]);
export type Mode = z.infer<typeof modeSchema>;

export const repoChangesSchema = z
  .object({
    name: z.string().min(1),
    branch: z.string().nullable(),
    /** The ref branch mode compares against, such as `upstream/main`. */
    base: z.string().nullable(),
    files: z.array(
      z
        .object({
          path: z.string().min(1),
          oldPath: z.string().min(1).nullable(),
          status: z.enum(["M", "A", "D", "R", "U", "?"]),
        })
        .strict(),
    ),
    /** More files changed than were listed. */
    truncated: z.boolean(),
    error: z.string().nullable(),
  })
  .strict();
export type RepoChanges = z.infer<typeof repoChangesSchema>;

const fileRequest = {
  repo: z.string().min(1),
  path: z.string().min(1),
  oldPath: z.string().min(1).nullable(),
  mode: modeSchema,
  untracked: z.boolean(),
};

/** What the Changes panel shows for a thread. */
const changesResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), repos: z.array(repoChangesSchema) }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.string().min(1) }).strict(),
]);
export type ChangesResult = z.infer<typeof changesResultSchema>;

/** A file's patch, or null when it is too large to show. */
const patchSchema = z.object({ patch: z.string().nullable() }).strict();

/**
 * Work that only exists in a workspace folder: a tracked file changed since
 * HEAD, an untracked file git does not ignore, another file in the folder,
 * or a clone with uncommitted or unpushed work. `repo` is null for the last two.
 */
export const unsavedItemSchema = z
  .object({
    repo: z.string().nullable(),
    path: z.string().min(1),
    kind: z.enum(["changed", "untracked", "extra", "clone"]),
  })
  .strict();
export type UnsavedItem = z.infer<typeof unsavedItemSchema>;

const unsavedListSchema = z.object({ entries: z.array(unsavedItemSchema), truncated: z.boolean() }).strict();

/** Whether removing a thread's workspace would move work to the trash. */
export const unsavedWorkResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("clean") }).strict(),
  z.object({ status: z.literal("unsaved"), entries: z.array(unsavedItemSchema), truncated: z.boolean() }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.string().min(1) }).strict(),
]);
export type UnsavedWorkResult = z.infer<typeof unsavedWorkResultSchema>;

const trashEntrySchema = z
  .object({ pathKey: z.string().min(1), path: z.string().min(1), trashedAt: z.number(), files: z.number().int() })
  .strict();

export const hostContract = defineRpcContract({
  /** Names of the main clones the project offers: the project folder itself, or its direct children. */
  scan: {
    input: z.object({ projectPath: z.string().min(1) }).strict(),
    output: z.object({ repos: z.array(repoNameSchema) }).strict(),
  },
  /** A new branch name from bb's suggested one, unused in every repo the project offers. */
  branch: {
    input: z.object({ projectPath: z.string().min(1), suggested: z.string().min(1) }).strict(),
    output: z.object({ branch: z.string().min(1) }).strict(),
  },
  /**
   * Makes the workspace folder hold a worktree of every listed repo on
   * `branch`, creating only the missing ones, then rewrites the agent
   * instructions. Safe to repeat.
   */
  ensure: {
    input: z
      .object({
        pathKey: z.string().min(1),
        projectPath: z.string().min(1),
        branch: z.string().min(1),
        repos: z.array(repoEntrySchema),
      })
      .strict(),
    output: z
      .object({ path: z.string().min(1), created: z.array(repoNameSchema) })
      .strict(),
  },
  /**
   * Moves the folder's unsaved work to the trash, then deletes every
   * worktree and the folder. Branches stay. `trashed` counts what moved.
   */
  remove: {
    input: z.object({ pathKey: z.string().min(1) }).strict(),
    output: z.object({ trashed: z.number().int() }).strict(),
  },
  unsaved: {
    input: z.object({ root: z.string().min(1) }).strict(),
    output: unsavedListSchema,
  },
  /** Moves `from`'s trashed work into the workspace `pathKey`. */
  restoreTrash: {
    input: z.object({ from: z.string().min(1), pathKey: z.string().min(1) }).strict(),
    output: z.object({ found: z.boolean(), problems: z.array(z.string()) }).strict(),
  },
  listTrash: {
    input: z.object({}).strict(),
    output: z.object({ entries: z.array(trashEntrySchema) }).strict(),
  },
  pruneTrash: {
    input: z.object({ days: z.number().int().min(0) }).strict(),
    output: z.object({ removed: z.array(z.string()) }).strict(),
  },
  /** Changes in each repo under `root`, or in `root` itself when it is a repo. */
  changes: {
    input: z.object({ root: z.string().min(1), mode: modeSchema }).strict(),
    output: z.object({ repos: z.array(repoChangesSchema) }).strict(),
  },
  diff: {
    input: z.object({ root: z.string().min(1), ...fileRequest }).strict(),
    output: patchSchema,
  },
});

export const rpcContract = defineRpcContract({
  listRepos: {
    input: z
      .object({ projectId: z.string().min(1), hostId: z.string().min(1) })
      .strict(),
    output: z.object({ repos: z.array(repoNameSchema), previous: z.array(repoSpecSchema).nullable() }).strict(),
  },
  changes: {
    input: z.object({ threadId: z.string().min(1), mode: modeSchema }).strict(),
    output: changesResultSchema,
  },
  diff: {
    input: z.object({ threadId: z.string().min(1), ...fileRequest }).strict(),
    output: patchSchema,
  },
  /** For other plugins: what archiving this environment's last thread would move to the trash. */
  unsavedWork: {
    input: z.object({ environmentId: z.string().min(1) }).strict(),
    output: unsavedWorkResultSchema,
  },
});
