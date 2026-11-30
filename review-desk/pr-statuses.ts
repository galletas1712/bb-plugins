import { prStatusesSchema } from "./host-contract";
import type { GhRun } from "./stack-fetch";

type PrRef = { owner: string; repo: string; number: number };
// GitHub gateway timeouts arrive as HTTP 502/504 or a cut-off response body.
const GATEWAY_TIMEOUT = /HTTP 50[24]|unexpected end of JSON input/i;

/** Scan a batch of PRs, splitting it when GitHub times out computing mergeability for every PR at once. */
export async function fetchPrStatuses(run: GhRun, prs: PrRef[]): Promise<ReturnType<typeof prStatusesSchema.parse>> {
  if (prs.length === 0) return { prs: [], errors: [] };
  try { return await fetchBatch(run, prs); }
  catch (cause) {
    if (prs.length === 1 || !GATEWAY_TIMEOUT.test(cause instanceof Error ? cause.message : String(cause))) throw cause;
    const middle = Math.ceil(prs.length / 2);
    const first = await fetchPrStatuses(run, prs.slice(0, middle));
    const second = await fetchPrStatuses(run, prs.slice(middle));
    return { prs: [...first.prs, ...second.prs], errors: [...first.errors, ...second.errors] };
  }
}

/** One scalar-only GraphQL request for a batch, including closed PRs that may reopen. */
async function fetchBatch(run: GhRun, prs: PrRef[]) {
  const fields = `number title body state isDraft url author { login } baseRefName headRefName
    headRefOid baseRefOid additions deletions changedFiles reviewDecision mergeable mergeStateStatus updatedAt createdAt`;
  const query = `query { ${prs.map((pr, index) => `r${index}: repository(owner: ${JSON.stringify(pr.owner)}, name: ${JSON.stringify(pr.repo)}) {
    pullRequest(number: ${pr.number}) { ${fields} }
  }`).join("\n")} }`;
  const result = await run("gh", ["api", "graphql", "-f", `query=${query}`], { allowFailure: true });
  if (!result.stdout.trim().startsWith("{")) throw new Error(`Could not scan PR status: ${(result.stderr || result.stdout).slice(0, 400)}`);
  const response = JSON.parse(result.stdout) as { data?: Record<string, { pullRequest?: unknown } | null>; errors?: { message: string }[] };
  if (!response.data) throw new Error(`Could not scan PR status: ${(response.errors?.map((e) => e.message).join("; ") || result.stderr || "missing response").slice(0, 400)}`);
  const errors = (response.errors ?? []).map((error) => error.message);
  const found = prs.flatMap((pr, index) => {
    const node = response.data?.[`r${index}`]?.pullRequest;
    if (!node) { errors.push(`Could not scan ${pr.owner}/${pr.repo}#${pr.number}`); return []; }
    return [{ ...node as object, owner: pr.owner, repo: pr.repo }];
  });
  return prStatusesSchema.parse({ prs: found, errors });
}
