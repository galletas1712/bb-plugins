import { mergeInputSchema, type MergeOptions, type MergeResult } from "../merge-contract";
import type { z } from "zod";

type Run = (cmd: string, args: string[], options?: { input?: string }) => Promise<{ stdout: string }>;
interface PrRef { owner: string; repo: string; number: number }
interface Pr { number: number; state: string; isDraft: boolean; headRefOid: string }
interface BranchRule {
  type: string;
  parameters?: {
    allowed_merge_methods?: string[]; merge_method?: string;
    required_approving_review_count?: number; require_code_owner_review?: boolean; required_review_thread_resolution?: boolean;
    required_status_checks?: { context: string }[];
  };
}
type Check = { name: string; status: string; conclusion: string | null; isRequired: boolean } | { context: string; state: string; isRequired: boolean };
interface CheckPage { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Check[] }
interface Requirements {
  reviewDecision: string | null;
  reviewRequests: { nodes: { asCodeOwner: boolean; requestedReviewer: { login?: string; combinedSlug?: string } | null }[] };
  latestOpinionatedReviews: { nodes: { state: string; author: { login: string } | null }[] };
  reviewThreads: { nodes: { isResolved: boolean }[] };
  commits: { nodes: { commit: { statusCheckRollup: { contexts: CheckPage } | null } }[] };
}
interface Repository {
  mergeCommitAllowed: boolean; squashMergeAllowed: boolean; rebaseMergeAllowed: boolean; viewerPermission: string;
  viewerDefaultMergeMethod: "MERGE" | "SQUASH" | "REBASE";
  pullRequest: (Pr & Requirements & {
    baseRefName: string; mergeable: string; mergeStateStatus: string;
    stack: { baseRefName: string; entries: { pageInfo: { hasNextPage: boolean }; nodes: { position: number; pullRequest: Pr }[] } } | null;
  }) | null;
}

const POLICY_AGE_MS = 10 * 60_000;
const CHECK_PAGE = `pageInfo { hasNextPage endCursor } nodes {
  ... on CheckRun { name status conclusion isRequired(pullRequestNumber: $number) }
  ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
}`;
const POLICY_FIELDS = "mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerPermission viewerDefaultMergeMethod";
// Each runner belongs to a host worker and its authenticated gh environment.
const policies = new WeakMap<Run, {
  repositories: Map<string, { value: Omit<Repository, "pullRequest">; at: number }>;
  branches: Map<string, { work: Promise<BranchRule[]>; at: number }>;
}>();

