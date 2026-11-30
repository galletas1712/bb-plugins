import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The one tag every Shelf read carries. Every write invalidates it. */
export const SHELF_TAG = "shelf";

export const unsavedEntrySchema = z
  .object({
    repo: z.string().nullable(),
    path: z.string(),
    kind: z.enum(["changed", "untracked", "extra", "clone"]),
  })
  .strict();

/** What the Workspaces plugin's `unsavedWork` method answers. */
export const workspacesUnsavedWorkSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("clean") }),
  z.object({ status: z.literal("unsaved"), entries: z.array(unsavedEntrySchema), truncated: z.boolean() }),
  z.object({ status: z.literal("unavailable"), reason: z.string() }),
]);

const problemSchema = z.discriminatedUnion("status", [
  z.object({
    environmentId: z.string(),
    label: z.string(),
    status: z.literal("trash"),
    entries: z.array(unsavedEntrySchema),
    truncated: z.boolean(),
  }),
  z.object({
    environmentId: z.string(),
    label: z.string(),
    status: z.literal("delete"),
    files: z.array(z.string()),
    truncated: z.boolean(),
  }),
  z.object({ environmentId: z.string(), label: z.string(), status: z.literal("blocked"), reason: z.string() }),
]);

export const blockedSchema = z.object({
  summary: z.string(),
  // Records saved in an older shape read as not archivable until their next check, within minutes.
  archivable: z.boolean().default(false),
  environments: z.array(problemSchema),
});

export const recordSchema = z.object({
  threadId: z.string(),
  laterUntil: z.number().nullable(),
  laterAt: z.number().nullable(),
  backlogAt: z.number().nullable(),
  doneAt: z.number().nullable(),
  doneBy: z.enum(["user", "auto"]).nullable(),
  blocked: blockedSchema.nullable(),
  checkedAt: z.number().nullable(),
  keptAt: z.number().nullable(),
});

/** What happened when the user asked for Done or Archive. */
const archiveResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("archived"), archivedThreadIds: z.array(z.string()) }),
  z.object({ status: z.literal("blocked"), blocked: blockedSchema }),
]);
export type ArchiveResult = z.infer<typeof archiveResultSchema>;

const threadInput = z.object({ threadId: z.string().min(1) }).strict();

export const rpcContract = defineRpcContract({
  /** Every stored decision, keyed by root thread. */
  state: {
    input: z.object({}).strict(),
    output: z.object({ records: z.array(recordSchema) }),
    tags: () => [SHELF_TAG],
  },
  /** Defer a thread's tree until `until`. */
  later: {
    input: z.object({ threadId: z.string().min(1), until: z.number().int().positive() }).strict(),
    output: z.object({ threadId: z.string(), laterUntil: z.number() }),
  },
  /** Set a tree aside with no return time. It stays until the user picks it up. */
  backlog: { input: threadInput, output: z.object({ threadId: z.string() }) },
  /** Mark a tree done. Archives it at once when nothing would be lost. */
  done: { input: threadInput, output: archiveResultSchema },
  /** Archive a Done tree whose only problem is unsaved work Workspaces keeps in trash. */
  archive: { input: threadInput, output: archiveResultSchema },
  /** Put a tree back on Working, forgetting Later, Backlog, or Done. */
  restore: { input: threadInput, output: z.object({ threadId: z.string() }) },
  /** The app reports the user's time zone, which sets where an active day starts. */
  setTimeZone: { input: z.object({ timeZone: z.string().min(1) }).strict(), output: z.object({ timeZone: z.string() }) },
});
