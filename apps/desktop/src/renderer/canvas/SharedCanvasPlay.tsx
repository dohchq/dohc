import { validateSceneElements } from "@dohc/excalidraw-scene";
import { inkScene } from "@dohc/excalidraw-scene/canvas";
import { inkPath } from "@dohc/workspace-contracts/canvas";
import { useMemo, type ComponentProps } from "react";
import { bridge } from "../bridge";
import { parseExcalidrawDocument } from "../excalidrawDocument";
import { dialogPanel, Overlay } from "../Overlay";
import { SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { CanvasPlay } from "./CanvasPlay";
import { playEdges } from "./canvasPlayModel";

type Props = Pick<
  ComponentProps<typeof CanvasPlay>,
  "ctx" | "placements" | "stage" | "position" | "active" | "focus" | "title" | "close"
> & {
  workspaceId: string;
  folder: string;
  drawing: boolean;
};

// Read the received file once per visit. Only the owner opens a live drawing.
// Wait for its arrows before choosing the first stop, even on a slow disk.
export function SharedCanvasPlay({ workspaceId, folder, drawing, ...play }: Props) {
  const { placements, close } = play;
  const scene = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-play:${folder}:${drawing}`,
    manual: !drawing,
    load: async (signal) => {
      const file = await bridge().readWorkspaceText({ workspaceId, relativePath: inkPath(folder) });
      signal.throwIfAborted();
      if (file.truncated || file.notUtf8) return [];
      // Only arrows and their labels belong to the route. Leave pictures
      // and freehand strokes out of the geometry pass.
      return validateSceneElements(parseExcalidrawDocument(file.text).elements).filter(
        (element) => element.type === "arrow" || element.type === "text",
      );
    },
  });
  const snapshots = scene.value;
  const edges = useMemo(() => {
    if (!drawing || !snapshots?.length) return [];
    const ids = new Set(placements.map((p) => p.id));
    return playEdges(inkScene(snapshots, placements, folder), snapshots).filter(
      ({ from, to }) => ids.has(from) && ids.has(to),
    );
  }, [drawing, snapshots, placements, folder]);

  if (drawing && !snapshots && !scene.error)
    return (
      <Overlay onClose={close} panelProps={dialogPanel("Opening Play")}>
        <div className="dohc-elevated flex items-center gap-4 rounded-xl border border-line bg-panel p-4">
          <span role="status">Reading the shared drawing…</span>
          <SecondaryButton size="compact" onClick={close}>
            Cancel
          </SecondaryButton>
        </div>
      </Overlay>
    );
  return <CanvasPlay {...play} received edges={edges} />;
}
