---
name: review-desk
description: Open or inspect pull requests and PR stacks in the GitHub plugin with the bb review-desk CLI.
---

# GitHub

The GitHub plugin displays pull-request diffs, descriptions, conversations and inline threads. It keeps comments pending until the reviewer submits them to GitHub. Private notes stay in the plugin until added to the pending review. Its stable plugin ID and CLI command are `review-desk`.

Use these commands when the user asks to open or inspect a review:

```
bb review-desk open <url | owner/repo#N | owner/repo/stack/N>
bb review-desk list [--json]
bb review-desk stack <reviewId> [--json]
```

The repository host needs an authenticated `gh` CLI. Opening a PR fetches its head and base into the matching bb project checkout. Review Desk checks the project root and its immediate child directories for a matching Git origin. If none matches, it uses a bare, blob-less clone. Diffs read Git objects by commit, so no per-PR checkout is created. The file header links to the file on GitHub. Stack navigation lists open layers; other open layers load when selected. Comments and review submission belong to the selected PR.

The GitHub page automatically lists the authenticated account's authored open PRs and open PRs personally requested for review across repositories, including drafts. Team-only review requests do not add PRs. Authored and personally requested discovery and stack membership poll every minute. Discovered PRs share the persistent cache, background prefetch and status scans. Stack checkmarks mean every open layer is ready according to GitHub's merge status, including required reviews, drafts, conflicts and blocking checks. Unknown readiness keeps the normal open/draft icon. Readiness shares the existing 15-second status scan and persists across reloads. Closed and merged PRs are hidden from the front page and stack navigation, and stacks with no open layers are hidden. Counts, positions, and totals include only open layers. Completed PRs and stacks cannot be opened. Hidden PRs retain saved drafts and notes. Explicitly removed PRs stay hidden until reopened.

Open PR diffs are prefetched every minute with two workers. Active PR details refresh every minute, and inactive full details use a ten-minute safety sweep or detected changes. Cached opens return immediately while refreshing, and repeated requests share preparation. Independent batched status scans every 15 seconds automatically fetch changed head/base revisions, watch tracked closed PRs for reopening and hide completed PRs without waiting for heavy fetches. The plugin uses polling and does not configure GitHub webhooks.

The UI supports replying to and resolving GitHub review threads, writing pending inline comments, and submitting a comment, approval or request for changes. Removing a review from the plugin does not close it on GitHub.

The merge button names the selected allowed method, such as Squash and merge. When merging is blocked, the button shows an alert icon and lists every reason on hover or tap: missing approvals, outstanding code owner teams, unresolved conversations, failed, pending or unreported required checks, branch update restrictions, conflicts or an out-of-date branch. Clicking it merges immediately, and its tooltip names the destination branch and affected PRs. Native GitHub stack merges include open downstack PRs. Fresh GitHub checks validate permissions, methods, head and stack scope before submitting an asynchronous direct merge with repository rules enforced. The UI tracks pending, failed and successful outcomes. It does not enable automatic merging or bypass merge queues. Review summaries without visible text appear as compact activity rows instead of empty comments.

Collapsed unchanged context uses one code-height row, with a gutter chevron that expands the original file context. Tap or click anywhere on the row to expand it. Expansion keeps line numbers and comments aligned and supports touch, mouse, Enter and Space. Source diffs show the cached patch immediately, then load both immutable file revisions from the local Git cache to enable expansion with BB’s shared diff runtime. Local development pins Pierre to the runtime’s version.

Conversation is the first tab and opens by default. The tab order is Conversation, Commits, Changes. The timeline emphasizes comments, reviews and inline threads, with lifecycle events such as draft/readiness changes retained. Review requests, labels, assignments and other administrative events are hidden. Consecutive commit and force-push events share a collapsed activity row, with the latest three commit hashes visible and every individual update available on expansion. Commit groups count as one item in activity pagination. A separate Checks card below the conversation shows the current head hash, successful/pending/unsuccessful totals and expandable job details with GitHub links. Missing checks do not imply merge readiness.

Conversation keeps the PR description above the latest 20 activity items in chronological order. See earlier activity reveals 20 older items at a time between the description and the current activity. New replies bring older threads into the recent activity while preserving each original comment and its replies together. Expanded history, unsaved edits and scroll position are preserved while loading earlier activity and refreshing. Earlier pages use the existing cached conversation without extra GitHub requests.

The compact PR header keeps a single repository breadcrumb, title, status and review/merge actions, with navigation and branches on the second row. Display options live in the overflow menu. Markdown's file toolbar has Source, Rendered, and Source + Rendered icon views. The combined view uses a saved resizable divider and automatically synchronizes source lines with rendered blocks. Comments stay on source lines, with old/new-side coordinates preserved. Rendered hunks use green/red highlights without label rows, and source diffs omit plus/minus gutter markers. Narrow panels use a single pane and restore the wider view preference on resize. Repository files remain read-only. Resolved and outdated threads share collapsed dropdowns in each file diff and in Conversation, with each thread expanded manually. Each thread has one show/hide control and one author/time/action header, with replies underneath and no nested comment toggles. Standalone conversation comments have one disclosure with Edit in the header. The UI can edit PR descriptions when permitted by GitHub, and published comments, review summaries, or inline replies only when authored by the authenticated user.
