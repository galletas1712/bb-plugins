import { useMemo } from "react";
import { experimental_useRpcQuery as useRpcQuery, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { rpcContract } from "./contract.js";
import { formatReturn } from "./time.js";

export interface ShelfActions {
  later(threadId: string, until: number): Promise<void>;
  backlog(threadId: string): Promise<void>;
  done(threadId: string): Promise<void>;
  /** Archive even though Workspaces will move unsaved work to its trash. */
  archive(threadId: string): Promise<void>;
  restore(threadId: string): Promise<void>;
  /** Bring an archived thread back. Shelf puts it on Working with a fresh auto-done clock. */
  unarchive(threadId: string): Promise<void>;
}

/** The actions, and the threads filed on Later, Backlog, or Done, which can go back to Working. */
export function useShelfMenu(): { actions: ShelfActions; filed: ReadonlySet<string> } {
  const actions = useShelfActions();
  const { data } = useRpcQuery({ contract: rpcContract, method: "state", input: {} });
  const filed = useMemo(
    () =>
      new Set(
        (data?.records ?? [])
          .filter((record) => record.laterUntil !== null || record.backlogAt !== null || record.doneAt !== null)
          .map((record) => record.threadId),
      ),
    [data],
  );
  return { actions, filed };
}

/**
 * The row and menu actions. Each reports its outcome as a toast, and the
 * one-click filings offer Undo, since a stray click or swipe is easy.
 */
export function useShelfActions(): ShelfActions {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  return useMemo(() => {
    const report = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));
    const restore = async (threadId: string) => {
      try {
        await rpc.call("restore", { threadId });
      } catch (error) {
        report(error);
      }
    };
    const undoable = (message: string, undo: () => Promise<unknown>) =>
      toast(message, { action: { label: "Undo", onClick: () => void undo().catch(report) } });
    const archiveVia = async (method: "done" | "archive", threadId: string) => {
      try {
        const result = await rpc.call(method, { threadId });
        if (result.status === "blocked") {
          toast(`Kept on Done: ${result.blocked.summary}`);
          return;
        }
        if (result.status === "held") {
          undoable("Done once it stops", () => restore(threadId));
          return;
        }
        // Unarchiving the root brings its sub-threads back too.
        undoable("Done and archived", () => sdk.threads.unarchive({ threadId }));
      } catch (error) {
        report(error);
      }
    };
    return {
      later: async (threadId, until) => {
        try {
          const { held } = await rpc.call("later", { threadId, until });
          undoable(`Later until ${formatReturn(until, Date.now())}${held ? ", once it stops" : ""}`, () => restore(threadId));
        } catch (error) {
          report(error);
        }
      },
      backlog: async (threadId) => {
        try {
          const { held } = await rpc.call("backlog", { threadId });
          undoable(held ? "Backlog once it stops" : "Moved to Backlog", () => restore(threadId));
        } catch (error) {
          report(error);
        }
      },
      done: (threadId) => archiveVia("done", threadId),
      archive: (threadId) => archiveVia("archive", threadId),
      restore,
      unarchive: async (threadId) => {
        try {
          await sdk.threads.unarchive({ threadId });
        } catch (error) {
          report(error);
        }
      },
    };
  }, [rpc, sdk]);
}
