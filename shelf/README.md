# Shelf

A sidebar thread list that sorts every open thread, from every project, onto five shelves, and archives finished threads when nothing would be lost.

```
Active ──────────────── 2
  ◐ Fix restore race           dynamo
  ◐ Benchmark B200 restore     dynamo · +3
Working ───────────────────
  ● Review snapshot#522        dynamo          2h
    Sidebar ideas              bb-plugins      1d
Later ────────────────── 1
    vLLM fork rework           dynamo · Back Mon 9:00 AM
Backlog ──────────────── 1
    NRI injection prototype    dynamo          3w
Done ─────────────────── 1
    PageBroker prototype       dynamo · 3 unsaved files
```

## Shelves

| Shelf | What is on it |
| --- | --- |
| Active | Threads whose agent is running now, including background agents, commands, workflows, and plan mode. |
| Working | Everything else you have not filed, newest activity first. Unread threads have a bold title. Unread never moves a thread. |
| Later | Threads you deferred. Each has a return time and the shelf is sorted by it. At that time the thread goes back to Working marked **Woke** until you open it. A question or a failure in the thread brings it back early. New output only makes the title bold. |
| Backlog | Threads set aside with no return time, most recent first. They stay until you pick them up: once you read new output in one, it goes back to Working. A question or a failure shows it on Working. Auto-done never touches Backlog. |
| Done | Threads marked done that could not be archived yet, each with a red edge and a short reason: **N unsaved files** (Workspaces can keep them in its trash), **Folder has files** (a personal workspace, whose files archiving deletes for good), **Can't check**, or **Needs a look** when several apply. Tap the reason for the details. Everything else marked done is archived at once. Turn on **Archived** in the Done header to list archived threads below them, most recently archived first, 50 at a time with **Show more archived**. Their age is the time since they were archived, and **Unarchive** brings one back to Working with a fresh auto-done clock. The switch is remembered per browser. |

Each shelf has its own color so sections stand apart: Active is washed green, Later yellow, Backlog orange, and Done gray. Working stays plain. Running threads show on Active even when they were deferred, and cannot be filed, because Later or Backlog would hide a live agent and Done would stop it. File them once they finish. Pinned threads are not treated specially.

Rows spend no width on status icons. A bar on the left edge is amber when the thread or one of its sub-threads waits on you, red when something failed or a Done thread could not be archived, and dim gray when there is output you have not read, which also makes the title bold. The title runs up to its age. Rows with sub-threads get a toggle on the left, centered on the row: the number of sub-threads. Every row keeps that column, so all titles start at the same place. Active, Later, Backlog, and Done can collapse, and each browser remembers which shelves are collapsed and which rows are expanded.

Filing takes one action, and each offers Undo in a toast:

| | Desktop (hover a row) | Phone (swipe a row) |
| --- | --- | --- |
| Later until tomorrow 09:00 | Clock | Short swipe right |
| Backlog | List | Long swipe right, more than half the row |
| Done | Check | Swipe left |

The row slides with your finger and shows what letting go would do. Active and Done rows do not swipe. Rows on Later or Backlog also offer **Back to Working**. On a Done row, **Review** lists what blocks the archive. Right click or long press a row for bb's thread menu without **Archive**, since archiving goes through Done and its check for unsaved work. The menu in the thread header is bb's own and still has Archive, because plugins cannot remove it. The row menu has Later with more times (in 1 hour, this evening at 18:00, tomorrow, next Monday, in 2 weeks), Backlog, Back to Working, and Done. Other times are a command away: `bb shelf later 2026-12-24T09:00`.

## Done and archiving

Archiving a thread also archives its sub-threads, and bb then removes every environment no open thread still uses. Before Shelf archives anything, it checks each of those environments:

| Environment | Safe to archive when |
| --- | --- |
| Workspaces | The Workspaces plugin reports no unsaved work: no uncommitted changes, no untracked files that are not ignored, no extra files in the folder, no clone with unpushed commits. |
| Personal workspace | Its folder has no files. bb deletes a personal workspace on archive and does not restore it. |
| Project checkout, or any folder bb does not manage | Always. bb never removes it. |
| Anything else, or a check that fails | Never. The thread stays on Done. |

When every folder could be checked, **Review** offers to archive anyway. For unsaved work in a workspace, the button is **Archive (changes go to trash)**: Workspaces moves that work to its trash folder when it removes the workspace, and puts it back if you unarchive the thread. For a personal workspace with files, Review lists up to 50 of them and the button is **Archive and delete files**, because those files are gone for good once bb removes the folder. A folder that could not be checked keeps the thread on Done. Shelf checks blocked threads again every 10 minutes and archives them once they are clean. A thread on Done that gets anything new goes back to Working.

## Done on its own

With `autoDoneActiveDays` set, a thread moves to Done on its own, and so archives when safe, after that many **active days** with nothing new in it. An active day is a day you read or started a thread in bb, so vacations do not count. The thread also has to be read, and nothing in it may be running, waiting on you, or holding queued messages. 15 active days is about three weeks of normal use.

The clock runs in your browser's time zone. On its first run Shelf fills in past active days from the last read time of every thread and the start time of threads you started. Putting a thread back on Working, unarchiving it, or opening it after it comes back from Later starts its clock again.

The setting is 0 (off) on install. Run `bb shelf preview` to see what it would archive and what it would keep, then turn it on:

```sh
bb shelf preview --days 15
bb plugin config shelf set autoDoneActiveDays 15
```

## CLI

| Command | Effect |
| --- | --- |
| `bb shelf list [--shelf working\|active\|later\|done] [--limit N] [--json]` | Open threads with their shelf, the age of their last activity, their return time, or why they are blocked. |
| `bb shelf later <when> [--thread <id>]` | Puts the thread on Later. `<when>` is `1h`, `evening`, `tomorrow`, `monday`, `2w`, a duration such as `30m`, `5h`, or `3d`, or a date and time such as `2026-12-24T09:00`. |
| `bb shelf done [--thread <id>] [--anyway] [--json]` | Marks the thread done and archives it when safe. `--anyway` archives even with unsaved work: a workspace's goes to the Workspaces trash, and a personal workspace's files are deleted. |
| `bb shelf restore [--thread <id>]` | Puts the thread back on Working. |
| `bb shelf preview [--days N] [--skip-check] [--limit N] [--json]` | Lists the threads auto-done would take, oldest first, and checks whether each would archive or stay on Done. Changes nothing. |
| `bb shelf days [--json]` | The active-day count, time zone, and most recent active days. |

`--thread` defaults to the thread the command runs in. Any thread in a tree acts on the whole tree.

## Install

```sh
bb plugin install ./shelf
bb settings ui set sidebar.threadListProvider shelf/shelf
```

`bb settings ui reset sidebar.threadListProvider` goes back to bb's own list. Shelf keeps its state in its own database, so switching back and forth loses nothing.

## Development

```sh
npm install
npm test
npm run typecheck
bb plugin build
```

`model.ts` holds the policy as pure functions. `server.ts` runs it against bb, and `safety.ts` decides whether an archive would lose anything. `shelf-list.tsx` draws the list.