/** Read the merge action and its full downstack scope with the merging identity. */
export async function readMergeOptions(run: Run, ref: PrRef, freshPolicy = false): Promise<MergeOptions> {
  let cache = policies.get(run);
  if (!cache) { cache = { repositories: new Map(), branches: new Map() }; policies.set(run, cache); }
  const repoKey = `${ref.owner}/${ref.repo}`.toLowerCase();
  const saved = cache.repositories.get(repoKey);
  const cachedPolicy = !freshPolicy && saved && Date.now() - saved.at < POLICY_AGE_MS ? saved.value : null;
  const response = JSON.parse((await run("gh", ["api", "graphql", "--input", "-"], { input: JSON.stringify({
    query: `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        ${cachedPolicy ? "" : POLICY_FIELDS}
        pullRequest(number: $number) {
          number state isDraft headRefOid baseRefName mergeable mergeStateStatus reviewDecision
          reviewRequests(first: 50) { nodes { asCodeOwner requestedReviewer { ... on User { login } ... on Team { combinedSlug } } } }
          latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { state author { login } } }
          reviewThreads(first: 100) { nodes { isResolved } }
          commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { ${CHECK_PAGE} } } } } }
          stack { baseRefName entries(first: 100) {
            pageInfo { hasNextPage }
            nodes { position pullRequest { number state isDraft headRefOid } }
          } }
        }
      }
    }`, variables: { owner: ref.owner, repo: ref.repo, number: ref.number },
  }) })).stdout) as { data: { repository: Repository | null }; errors?: { message: string }[] };
  if (response.errors?.length) throw new Error(response.errors.map((e) => e.message).join("\n"));
  const current = response.data.repository;
  const pr = current?.pullRequest;
  if (!current || !pr) throw new Error("Pull request not found on GitHub.");
  const repo = { ...cachedPolicy, ...current };
  if (!cachedPolicy) {
    const { pullRequest, ...value } = current;
    cache.repositories.set(repoKey, { value, at: Date.now() });
  }
  const entries = pr.stack?.entries;
  const position = entries?.nodes.find((entry) => entry.pullRequest.number === ref.number)?.position;
  if (entries?.pageInfo.hasNextPage || entries && position === undefined) throw new Error("Cannot determine the complete merge scope. Open this pull request on GitHub to merge it.");
  const affected = entries ? entries.nodes.filter((entry) => entry.position <= position!).sort((a, b) => a.position - b.position).map((entry) => entry.pullRequest).filter((pr) => pr.state === "OPEN") : [pr];
  let methods: MergeOptions["methods"] = [];
  if (repo.mergeCommitAllowed) methods.push("merge");
  if (repo.squashMergeAllowed) methods.push("squash");
  if (repo.rebaseMergeAllowed) methods.push("rebase");
  const baseRefName = pr.stack?.baseRefName ?? pr.baseRefName;
  const branchKey = `${repoKey}:${baseRefName}`;
  let branch = cache.branches.get(branchKey);
  if (freshPolicy || !branch || Date.now() - branch.at >= POLICY_AGE_MS) {
    const next = { at: Date.now(), work: run("gh", ["api", "--paginate", "--slurp", "-H", "X-GitHub-Api-Version: 2026-03-10", `repos/${ref.owner}/${ref.repo}/rules/branches/${encodeURIComponent(baseRefName)}?per_page=100`]).then((result) => (JSON.parse(result.stdout) as BranchRule[][]).flat()) };
    cache.branches.set(branchKey, next);
    void next.work.catch(() => { if (cache!.branches.get(branchKey) === next) cache!.branches.delete(branchKey); });
    branch = next;
  }
  const rules = await branch.work;
  for (const rule of rules) {
    const allowed = rule.type === "pull_request" ? rule.parameters?.allowed_merge_methods
      : rule.type === "required_linear_history" ? ["squash", "rebase"]
      : rule.type === "merge_queue" && rule.parameters?.merge_method ? [rule.parameters.merge_method.toLowerCase()] : undefined;
    if (allowed) methods = methods.filter((method) => allowed.includes(method));
  }
  const blocked = pr.mergeStateStatus === "BLOCKED" || pr.mergeStateStatus === "DRAFT";
  const checks = blocked ? await readChecks(run, ref, pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts ?? null) : [];
  const blockers = pr.state !== "OPEN" ? ["This pull request is already closed or merged."]
    : !["WRITE", "MAINTAIN", "ADMIN"].includes(repo.viewerPermission) ? ["Your GitHub account does not have permission to merge."]
    : affected.some((pr) => pr.isDraft) ? ["Mark draft pull requests ready before merging."]
    : rules.some((rule) => rule.type === "merge_queue") ? ["This branch requires a merge queue. Merge it on GitHub."]
    : methods.length === 0 ? ["The repository and branch rules do not allow a common merge method."]
    : pr.mergeable === "CONFLICTING" ? ["Resolve merge conflicts before merging."]
    : pr.mergeStateStatus === "BEHIND" ? [`Update this branch with ${pr.baseRefName} before merging.`]
    : blocked ? unmetRequirements(pr, rules, checks)
    : pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN" ? ["GitHub is checking whether this pull request can be merged."]
    : [];
  const defaultMethod = methods.find((method) => method.toUpperCase() === repo.viewerDefaultMergeMethod) ?? methods[0] ?? null;
  return { methods, defaultMethod, blockers, headSha: pr.headRefOid, baseRefName, prs: affected.map((pr) => ({ number: pr.number, headSha: pr.headRefOid })) };
}

