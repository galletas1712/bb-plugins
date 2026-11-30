import {
  experimental_defineHostEntry,
  experimental_killProcessesWithCwdUnder,
} from "@get-bb/plugin-sdk/host";
import { fileDiff, listChanges } from "./changes.js";
import { hostContract } from "./contract.js";
import { listTrash, moveToTrash, pruneTrash, restoreFromTrash, trashRoot, unsavedWork } from "./trash.js";
import { ensureWorkspace, pickBranch, removeWorkspace, scanRepos, workspaceRoot } from "./workspace.js";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    scan: async ({ projectPath }) => ({
      repos: (await scanRepos(projectPath)).map((repo) => repo.name),
    }),
    branch: async ({ projectPath, suggested }) => ({ branch: await pickBranch(projectPath, suggested) }),
    ensure: async ({ pathKey, ...rest }, context) => {
      const root = workspaceRoot(context.experimental_paths.dataDir, pathKey);
      const created = await ensureWorkspace({ root, ...rest, signal: context.signal });
      return { path: root, created };
    },
    remove: async ({ pathKey }, context) => {
      const { dataDir } = context.experimental_paths;
      const root = workspaceRoot(dataDir, pathKey);
      // Dev servers and shells left in the folder would outlive it, or write into it while it moves.
      await experimental_killProcessesWithCwdUnder({ directories: [root] });
      const trashed = await moveToTrash(root, trashRoot(dataDir), pathKey);
      await removeWorkspace(root);
      return { trashed };
    },
    unsaved: async ({ root }) => unsavedWork(root),
    restoreTrash: async ({ from, pathKey }, context) => {
      const { dataDir } = context.experimental_paths;
      return restoreFromTrash(trashRoot(dataDir), from, workspaceRoot(dataDir, pathKey));
    },
    listTrash: async (_input, context) => ({ entries: await listTrash(trashRoot(context.experimental_paths.dataDir)) }),
    pruneTrash: async ({ days }, context) => ({ removed: await pruneTrash(trashRoot(context.experimental_paths.dataDir), days) }),
    changes: async ({ root, mode }) => ({ repos: await listChanges(root, mode) }),
    diff: async (input) => ({ patch: await fileDiff(input) }),
  },
});
