# GitHub

Review GitHub pull requests inside bb with their original description, conversation, and diffs.

The plugin ID and CLI command remain `review-desk`, preserving saved reviews, settings and existing links.

- Open a PR URL, `owner/repo#123`, or `owner/repo/stack/N`.
- Each front-page PR, including expanded stack layers, has buttons to copy its GitHub link, mark a draft ready for review, and close it on GitHub after confirmation. These actions also appear in the PR header and work before a local checkout is prepared. Closing hides the PR while preserving local notes and pending comments. GitHub permissions apply, and failed actions leave the PR available to retry.
- Your authenticated GitHub account's authored open PRs and open PRs you are personally requested to review appear automatically across repositories, including drafts. Team-only review requests do not add PRs. Discovery checks every minute. Closed and merged PRs are hidden throughout the plugin and stack navigation. Stacks with no open PRs are hidden. Explicitly removed PRs stay hidden until you open them again.
- Open PR diffs are prefetched in the background every minute with two workers. Changed revisions immediately fetch Git and warm the new patches and Markdown content. Inactive PR details, history, description permissions and merge options refresh every ten minutes or after detected changes. Cached PRs open immediately and start a fresh background read on navigation, focus or reconnect. A first visit can still wait if its Git preparation has not finished. Foreground and background requests share preparation, and unchanged refs reuse the Git and file caches.
- PR pages, conversations, merge actions, file previews, and commits retain cached data across navigation. The repository grid also prefetches saved PR pages. Refreshes update the existing content without clearing it, including when a request fails. The initial PR response includes cached merge options, conversation, description permissions, and the selected patch to avoid sequential loading. The shared UI cache uses TanStack Query and retains inactive queries for 30 minutes. The SQLite read cache survives plugin reloads. Patch and file content is limited to 64 MiB, with 4 MiB per entry. Merge options and descriptions are kept per PR and are never evicted by diff warming. Patch and file keys include exact revisions. Merge submission rechecks the action against fresh GitHub options.
- A separate status scan runs every 15 seconds, including closed tracked PRs that can be reopened. It batches up to 50 PRs per GitHub request and updates visibility without waiting for Git fetches or conversation loading. Background syncs reuse this scan instead of requesting each PR's status separately. Saved notes and drafts survive closing and reopening. Inaccessible PRs keep their last known state while other PRs continue updating.
- The front page groups PRs by repository, ordered by the latest GitHub PR activity. Repositories have independent dropdowns with standalone PRs and collapsed stacks underneath. Phones show one column with space between repositories. Wider panels show a grid. Expanding a stack shows its PRs in order, with a single removal control for the stack.
- Each front-page PR, including expanded stack layers, has buttons to copy its GitHub link, mark a draft ready for review, and close it on GitHub after confirmation. These actions also appear in the PR header. Closing hides the PR while preserving local notes and pending comments. GitHub permissions apply, and failed actions leave the PR available to retry.
- Read the conversation: issue comments, reviews, inline threads and replies, and relevant lifecycle events. GitHub collections are paginated, including commits, checks, labels, assignees, and review requests.
- Browse changed files in unified or side-by-side diff mode. Toggle the file explorer to choose files. Moved or renamed files appear at both their old and new locations. Deleted and old locations use a red D, and added and new locations use a green U. Current comments appear on their old/new diff lines. File comments, outdated threads, and comments outside the displayed hunks remain visible above the file. Threads on files no longer in the PR remain in Conversation.
- Collapsed unchanged context uses one code-height row, with a gutter chevron that expands the original file context. Tap or click anywhere on the row to expand it. Expansion keeps line numbers and comments aligned and supports touch, mouse, Enter and Space. Source diffs show the cached patch immediately, then load both immutable file revisions from the local Git cache to enable expansion with BB’s shared diff runtime. Local development pins Pierre to the runtime’s version.
- Conversation is the first tab and opens by default. The tab order is Conversation, Commits, Changes. The timeline emphasizes comments, reviews and inline threads, with lifecycle events such as draft/readiness changes retained. Review requests, labels, assignments and other administrative events are hidden. Consecutive commit and force-push events share a collapsed activity row, with the latest three commit hashes visible and every individual update available on expansion. Commit groups count as one item in activity pagination. A separate Checks card below the conversation shows the current head hash, successful/pending/unsuccessful totals and expandable job details with GitHub links. Missing checks do not imply merge readiness.
- Conversation keeps the PR description above the latest 20 activity items in chronological order. See earlier activity reveals 20 older items at a time between the description and the current activity. New replies bring older threads into the recent activity while preserving each original comment and its replies together. Expanded history, unsaved edits and scroll position are preserved while loading earlier activity and refreshing. Earlier pages use the existing cached conversation without extra GitHub requests.
- Resolved and outdated threads sit inside collapsed dropdowns in each file diff and in Conversation. Each thread has one show/hide control and a compact header with its author, time and edit/link/resolve actions. Replies appear beneath the original comment without extra disclosures. Standalone conversation comments keep their own show/hide control, with Edit in the same header. Reviews without a visible message appear as compact activity rows such as approvals or requested changes, without empty comment boxes.
- A compact PR header keeps the repository/number, title, status and review/merge actions together. Navigation and branch details share the second row. Display preferences live in the PR overflow menu. A single file toolbar holds the explorer toggle, path, totals and Markdown view icons.
- Markdown offers Source, Rendered, and Source + Rendered views. The combined view has a resizable divider with saved widths and automatically links scrolling through source-line and rendered-block positions. Source lines remain selectable for comments, and rendered blocks link to their old or new source ranges. Narrow panels show one pane and restore the preferred combined view when widened. Rendered changes use red and green highlights without label rows. Source diffs retain line numbers and colors without plus/minus gutter markers. Repository files remain read-only.
- Edit PR descriptions when your GitHub account has permission. Published comments, review summaries, and inline replies can only be edited by their author. Save checks the latest text and keeps your draft if the request fails.
- Reply to or resolve GitHub threads. Select lines to draft a comment, then submit the pending comments together as a review. Approval can be submitted without a message; requesting changes requires a review body.
- Merge using methods permitted by both the repository and the target branch's active rules. The button uses GitHub's preferred method for your account in the repository when permitted, otherwise the first allowed method. Multiple methods share one split button with a dropdown. A single permitted method needs no selector. The button names the selected action, such as Squash and merge. When merging is blocked, the button shows an alert icon and lists every reason on hover or tap: missing approvals, outstanding code owner teams, unresolved conversations, failed, pending or unreported required checks, branch update restrictions, conflicts or an out-of-date branch. A requested code owner team stays listed while GitHub still requires review, even if one of its members already approved, because team membership is not read. Clicking it merges immediately without a confirmation step. Its tooltip names the target branch and every affected open PR, including downstack PRs for native GitHub stacks. Fresh checks reject changed heads, stack scope, permissions, or disallowed methods. GitHub processes merges asynchronously with repository rules enforced. Pending and failed requests remain visible until GitHub reports success. Merge queues and automatic merging are not enabled by this control.
- Keep a comment private as a note, or add it to your pending review later. Stale comments remain visible and can be deleted.
- Open individual commits or shift-click a second commit for a range. Commit diffs link back to the PR head for commenting.
- Toggle the file explorer and PR stack sidebars independently. They default to hidden on small screens, but an explicit open or closed choice is remembered across screen sizes and PRs. Selecting a file keeps an explicitly opened explorer open. `[` / `]` moves between stack layers; other layers open when selected.
- PR summaries show added and deleted line totals. Stack summaries sum the totals of their PRs. Rename-aware Git counts exclude pure file moves while preserving edits made in renamed files.
- PR status uses one icon everywhere: green for open or approved, and gray for draft. Approval uses a checkmark. Stack checkmarks mean every open layer is ready according to GitHub's merge status, including required reviews, drafts, conflicts and blocking checks. Unknown readiness keeps the normal open/draft icon. Readiness shares the existing 15-second status scan and persists across reloads.
- Repository groups show open layers in a tracked stack, including unopened PRs. Stack positions, counts, and totals include only visible layers. Remove the full stack with its single trash control. Membership refreshes every minute. PRs without a tracked stack are checked together in one batched query per 50 PRs, and only PRs that belong to a stack need the full lookup, while existing PR statuses and totals are scanned every 15 seconds independently of heavier review requests, even after the original PR leaves the stack. Hidden and detached PRs keep their local notes and pending comments. Tracking is retained so a new open layer can bring a hidden stack back.