/** Read every check on the head commit. Busy repositories report more than one page. */
async function readChecks(run: Run, ref: PrRef, first: CheckPage | null): Promise<Check[]> {
  const checks = [...first?.nodes ?? []];
  for (let after = first?.pageInfo.hasNextPage ? first.pageInfo.endCursor : null; after;) {
    const response = JSON.parse((await run("gh", ["api", "graphql", "--input", "-"], { input: JSON.stringify({
      query: `query($owner: String!, $repo: String!, $number: Int!, $after: String!) {
        repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
          commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { ${CHECK_PAGE} } } } } }
        } }
      }`, variables: { owner: ref.owner, repo: ref.repo, number: ref.number, after },
    }) })).stdout) as { data: { repository: { pullRequest: Pick<Requirements, "commits"> | null } | null }; errors?: { message: string }[] };
    if (response.errors?.length) throw new Error(response.errors.map((e) => e.message).join("\n"));
    const page = response.data.repository?.pullRequest?.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
    checks.push(...page?.nodes ?? []);
    after = page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  }
  return checks;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Explain a blocked merge state with the reviews, conversations and checks GitHub still requires. */
function unmetRequirements(pr: Requirements, rules: BranchRule[], reported: Check[]): string[] {
  // Rulesets expose their review requirements. Classic branch protection does not, so
  // those repositories fall back to GitHub's review decision without counts.
  const reviewRules = rules.flatMap((rule) => rule.type === "pull_request" && rule.parameters ? [rule.parameters] : []);
  const requiredApprovals = Math.max(0, ...reviewRules.map((rule) => rule.required_approving_review_count ?? 0));
  const reviews = pr.latestOpinionatedReviews.nodes;
  const approvers = new Set(reviews.flatMap((review) => review.state === "APPROVED" && review.author ? [review.author.login] : []));
  const blockers: string[] = [];
  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    const requesters = reviews.flatMap((review) => review.state === "CHANGES_REQUESTED" && review.author ? ["@" + review.author.login] : []);
    blockers.push(requesters.length ? `Changes requested by ${requesters.join(", ")}.` : "A reviewer requested changes.");
  }
  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    if (approvers.size < requiredApprovals) blockers.push(`${plural(requiredApprovals - approvers.size, "more approving review")} required.`);
    // A team stays requested after one of its members approves, so this lists every
    // requested owner team that is not an approver while GitHub still needs owner reviews.
    const owners = pr.reviewRequests.nodes.flatMap(({ asCodeOwner, requestedReviewer: owner }) => {
      const name = owner?.login ?? owner?.combinedSlug;
      return asCodeOwner && name && !approvers.has(name) ? ["@" + name] : [];
    });
    if (owners.length) blockers.push(`Waiting on code owner review from ${owners.join(", ")}.`);
    if (!blockers.length) blockers.push("An approving review is required before merging.");
  }
  const unresolved = pr.reviewThreads.nodes.filter((thread) => !thread.isResolved).length;
  if (unresolved && reviewRules.some((rule) => rule.required_review_thread_resolution)) blockers.push(`Resolve ${plural(unresolved, "conversation")}.`);
  const name = (check: Check) => "name" in check ? check.name : check.context;
  // A required check can run in several workflows or attempts under one name.
  const names = (list: Check[]) => [...new Set(list.map(name))].join(", ");
  const checks = reported.filter((check) => check.isRequired);
  const pending = checks.filter((check) => "name" in check ? check.status !== "COMPLETED" : ["PENDING", "EXPECTED"].includes(check.state));
  const failed = checks.filter((check) => !pending.includes(check) && ("name" in check ? !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion ?? "") : check.state !== "SUCCESS"));
  // Ruleset checks that never reported on the head commit are absent from the rollup.
  const reportedNames = new Set(reported.map(name));
  const missing = [...new Set(rules.flatMap((rule) => rule.type === "required_status_checks" ? rule.parameters?.required_status_checks ?? [] : []).map((check) => check.context))].filter((context) => !reportedNames.has(context));
  if (failed.length) blockers.push(`Required checks failed: ${names(failed)}.`);
  if (pending.length) blockers.push(`Required checks pending: ${names(pending)}.`);
  if (missing.length) blockers.push(`Required checks have not reported: ${missing.join(", ")}.`);
  if (rules.some((rule) => rule.type === "update")) blockers.push("Only users who can bypass the target branch rules can merge into it.");
  return blockers.length ? blockers : ["Required checks or branch rules have not passed."];
}

interface ApiResult { status: MergeResult["status"]; details?: { uuid?: string; message?: string } }
function mergeResult(result: ApiResult): MergeResult {
  if (!["pending", "merged", "enqueued", "failed"].includes(result.status)) throw new Error("GitHub returned an unknown merge result. Check the pull request on GitHub before retrying.");
  if (result.status === "pending" && !result.details?.uuid) throw new Error("GitHub did not return a merge request ID. Check the pull request on GitHub before retrying.");
  return { status: result.status, requestId: result.details?.uuid ?? null, message: result.details?.message ?? "" };
}

export async function mergePr(run: Run, input: PrRef & z.infer<typeof mergeInputSchema>): Promise<MergeResult> {
  const current = await readMergeOptions(run, input, true);
  if (current.blockers.length) throw new Error(current.blockers.join(" "));
  if (!current.methods.includes(input.method)) throw new Error("This merge method is no longer allowed. Refresh the merge options.");
  const { headSha, baseRefName, prs } = current;
  if (headSha !== input.expected.headSha || baseRefName !== input.expected.baseRefName || JSON.stringify(prs) !== JSON.stringify(input.expected.prs)) {
    throw new Error("The pull request or stack changed. Refresh and review the merge action again.");
  }
  // The async API is required for native stacks. Explicit direct_merge keeps
  // the named action from silently becoming auto-merge or a merge-queue action.
  const response = await run("gh", ["api", "-H", "X-GitHub-Api-Version: 2026-03-10", "-X", "PUT", `repos/${input.owner}/${input.repo}/pulls/${input.number}/merge-async`, "--input", "-"], {
    input: JSON.stringify({ sha: headSha, merge_method: input.method, merge_action: "direct_merge", bypass_rules: false }),
  });
  return mergeResult(JSON.parse(response.stdout));
}

export async function readMergeResult(run: Run, input: PrRef & { requestId: string }): Promise<MergeResult> {
  const response = await run("gh", ["api", "-H", "X-GitHub-Api-Version: 2026-03-10", `repos/${input.owner}/${input.repo}/pulls/${input.number}/merge-async/${input.requestId}`]);
  return mergeResult(JSON.parse(response.stdout));
}
