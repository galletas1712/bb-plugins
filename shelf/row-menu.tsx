import { Fragment, useState, type ReactNode } from "react";
import {
  experimental_Icon as Icon,
  experimental_useThreadActions as useThreadActions,
  type PluginThreadActionEntry,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";

/** Archiving goes through Done, which first checks for unsaved work. */
const LEFT_OUT: ReadonlySet<string> = new Set(["bb--core/archive"]);

/**
 * bb's thread menu for a row, opened by right click or long press, with
 * every action but Archive.
 */
export function RowMenu({ thread, children }: { thread: PluginThreadActionTarget; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <ContextMenu onOpenChange={setOpen}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      {/* Actions are read only while the menu is open, not for every row on screen. */}
      {open && <RowMenuContent thread={thread} />}
    </ContextMenu>
  );
}

function RowMenuContent({ thread }: { thread: PluginThreadActionTarget }) {
  const entries = useThreadActions(thread).filter((entry) => !LEFT_OUT.has(entry.key));
  return (
    <ContextMenuContent className="min-w-48">
      {entries.map((entry, index) => (
        <Fragment key={entry.key}>
          {index > 0 && entries[index - 1]!.group !== entry.group && <ContextMenuSeparator />}
          <ActionItem entry={entry} />
        </Fragment>
      ))}
    </ContextMenuContent>
  );
}

function ActionItem({ entry: { action } }: { entry: PluginThreadActionEntry }) {
  const className = cn(action.variant === "destructive" && "text-destructive focus:text-destructive");
  const label = (
    <>
      <Icon name={action.icon} />
      <span className="flex-1">{action.label}</span>
      {action.detail !== undefined && <span className="text-muted-foreground">{action.detail}</span>}
    </>
  );
  if (action.choices === undefined) {
    return (
      <ContextMenuItem className={className} disabled={action.disabled} onSelect={() => void action.run()}>
        {label}
      </ContextMenuItem>
    );
  }
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className={className} disabled={action.disabled}>
        {label}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="min-w-44">
        {action.choices.items.map((choice) => (
          <ContextMenuItem key={choice.id} disabled={choice.disabled} onSelect={() => void action.run(choice.id)}>
            {choice.icon !== undefined && <Icon name={choice.icon} />}
            <span className="flex-1">{choice.label}</span>
            {choice.selected === true && <Icon name="Check" />}
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
