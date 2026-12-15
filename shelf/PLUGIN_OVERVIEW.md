# Shelf

A sidebar that sorts every open thread, from every project, onto Needs you, Active, Working, Later, Backlog, and Done, and archives finished threads when nothing would be lost.

## What you get

- **Needs you** comes first and shows every thread that waits on you: a pending question, a failed send, or a failure you have not seen.
- **Active** shows running agents. **Working** shows everything else you have not filed, newest first. Unread only makes a title bold.
- One click or one swipe files a thread: tomorrow morning, Backlog, or Done, with Undo.
- **Backlog** holds threads set aside with no return time, until you pick them up.
- **Later** takes a return time. The thread comes back marked Woke at that time, and shows on Needs you sooner if it asks you something or fails.
- **Done** archives the thread at once when its folders hold no unsaved work. Otherwise it stays on Done with the reason, and Review lists the files. Unsaved work in a Workspaces folder can go to the Workspaces trash instead.
- Optional auto-done: a thread you have read moves to Done after a number of days you used bb with nothing new in it, so vacations do not count.
- An agent can file its own thread. A filing for a running thread is held and lands once the thread stops, unless it stops with a question.
- `bb shelf` lists shelves, files threads, and previews auto-done.

## Good to know

Sub-threads fold into their parent's row. Shelf checks Workspaces, personal workspace, and project checkout environments. It never archives a thread whose environment it cannot check.
