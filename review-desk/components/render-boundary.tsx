import { Component, type ErrorInfo, type ReactNode } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { queryClient, reviewKey } from "../lib/query-client";
import { Button } from "./ui/button";

type Props = { reviewId: string | null; file?: boolean; children: ReactNode };

class Boundary extends Component<Props & { report(error: unknown, info: ErrorInfo): void; back(): void }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown, info: ErrorInfo) { this.props.report(error, info); }

  retry = () => {
    const { reviewId, file } = this.props;
    queryClient.removeQueries({
      queryKey: reviewId ? reviewKey(reviewId) : ["reviews"],
      predicate: (query) => !file || ["patch", "contents", "file"].includes(String(query.queryKey[2])),
    });
    this.setState({ failed: false });
  };

  render() {
    if (!this.state.failed) return this.props.children;
    const { reviewId, file, back } = this.props;
    return <div role="alert" className="space-y-3 p-4 text-sm">
      <p>{file ? "Couldn’t display this file. Try another file or retry." : reviewId ? "Couldn’t display this review." : "Couldn’t display the review list."}</p>
      <div className="flex gap-2">
        <Button size="sm" onClick={this.retry}>Retry</Button>
        {reviewId && <Button size="sm" variant="outline" onClick={back}>Back to reviews</Button>}
      </div>
    </div>;
  }
}

export function RenderBoundary(props: Props) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const report = (error: unknown, info: ErrorInfo) => {
    console.error("Review Desk render failed", error, info.componentStack);
    // Only send bundle locations. Exception messages and URLs can include PR content.
    const stack = error instanceof Error ? error.stack ?? "" : "";
    const frames = stack.match(/[\w.-]+\.js:\d+:\d+/g)?.slice(0, 8) ?? [];
    void rpc.call("render_failure", {
      view: props.file ? "file" : props.reviewId ? "review" : "list",
      kind: error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : error instanceof SyntaxError ? "SyntaxError" : "Error",
      frames,
    }).catch(() => undefined);
  };
  return <Boundary {...props} report={report} back={() => navigate.toPluginPanel("reviews")} />;
}
