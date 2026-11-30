import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { workspacesUnsavedWorkSchema } from "./contract.js";
import {
  blockedBy,
  descendantsOf,
  environmentsToRetire,
  type Blocked,
  type EnvironmentVerdict,
  type ThreadFacts,
} from "./model.js";

const WORKSPACES_PLUGIN_ID = "workspaces";
// Git status over a workspace of many repos takes a few seconds.
const CHECK_TIMEOUT_MS = 60_000;

/**
 * Whether archiving a tree would lose anything: it finds every thread the
 * archive takes along, the environments bb would then remove, and asks
 * each environment's owner whether its folder holds unsaved work.
 * Returns null when archiving is safe.
 */
export async function checkArchive(
  sdk: BbPluginApi["sdk"],
  rootId: string,
  live: readonly ThreadFacts[],
): Promise<Blocked | null> {
  const archived = descendantsOf(rootId, live);
  try {
    const cascade = await sdk.threads.experimental_listCascade({ threadIds: [rootId], action: "archive" });
    for (const entry of cascade.threads) for (const id of entry.cascadeThreadIds) archived.add(id);
  } catch (error) {
    return blockedBy([{ environmentId: "", label: "", status: "blocked", kind: "unchecked", reason: `Could not list what archiving takes along: ${messageOf(error)}` }]);
  }
  const verdicts: EnvironmentVerdict[] = [];
  for (const environmentId of environmentsToRetire(archived, live)) {
    verdicts.push(await checkEnvironment(sdk, environmentId));
  }
  return blockedBy(verdicts);
}

async function checkEnvironment(sdk: BbPluginApi["sdk"], environmentId: string): Promise<EnvironmentVerdict> {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  let environment: Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;
  try {
    environment = await sdk.environments.get({ environmentId, signal });
  } catch (error) {
    return { environmentId, label: environmentId, status: "blocked", kind: "unchecked", reason: `Could not read environment ${environmentId}: ${messageOf(error)}` };
  }
  const { path } = environment;
  // bb removes only the folders it manages. A project checkout stays.
  if (!environment.managed || path === null || environment.status === "destroyed" || environment.lifecycle.phase === "destroyed") {
    return { environmentId, label: environment.name ?? environmentId, status: "safe" };
  }
  switch (environment.environmentProviderId) {
    case "workspaces": {
      let answer;
      try {
        answer = await sdk.plugins.callRpc({
          pluginId: WORKSPACES_PLUGIN_ID,
          method: "unsavedWork",
          input: { environmentId },
          outputSchema: workspacesUnsavedWorkSchema,
          signal,
        });
      } catch (error) {
        answer = { status: "unavailable" as const, reason: `Workspaces did not answer: ${messageOf(error)}` };
      }
      if (answer.status === "clean") return { environmentId, label: "workspace", status: "safe" };
      if (answer.status === "unavailable") return { environmentId, label: "workspace", status: "blocked", kind: "unchecked", reason: answer.reason };
      const repos = [...new Set(answer.entries.map((entry) => entry.repo ?? "workspace folder"))];
      return {
        environmentId,
        label: repos.join(", ") || "workspace",
        status: "trash",
        entries: answer.entries,
        truncated: answer.truncated,
      };
    }
    case "personal-workspace": {
      // A personal workspace is not a repo and cannot be restored, so it must be empty.
      try {
        const listing = await sdk.files.list({ hostId: environment.hostId, path, limit: 1, includeHidden: true, signal });
        return listing.files.length === 0
          ? { environmentId, label: "personal workspace", status: "safe" }
          : { environmentId, label: "personal workspace", status: "blocked", kind: "files", reason: `The personal workspace has files, such as ${listing.files[0]!.path}` };
      } catch (error) {
        return { environmentId, label: "personal workspace", status: "blocked", kind: "unchecked", reason: `Could not list the personal workspace: ${messageOf(error)}` };
      }
    }
    default:
      return {
        environmentId,
        label: environment.environmentProviderId ?? environmentId,
        status: "blocked",
        kind: "unchecked",
        reason: `Shelf cannot check ${environment.environmentProviderId ?? "this"} environments for unsaved work`,
      };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
