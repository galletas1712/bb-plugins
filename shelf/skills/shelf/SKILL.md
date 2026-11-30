---
name: shelf
description: See or change where threads sit in the Shelf sidebar (Active, Working, Later, Backlog, Done), defer a thread with a return time, set it aside on Backlog, mark it done and archive it when safe, or preview auto-done. Use when the user asks to file, defer, finish, or clean up threads, or asks why a thread is on Done.
---

# Shelf

Shelf is the sidebar thread list. Every open thread sits on one shelf:

- **Active**: its agent is running. Running threads cannot be put on Later, Backlog, or Done (`thread_working`).
- **Working**: everything not filed. Unread threads are bold.
- **Later**: deferred until a return time. A question or failure brings it back early.
- **Backlog**: set aside with no return time. It stays until the user reads new output in it. Auto-done never touches it.
- **Done**: marked done but not archived yet, because archiving would lose work or could not be checked. The reason is short (`N unsaved files`, `Folder has files`, `Can't check`, `Needs a look`), and Review lists the details. The sidebar can also list archived threads here (the **Archived** switch in the Done header), most recently archived first.

Sub-threads belong to their top parent's row. Any thread in a tree acts on the whole tree.

## Commands

| Command | Effect |
| --- | --- |
| `bb shelf list [--shelf <shelf>] [--json]` | Threads with their shelf and detail. |
| `bb shelf later <when> [--thread <id>]` | Defer. `<when>`: `1h`, `evening`, `tomorrow`, `monday`, `2w`, a duration (`30m`, `5h`, `3d`), or a date and time (`2026-12-24T09:00`). |
| `bb shelf backlog [--thread <id>]` | Set aside on Backlog. |
| `bb shelf done [--thread <id>] [--anyway]` | Mark done. Archives at once when safe. Otherwise prints why it stays on Done. |
| `bb shelf restore [--thread <id>]` | Back to Working. |
| `bb shelf preview [--days N] [--skip-check]` | What auto-done would archive or keep. Changes nothing. |
| `bb shelf days` | The active-day clock. |

`--thread` defaults to your own thread. Running `bb shelf done` on your own thread archives you, so do that only when the user asks.

## Archive safety

Archiving removes every environment no open thread still uses. Shelf archives only when each one is safe:

- Workspaces: no uncommitted changes, untracked files that are not ignored, extra files, or clones with unpushed commits. `--anyway` archives anyway, and Workspaces moves that work to its trash and restores it on unarchive. Use it only when the user agrees.
- Personal workspace: the folder is empty. Otherwise `--anyway` archives and bb deletes the files for good. Use it only when the user agrees to lose them.
- Project checkout or another folder bb does not manage: always safe.
- Anything else, or a failed check: never archived.

## Auto-done

The `autoDoneActiveDays` setting (`bb plugin config shelf set autoDoneActiveDays 15`, 0 is off) moves a read, idle tree to Done after that many active days with nothing new. An active day is a day the user read or started a thread. Run `bb shelf preview` before turning it on and show the user the result.
