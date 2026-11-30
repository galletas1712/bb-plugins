import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { Blocked } from "./model.js";

const KIND_LABEL = { changed: "changed", untracked: "new", extra: "extra file", clone: "own clone" } as const;

/** What keeps a Done thread from being archived, with the choice to archive anyway when Workspaces can keep the work. */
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Archive “{title}”?</DialogTitle>
          <DialogDescription>
            {blocked.trashable
              ? "These files are not committed. Archiving moves them to the Workspaces trash, and unarchiving puts them back."
              : "Archiving would lose work or could not be checked, so Shelf keeps this thread on Done."}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-80 space-y-3 overflow-y-auto text-sm">
          {blocked.environments.map((environment) => (
            <section key={environment.environmentId}>
              <h3 className="font-medium text-foreground">{environment.label}</h3>
              {environment.status === "blocked" ? (
                <p className="text-muted-foreground">{environment.reason}</p>
              ) : (
                <ul className="mt-1 space-y-0.5 font-mono text-xs">
                  {environment.entries.map((entry) => (
                    <li key={`${entry.repo}/${entry.path}`} className="flex gap-2">
                      <span className="w-16 shrink-0 text-muted-foreground">{KIND_LABEL[entry.kind]}</span>
                      <span className="truncate">{entry.repo === null ? entry.path : `${entry.repo}/${entry.path}`}</span>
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
          {blocked.trashable && (
            <Button
              onClick={() => {
                onOpenChange(false);
                onArchive();
              }}
            >
              Archive (changes go to trash)
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
