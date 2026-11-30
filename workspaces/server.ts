import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type { PluginEnvironmentProviderCreateResult } from "@get-bb/plugin-sdk/environment-provider";
import { hostContract, inputsSchema, rpcContract, type UnsavedWorkResult } from "./contract.js";
import { formatRepoSpec, isRepoSpec, parseRepoSpec, type RepoEntry } from "./repo-spec.js";
import { PROVIDER_ID } from "./provider-id.js";
import { keyedQueue } from "./queue.js";

// Fetching and checking out large repos (TensorRT-LLM, pytorch) takes minutes.
const PROVISION_TIMEOUT_MS = 30 * 60_000;
const SCAN_TIMEOUT_MS = 60_000;
// One git status per repo, a few at a time, for folders of dozens of repos.
const CHANGES_TIMEOUT_MS = 60_000;
const TRASH_TIMEOUT_MS = 5 * 60_000;

/**
 * What a workspace holds, stored per pathKey. Kept after removal, because
 * restore runs then, and kept after thread deletion, because forks can
 * share the environment.
 */
interface WorkspaceState {
  projectPath: string;
  branch: string;
  repos: RepoEntry[];
}

const stateKey = (pathKey: string) => `workspace:${pathKey}`;
const selectionKey = (projectId: string) => `selection:${projectId}`;

interface ProjectSelection {
  createdAt: number;
  pathKey: string;
  repos: string[];
}

