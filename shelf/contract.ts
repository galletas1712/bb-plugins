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
  // Records saved in an older shape read as not archivable until the pass checks them again.
  archivable: z.boolean().default(false),
  environments: z.array(problemSchema),
});

export const heldFilingSchema = z.discriminatedUnion("shelf", [
  z.object({ shelf: z.literal("later"), until: z.number(), by: z.string().nullable() }),
  z.object({ shelf: z.literal("backlog"), by: z.string().nullable() }),
  z.object({ shelf: z.literal("done"), by: z.string().nullable() }),
]);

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
  whenIdle: heldFilingSchema.nullable(),
});

/** What happened when Done or Archive was asked for. `held` means the tree runs, so Done waits for it to stop. */
const doneResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("archived"), archivedThreadIds: z.array(z.string()) }),
  z.object({ status: z.literal("blocked"), blocked: blockedSchema }),
  z.object({ status: z.literal("held") }),
]);
export type DoneResult = z.infer<typeof doneResultSchema>;
/** What an archive attempt on a stopped tree came to. */
export type ArchiveResult = Exclude<DoneResult, { status: "held" }>;

const threadInput = z.object({ threadId: z.string().min(1) }).strict();

export const rpcContract = defineRpcContract({
  /** Every stored decision, keyed by root thread. */
  state: {
    input: z.object({}).strict(),
    output: z.object({ records: z.array(recordSchema) }),
    tags: () => [SHELF_TAG],
  },
  /** Defer a thread's tree until `until`. `held` means the tree runs, so the filing waits for it to stop. */
  later: {
    input: z.object({ threadId: z.string().min(1), until: z.number().int().positive() }).strict(),
    output: z.object({ threadId: z.string(), laterUntil: z.number(), held: z.boolean() }),
  },
  /** Set a tree aside with no return time. It stays until the user picks it up. */
  backlog: { input: threadInput, output: z.object({ threadId: z.string(), held: z.boolean() }) },
  /** Mark a tree done. Archives it at once when nothing would be lost. */
  done: { input: threadInput, output: doneResultSchema },
  /** Archive a Done tree whose only problem is unsaved work Workspaces keeps in trash. Never held. */
  archive: { input: threadInput, output: doneResultSchema },
  /** Put a tree back on Working, forgetting Later, Backlog, or Done. */
  restore: { input: threadInput, output: z.object({ threadId: z.string() }) },
  /** The app reports the user's time zone, which sets where an active day starts. */
  setTimeZone: { input: z.object({ timeZone: z.string().min(1) }).strict(), output: z.object({ timeZone: z.string() }) },
});
