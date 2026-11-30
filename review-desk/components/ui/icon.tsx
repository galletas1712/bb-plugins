import type { CSSProperties } from "react";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  Folder02Icon,
  FolderIcon,
  GitCommitIcon,
  GitMergeIcon,
  GitPullRequestArrow,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  Layers01Icon,
  LinkSquare02Icon,
  LayoutTwoColumnIcon,
  Loading03Icon,
  MoreHorizontalIcon,
  SidebarLeftIcon,
  SourceCodeIcon,
  Tick02Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";

const icons = {
  AlertCircle: AlertCircleIcon,
  Check: Tick02Icon,
  Copy: Copy01Icon,
  ChevronDown: ArrowDown01Icon,
  ChevronLeft: ArrowLeft01Icon,
  ChevronRight: ArrowRight01Icon,
  ChevronUp: ArrowUp01Icon,
  ExternalLink: LinkSquare02Icon,
  Folder: FolderIcon,
  FolderOpen: Folder02Icon,
  GitMerge: GitMergeIcon,
  GitCommit: GitCommitIcon,
  GitPullRequest: GitPullRequestIcon,
  GitPullRequestArrow,
  GitPullRequestClosed: GitPullRequestClosedIcon,
  GitPullRequestDraft: GitPullRequestDraftIcon,
  Layers: Layers01Icon,
  Columns: LayoutTwoColumnIcon,
  Code: SourceCodeIcon,
  Eye: ViewIcon,
  Loading: Loading03Icon,
  MessageSquare: BubbleChatIcon,
  MoreHorizontal: MoreHorizontalIcon,
  PanelLeft: SidebarLeftIcon,
  Trash2: Delete02Icon,
  X: Cancel01Icon,
} as const satisfies Record<string, IconSvgElement>;

export type IconName = keyof typeof icons;

export interface IconProps {
  name: IconName;
  className?: string;
  style?: CSSProperties;
  "aria-hidden"?: boolean | "true" | "false";
  "aria-label"?: string;
}

export function Icon({ name, ...props }: IconProps) {
  return (
    <HugeiconsIcon
      icon={icons[name]}
      aria-hidden={props["aria-label"] ? undefined : true}
      {...props}
    />
  );
}
