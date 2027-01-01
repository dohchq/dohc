import type { Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import { ClipboardList } from "lucide-react";
import { lazy, Suspense, useContext, useState } from "react";
import { WidgetMenuItems } from "../canvas/WidgetSettings";
import { useExtraTools } from "../extraTools";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import type { BodySequenceModules } from "./collaborationExtensions";
import { CopyProject } from "./copyForProject";
import { hasFormattableSelection } from "./selectionFormat";

const CopyForDialog = lazy(() => import("./CopyForDialog"));

export function useCopyFor(
  editor: Editor | null,
  extensions: BodySequenceModules | null,
  workspaceId: string,
  path: string,
  objectId?: string | null,
) {
  const project = useContext(CopyProject);
  const visible = useContext(CanvasVisible);
  const extra = useExtraTools();
  const [request, setRequest] = useState<{ key: string; editor: Editor; state: EditorState }>();
  if (
    // Turning Extra tools off leaves an open dialog to finish.
    (!extra && !request) ||
    !visible ||
    project?.workspaceId !== workspaceId ||
    project.path !== path ||
    !objectId ||
    !editor ||
    !extensions
  ) {
    if (request) setRequest(undefined);
    return null;
  }
  const key = JSON.stringify([
    workspaceId,
    project.folder,
    project.room,
    project.reference,
    project.epoch,
    path,
    objectId,
  ]);
  if (request && (request.key !== key || request.editor !== editor)) setRequest(undefined);

  const open = () => {
    if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return;
    const state = editor.state;
    setRequest({ key, editor, state });
    // The dialog owns the frozen selection now. Retire the floating toolbar
    // before focus returns so it cannot cover the next passage.
    if (hasFormattableSelection(state.selection))
      editor.commands.setTextSelection(state.selection.to);
  };
  return {
    open,
    controls: (
      <>
        <WidgetMenuItems
          order={-1}
          entries={[
            {
              id: "copy-for",
              label: "Copy for…",
              title: "Review copies and prepare corrections",
              icon: <ClipboardList size={15} aria-hidden />,
              onSelect: open,
            },
          ]}
        />
        {request?.key === key && request.editor === editor && (
          <Suspense fallback={null}>
            <CopyForDialog
              key={key}
              note={{ ...project, objectId }}
              editor={editor}
              state={request.state}
              positions={extensions.editor}
              close={() => setRequest(undefined)}
            />
          </Suspense>
        )}
      </>
    ),
  };
}