Changes, Conversation, and Commits use a single main workspace, one view at a time. The diff viewer mounts on the first visit to Changes. If a preview fails, select another file or use Retry. If a review fails, Retry fetches fresh data and Back to reviews opens the list. The plugin log records the affected view, error type and JavaScript locations. Full error details stay in the browser console. Submit review opens a dialog with pending comments and review controls, with checks and metadata in expandable sections. Reviews and tracked stacks refresh from GitHub in the background. Visible panels also poll every 15 seconds and refresh on focus or reconnect. Head and base-branch pushes refresh cached diffs. Manual refresh fetches Git again. Fetch errors are shown with a retry action.

Requires an authenticated `gh` CLI on the machine holding the repository. The GitHub plugin uses the checkout of a bb project whose remote matches the PR's repository. Otherwise it keeps its own bare, blob-less clone. Diffs read Git objects by commit, so no per-PR checkout is created.

Manually opened PRs are saved and remain listed while open, including your own PRs missing from the authored discovery snapshot. They share the regular status scans, diff prefetch and persistent component caches. Closed or merged PRs are hidden after their status updates, and closed PRs can reappear when reopened. Explicit removal is remembered.

Personal review discovery uses GitHub's `user-review-requested:@me` search filter, excluding team-only requests. It adds one paginated GraphQL search per minute, sharing the existing rate-limit backoff. If personal requests exceed GitHub's 1,000-result search cap, discovery reports an error and keeps the last complete cache. Authored discovery does not use search and has no such cap.

