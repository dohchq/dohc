import type { GraphNode } from "../../desktop/src/renderer/workbench/graphData";
import { GraphView } from "../../desktop/src/renderer/workbench/GraphView";
import { graphChatOpenTarget } from "../../desktop/src/renderer/shell/chatOpenTarget";
import type { ChatsNav } from "../../desktop/src/renderer/workbench/ChatsView";
import { getDemoState } from "./demoStore";

export default function DemoGraphView(props: {
  workspaceId: string;
  refreshKey: string;
  onOpenPath: (path: string) => void;
  onShowChats: (nav: ChatsNav | null) => void;
  onError: (message: string, cause?: unknown, retry?: (() => void) | null) => void;
}) {
  const openChatThread = (node: GraphNode) => {
    const target = graphChatOpenTarget(node);
    if (target.surface === "channel") return props.onShowChats(target.nav);
    const path =
      target.surface === "file"
        ? getDemoState().chat.threads.find((thread) => thread.id === target.thread.id)?.path
        : null;
    if (path) props.onOpenPath(path);
    else props.onShowChats(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <GraphView
        workspaceId={props.workspaceId}
        activePath={null}
        refreshKey={props.refreshKey}
        onOpenPath={props.onOpenPath}
        onOpenChatThread={openChatThread}
        chatMentionsAvailable
        onError={props.onError}
        variant="page"
      />
    </div>
  );
}
