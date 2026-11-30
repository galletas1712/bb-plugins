import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { Blocked } from "./model.js";

/** Status letters as VS Code shows them, with the long form as a tooltip. */
const KIND_MARK = {
  changed: { letter: "M", title: "Changed since the last commit", className: "text-[var(--warning)]" },
  untracked: { letter: "U", title: "Untracked", className: "text-[var(--success)]" },
  extra: { letter: "U", title: "Not in a repo", className: "text-[var(--success)]" },
  clone: { letter: "C", title: "A clone with uncommitted or unpushed work", className: "text-muted-foreground" },
} as const;

/**
 * What keeps a Done thread from being archived, with the choice to archive
 * anyway once every folder was checked: unsaved workspace work goes to the
 * Workspaces trash, and a personal workspace's files are deleted.
 */
export function ReviewDialog({
  open,
  onOpenChange,
  title,
  blocked,
  onArchive,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  blocked: Blocked;
  onArchive: () => void;
}) {
  const deletes = blocked.environments.some((environment) => environment.status === "delete");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Archive “{title}”?</DialogTitle>
          <DialogDescription>
            {!blocked.archivable
              ? "A folder could not be checked, so Shelf keeps this thread on Done."
              : deletes
                ? "Archiving deletes the files listed under the personal workspace for good."
                : "These files are not committed. Archiving moves them to the Workspaces trash, and unarchiving puts them back."}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-80 space-y-3 overflow-y-auto text-sm">
          {blocked.environments.map((environment) => (
            <section key={environment.environmentId}>
              {environment.status === "blocked" ? (
                <p className="text-muted-foreground">{environment.reason}</p>
              ) : (
                <ul className="space-y-0.5 font-mono text-xs">
                  {environment.status === "trash"
                    ? environment.entries.map((entry) => (
                        <li key={`${entry.repo}/${entry.path}`} className="flex gap-2">
                          <span title={KIND_MARK[entry.kind].title} className={cn("w-3 shrink-0", KIND_MARK[entry.kind].className)}>
                            {KIND_MARK[entry.kind].letter}
                          </span>
                          <span className="truncate">{entry.repo === null ? entry.path : `${entry.repo}/${entry.path}`}</span>
                        </li>
                      ))
                    : environment.files.map((file) => (
                        <li key={file} className="truncate">
                          {file}
                        </li>
                      ))}
                  {environment.truncated && <li className="text-muted-foreground">More files not listed.</li>}
                </ul>
              )}
            </section>
          ))}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Keep
          </Button>
          {blocked.archivable && (
            <Button
              variant={deletes ? "destructive" : "default"}
              onClick={() => {
                onOpenChange(false);
                onArchive();
              }}
            >
              {deletes ? "Archive and delete files" : "Archive (changes go to trash)"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