The plugin currently uses polling rather than GitHub webhooks. Webhook delivery requires a reachable receiver and repository, organization, or GitHub App configuration. Repository work is serialized so background fetches do not compete over shared Git refs. The plugin never runs global worktree pruning on shared repositories.

Background polling continues while the page is closed. Batched PR status and head/base scans run every 15 seconds. When GitHub times out a batch with HTTP 502/504 or a cut-off response, the scan splits it in half and retries each half. A revision change immediately fetches and caches the new diff without waiting for the minute prefetch sweep, and publishes it before slower history requests finish. Authored and personally requested PR discovery and tracked stack membership run every minute. Visible pages refresh from BB every 15 seconds, keeping the active PR's details and merge readiness on a one-minute freshness window. Inactive full details use a ten-minute safety sweep. Grid prefetch reads cached page data without marking those PRs active. Patches and file content at fixed commit SHAs use local Git and persistent caching.

Repository merge settings and branch rules are shared across PRs for ten minutes in the host worker. Merge submission requests fresh policy and revalidates the action. REST reads use bounded in-memory ETag/body storage with individual validators per page. Unchanged authenticated 304 responses reuse the saved body, while pagination and the shared rate-limit gate still apply to every page.

GitHub rate limits pause all `gh` commands in the affected host worker. The delay doubles from one minute to a maximum of 15 minutes, with jitter, and never retries before `Retry-After` or an exhausted primary quota's reset time. The worker allows one request to test recovery before resuming other requests. Concurrent failures share one backoff step. Cached reads remain available, and polling resumes after the pause. Mutations are never queued or automatically replayed. Cooldown state resets when the host worker restarts. Pause messages name the exhausted quota, such as `graphql`, or report a secondary limit.

## Develop

```
npm install
npm run typecheck
npm test
npm run build
bb plugin install .
bb plugin reload review-desk
```

Tests use Node's built-in test runner with tsx. Focused regressions cover pagination, GitHub comment coordinates, diff annotations, rendered Markdown, editing GitHub text, status displays, and persistent stack synchronization and removal.

## CLI

```
bb review-desk open <url | owner/repo#N | owner/repo/stack/N>
bb review-desk list
bb review-desk stack <reviewId>
```

## Source

- `app.tsx`: conversation, diff, and review submission UI.
- `server.ts`: SQLite storage, caching, pending comments, private notes, RPC and CLI.
- `host.ts`, `host-contract.ts`: repository operations and GitHub RPC contracts.
- `github-rate-limit.ts`: shared GitHub cooldown, response headers, and exponential backoff.
- `github-cache.ts`: conditional REST reads, page validators and shared requests.
- `github-conversation.ts`: paginated GitHub history and metadata.
- `stack-fetch.ts`, `stack-store.ts`: stack discovery, persistent tracking, and branch-based fallback.
- `components/pr-status.tsx`: shared status icons and labels.
- `components/merge-pr.tsx`, `lib/github-merge.ts`, `merge-contract.ts`: merge button, GitHub policy and scope checks, and asynchronous results.
- `diff-lines.ts`, `diff-annotations.ts`: valid comment locations and visible annotation placement.
- `components/editable-body.tsx`, `lib/github-edit.ts`: shared text editor and GitHub permission, conflict, and scope checks.
- `components/markdown-diff.tsx`, `lib/markdown-diff.ts`: rendered Markdown block comparisons.
- `components/diff-viewer.tsx`, `lib/scroll-map.ts`: Pierre CodeView, resizable source/preview panes, source-range navigation and synchronized scrolling.

Historical migrations and stored data are retained. Earlier AI-generated reports and notes remain in the database but are no longer shown or regenerated. Manual notes and pending comments remain available.