export default async function workspacesPlugin(bb: BbPluginApi): Promise<void> {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const kv = bb.storage.kv;
  // Adds to one workspace run one at a time so neither overwrites the other's repo list.
  const perWorkspace = keyedQueue();
  const perProject = keyedQueue();
  const settings = bb.settings.define({
    trashRetentionDays: {
      type: "number",
      label: "Days to keep trashed work",
      description:
        "Removing an archived thread's workspace moves its unsaved work to the trash. Entries older than this are deleted once a day.",
      default: 90,
    },
  });

  async function rememberSelection(projectId: string, selection: ProjectSelection) {
    await perProject(projectId, async () => {
      const previous = await kv.get<ProjectSelection>(selectionKey(projectId));
      if (previous === undefined || selection.createdAt > previous.createdAt ||
          (selection.createdAt === previous.createdAt && selection.pathKey > previous.pathKey)) {
        await kv.set(selectionKey(projectId), selection);
      }
    });
  }

  async function previousSelection(projectId: string): Promise<string[] | null> {
    const saved = await kv.get<ProjectSelection>(selectionKey(projectId));
    if (saved !== undefined) return saved.repos;

    // Existing environments retain their original provider inputs. Use the
    // latest completed one until this project creates a workspace with this version.
    let latest: { createdAt: number; repos: string[] } | null = null;
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const page = await bb.sdk.environments.list({ projectId, environmentProviderId: PROVIDER_ID, limit, offset });
      for (const environment of page) {
        if (environment.status !== "ready" && environment.status !== "destroyed") continue;
        const parsed = inputsSchema.safeParse(environment.environmentProviderSelection?.inputs);
        if (parsed.success && (latest === null || environment.createdAt > latest.createdAt)) {
          latest = { createdAt: environment.createdAt, repos: parsed.data.repos };
        }
      }
      if (page.length < limit) return latest?.repos ?? null;
    }
  }

  function ensure(hostId: string, pathKey: string, state: WorkspaceState, signal?: AbortSignal) {
    return host.call("ensure", { pathKey, ...state }, { hostId, signal, timeoutMs: PROVISION_TIMEOUT_MS });
  }

  async function created(
    signal: AbortSignal,
    run: () => Promise<{ path: string }>,
  ): Promise<PluginEnvironmentProviderCreateResult> {
    try {
      const { path } = await run();
      return { status: "created", path, ownsPath: true };
    } catch (error) {
      if (signal.aborted) throw error;
      return { status: "failed", message: messageOf(error) };
    }
  }

  bb.experimental_environments.register({
    id: PROVIDER_ID,
    displayName: "Workspace",
    description: "Worktrees of the repos you pick, in a folder that is not itself a repo.",
    icon: "FolderGit",
    requires: { projectCheckout: true },
    inputs: inputsSchema,
    policy: { pathKeys: "per-attempt" },
    create: (context) =>
      created(context.signal, async () => {
        // A re-called create keeps the branch it started with, even if the
        // thread's title, and so its suggested branch name, changed since.
        let state = await kv.get<WorkspaceState>(stateKey(context.pathKey));
        if (state === undefined) {
          const projectPath = context.projectCheckout.path;
          const { branch } = await host.call(
            "branch",
            { projectPath, suggested: context.suggestedBranchName },
            { hostId: context.host.id, signal: context.signal, timeoutMs: SCAN_TIMEOUT_MS },
          );
          state = { projectPath, branch, repos: context.inputs.repos.map(parseRepoSpec) };
          await kv.set(stateKey(context.pathKey), state);
        }
        if (state.repos.length > 0) context.report.step(`Fetching ${state.repos.map(formatRepoSpec).join(", ")}`);
        const result = await ensure(context.host.id, context.pathKey, state, context.signal);
        await rememberSelection(context.project.id, {
          createdAt: context.thread.createdAt,
          pathKey: context.pathKey,
          repos: state.repos.map(formatRepoSpec),
        });
        return result;
      }),
    restore: (context) =>
      created(context.signal, async () => {
        const previousKey = context.previous.environment.environmentProviderInstanceKey;
        const previous =
          previousKey === null ? undefined : await kv.get<WorkspaceState>(stateKey(previousKey));
        if (previous === undefined) {
          throw new Error("This workspace's repo list was not saved, so it cannot be restored.");
        }
        const state = { ...previous, projectPath: context.projectCheckout.path };
        await kv.set(stateKey(context.pathKey), state);
        if (state.repos.length > 0) context.report.step(`Recreating ${state.repos.map(({ name }) => name).join(", ")}`);
        const result = await ensure(context.host.id, context.pathKey, state, context.signal);
        // The workspace is usable without its trashed work, so a failure here only gets reported.
        const restored = await host
          .call("restoreTrash", { from: previousKey!, pathKey: context.pathKey }, { hostId: context.host.id, timeoutMs: TRASH_TIMEOUT_MS })
          .catch((error: unknown) => ({ found: true, problems: [messageOf(error)] }));
        if (restored.found) {
          context.report.step(
            restored.problems.length === 0
              ? "Restored unsaved work from the trash"
              : `Restored unsaved work from the trash, except: ${restored.problems.join(". ")}`,
          );
        }
        return result;
      }),
    async remove(context) {
      if (context.hostId === null) {
        return { status: "failed", message: "The workspace's machine is unknown." };
      }
      try {
        const { trashed } = await host.call(
          "remove",
          { pathKey: context.pathKey },
          { hostId: context.hostId, signal: context.signal, timeoutMs: PROVISION_TIMEOUT_MS },
        );
        if (trashed > 0) context.report.step(`Moved ${trashed} unsaved ${trashed === 1 ? "item" : "items"} to the trash`);
        return { status: "removed" };
      } catch (error) {
        if (context.signal.aborted) throw error;
        return { status: "failed", message: messageOf(error) };
      }
    },
  });

  /** The thread's environment while its folder exists, or null. */
  async function readyEnvironment(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.environmentId === null) return null;
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    const { path } = environment;
    return environment.status === "ready" && path !== null ? { ...environment, path } : null;
  }

  /** What removing an environment's folder would move to the trash. */
  async function unsavedWorkOf(environmentId: string): Promise<UnsavedWorkResult> {
    const environment = await bb.sdk.environments.get({ environmentId });
    if (environment.environmentProviderId !== PROVIDER_ID) {
      return { status: "unavailable", reason: "This environment is not a Workspaces folder." };
    }
    if (environment.status === "destroyed") return { status: "clean" };
    if (environment.path === null || environment.status !== "ready") {
      return { status: "unavailable", reason: `The workspace is ${environment.status}.` };
    }
    const { entries, truncated } = await host.call(
      "unsaved",
      { root: environment.path },
      { hostId: environment.hostId, timeoutMs: CHANGES_TIMEOUT_MS },
    );
    return entries.length === 0 ? { status: "clean" } : { status: "unsaved", entries, truncated };
  }

  /** Every machine that holds or held a workspace, so its trash can be listed or pruned. */
  async function workspaceHosts(): Promise<string[]> {
    const hosts = new Set<string>();
    const limit = 200;
    for (let offset = 0; ; offset += limit) {
      const page = await bb.sdk.environments.list({ environmentProviderId: PROVIDER_ID, limit, offset });
      for (const environment of page) hosts.add(environment.hostId);
      if (page.length < limit) return [...hosts];
    }
  }

  /** Runs `run` on each workspace machine, skipping the ones that do not answer. */
  async function onEveryHost<T>(run: (hostId: string) => Promise<T>): Promise<{ hostId: string; result: T }[]> {
    const results: { hostId: string; result: T }[] = [];
    for (const hostId of await workspaceHosts()) {
      try {
        results.push({ hostId, result: await run(hostId) });
      } catch (error) {
        bb.log.warn(`Skipped the trash on ${hostId}: ${messageOf(error)}`);
      }
    }
    return results;
  }

  async function pruneTrash(days: number): Promise<string[]> {
    const results = await onEveryHost((hostId) => host.call("pruneTrash", { days }, { hostId, timeoutMs: TRASH_TIMEOUT_MS }));
    return results.flatMap(({ result }) => result.removed);
  }

  bb.background.schedule("prune-trash", "17 4 * * *", async () => {
    const removed = await pruneTrash((await settings.get()).trashRetentionDays);
    if (removed.length > 0) bb.log.info(`Pruned ${removed.length} trash entries: ${removed.join(", ")}`);
  });

  bb.rpc.register(rpcContract, {
    async listRepos({ projectId, hostId }) {
      const project = await bb.sdk.projects.get({ projectId });
      const source = project.sources.find(
        (candidate) => candidate.hostId === hostId && candidate.type === "local_path",
      );
      const [listing, previous] = await Promise.all([
        source === undefined
          ? Promise.resolve({ repos: [] })
          : host.call("scan", { projectPath: source.path }, { hostId, timeoutMs: SCAN_TIMEOUT_MS }),
        previousSelection(projectId),
      ]);
      return { ...listing, previous };
    },
    async changes({ threadId, mode }) {
      const environment = await readyEnvironment(threadId);
      if (environment === null) {
        return { status: "unavailable" as const, reason: "This thread has no workspace folder right now." };
      }
      const { repos } = await host.call(
        "changes",
        { root: environment.path, mode },
        { hostId: environment.hostId, timeoutMs: CHANGES_TIMEOUT_MS },
      );
      return { status: "ready" as const, repos };
    },
    unsavedWork: ({ environmentId }) => unsavedWorkOf(environmentId),
    async diff({ threadId, ...file }) {
      const environment = await readyEnvironment(threadId);
      if (environment === null) throw new Error("This thread has no workspace folder right now.");
      return host.call(
        "diff",
        { root: environment.path, ...file },
        { hostId: environment.hostId, timeoutMs: CHANGES_TIMEOUT_MS },
      );
    },
  });

  bb.cli.register(
    defineCli({
      name: "workspaces",
      summary: "Add repos to a thread's workspace",
      commands: {
        add: cliCommand({
          summary: "Add repos from the project to this thread's workspace",
          description:
            "Adds a worktree for each repo on the thread's branch, started from a fresh fetch of the repo's upstream default branch, or from <start> when given as <repo>@<start>. A start is a branch, <remote>/<branch>, a tag, a full commit id, or #<n> or <remote>#<n> for a GitHub pull request or GitLab merge request. Repos already in the workspace are left alone.",
          positionals: [
            {
              name: "repos",
              description: "Repo folder names from the project, each optionally as <repo>@<start>",
              required: true,
              variadic: true,
            },
          ],
          options: {
            thread: {
              type: "string",
              description: "Thread whose workspace to change. Defaults to the current thread.",
            },
          },
          async run(input, context) {
            const threadId = threadOf(input.options.thread, context.threadId);
            try {
              const lines = await addRepos(threadId, input.positionals.repos);
              return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
            } catch (error) {
              if (error instanceof PluginCliError) throw error;
              throw new PluginCliError(messageOf(error), { code: "add_failed" });
            }
          },
        }),
        check: cliCommand({
          summary: "List the unsaved work that archiving this thread would move to the trash",
          description:
            "Unsaved work is a tracked file changed since HEAD, an untracked file git does not ignore, another file in the workspace folder, or a clone with uncommitted or unpushed work. Archiving keeps it in the trash and unarchiving puts it back.",
          options: {
            thread: { type: "string", description: "Thread whose workspace to check. Defaults to the current thread." },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run(input, context) {
            const environment = await readyEnvironment(threadOf(input.options.thread, context.threadId));
            if (environment === null) throw new PluginCliError("This thread has no workspace folder right now.", { code: "workspace_inactive" });
            const result = await unsavedWorkOf(environment.id);
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(result)}\n` };
            if (result.status === "unavailable") throw new PluginCliError(result.reason, { code: "unavailable" });
            if (result.status === "clean") return { exitCode: 0, stdout: "No unsaved work.\n" };
            const lines = result.entries.map(({ repo, path, kind }) => `${kind.padEnd(9)} ${repo === null ? path : `${repo}/${path}`}`);
            if (result.truncated) lines.push("(more not shown)");
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        trash: cliCommand({
          summary: "List the trash: unsaved work kept from removed workspaces",
          options: { json: { type: "boolean", description: "Print JSON" } },
          async run(input) {
            const results = await onEveryHost((hostId) => host.call("listTrash", {}, { hostId, timeoutMs: TRASH_TIMEOUT_MS }));
            const entries = results.flatMap(({ hostId, result }) => result.entries.map((entry) => ({ hostId, ...entry })));
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify({ entries })}\n` };
            if (entries.length === 0) return { exitCode: 0, stdout: "The trash is empty.\n" };
            const { trashRetentionDays } = await settings.get();
            const lines = entries.map(
              (entry) => `${entry.pathKey}  ${new Date(entry.trashedAt).toISOString().slice(0, 16).replace("T", " ")}  ${entry.files} files  ${entry.path}`,
            );
            lines.push(`Entries are deleted ${trashRetentionDays} days after they were trashed.`);
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "restore-trash": cliCommand({
          summary: "Move a trash entry's work into this thread's workspace",
          description:
            "Unarchiving a thread restores its trashed work on its own. Use this when that left something behind, after fixing what it reported, or to bring an entry into another thread's workspace.",
          positionals: [{ name: "entry", description: "The entry's key, as `bb workspaces trash` lists it", required: true }],
          options: { thread: { type: "string", description: "Thread whose workspace receives the work. Defaults to the current thread." } },
          async run(input, context) {
            const environment = await readyEnvironment(threadOf(input.options.thread, context.threadId));
            const pathKey = environment?.environmentProviderInstanceKey ?? null;
            if (environment === null || environment.environmentProviderId !== PROVIDER_ID || pathKey === null) {
              throw new PluginCliError("This thread has no Workspaces folder right now.", { code: "workspace_inactive" });
            }
            const { found, problems } = await host.call(
              "restoreTrash",
              { from: input.positionals.entry, pathKey },
              { hostId: environment.hostId, timeoutMs: TRASH_TIMEOUT_MS },
            );
            if (!found) throw new PluginCliError(`There is no trash entry ${input.positionals.entry} on this machine.`, { code: "not_found" });
            const lines = problems.length === 0 ? ["Restored."] : ["Restored, except:", ...problems];
            return { exitCode: problems.length === 0 ? 0 : 1, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "empty-trash": cliCommand({
          summary: "Delete trash entries, by default the ones older than the retention setting",
          options: {
            "older-than": { type: "integer", min: 0, max: 3650, description: "Delete entries trashed at least this many days ago. 0 deletes all." },
          },
          async run(input) {
            const days = input.options["older-than"] ?? (await settings.get()).trashRetentionDays;
            const removed = await pruneTrash(days);
            return { exitCode: 0, stdout: removed.length === 0 ? "Nothing to delete.\n" : `Deleted ${removed.join(", ")}\n` };
          },
        }),
      },
    }),
  );

  /**
   * Adds repos to a thread's workspace. It takes no abort signal: a slow
   * fetch keeps going after the caller's shell gives up, and a later call
   * finds the repo already added.
   */
  async function addRepos(threadId: string, specs: string[]): Promise<string[]> {
    const invalid = specs.filter((spec) => !isRepoSpec(spec));
    if (invalid.length > 0) {
      throw new PluginCliError(`Not a repo or <repo>@<start>: ${invalid.join(", ")}`, { code: "invalid_repo" });
    }
    const environment = await readyEnvironment(threadId);
    if (environment === null || environment.lifecycle.phase !== "active") {
      throw new PluginCliError(`Thread ${threadId} has no active workspace folder.`, {
        code: "workspace_inactive",
      });
    }
    const pathKey = environment.environmentProviderInstanceKey;
    if (environment.environmentProviderId !== PROVIDER_ID || pathKey === null) {
      throw new PluginCliError(`Thread ${threadId} does not run in a Workspaces environment.`, {
        code: "not_a_workspace",
      });
    }
    return perWorkspace(pathKey, async () => {
      const state = await kv.get<WorkspaceState>(stateKey(pathKey));
      if (state === undefined) {
        throw new PluginCliError("This workspace's repo list was not saved.", { code: "state_missing" });
      }
      // A repo already listed keeps its entry, so its recorded start stays true.
      const repos = [...state.repos];
      for (const entry of specs.map(parseRepoSpec)) {
        if (!repos.some(({ name }) => name === entry.name)) repos.push(entry);
      }
      const next = { ...state, repos };
      const result = await ensure(environment.hostId, pathKey, next);
      await kv.set(stateKey(pathKey), next);
      const names = [...new Set(specs.map((spec) => parseRepoSpec(spec).name))];
      return names.map((name) =>
        result.created.includes(name)
          ? `Added ${name} at ${result.path}/${name} on branch ${state.branch}. Read ${name}/AGENTS.md or CLAUDE.md if present.`
          : `${name} is already in the workspace at ${result.path}/${name}. Its start point is unchanged.`,
      );
    });
  }
}

function threadOf(option: string | undefined, current: string | undefined): string {
  const threadId = option ?? current;
  if (threadId === undefined) {
    throw new PluginCliError("No thread given.", {
      code: "thread_required",
      hint: "Run this from an agent's shell, or pass --thread <thread-id>.",
    });
  }
  return threadId;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
