import { useCanvasSession } from "../CanvasSession";
import { canvasWords } from "@dohc/interface-words/workspace";
import { useRouter } from "expo-router";
import { useLayoutEffect, useMemo, useReducer } from "react";
import { Platform } from "react-native";
import { useAccountStores } from "../../account/AccountProvider";
import { useVisible } from "../../conversation/useVisible";
import { views } from "../../server/workspaceData";
import { useExpectSketch } from "../../sketches/useExpectSketch";
import { useFailureReport, useFeed, useView } from "../../workspace/useView";
import { canvasSources, type Canvas, type Source } from "./sources";

const inactive = {
  target: (_ref: string): ReturnType<ReturnType<typeof canvasSources>["target"]> => null,
  source: (_id: string): Source => ({ kind: "unavailable" }),
  open: (_id: string) => {},
  refresh: () => {},
};
/**
 * Pass null unless an owner canvas is drawn. Keep the input stable while the same layout is drawn. Behind an alert or
 * another screen it asks the server nothing, and its widgets keep the names they last had.
 */
export function useCanvasSources(
  canvas: Canvas | null,
  setSheet: (value: null) => void,
): typeof inactive {
  const { data, signIn, apps, collections } = useAccountStores();
  const { push } = useRouter();
  const { openList } = useCanvasSession();
  const visible = useVisible();
  const { report, clear } = useFailureReport();
  const reach = useFeed().state.reach;
  const files = useView(visible && canvas ? views.files : null).state.value;
  const [, changed] = useReducer((n) => n + 1, 0);
  const actions = useMemo(() => {
    if (!data || !signIn || !canvas) return null;
    const lists = collections?.workspaceId === canvas.workspaceId;
    return canvasSources(
      canvas,
      {
        data,
        signIn,
        apps,
        lists,
        openList,
        documentCollections: () => data.state(views.documentCollections).value,
        push,
        android: Platform.OS === "android",
        closeLibrary: () => setSheet(null),
        loadBrowser: () => {
          clear("canvas-browser");
          return import("expo-web-browser");
        },
        browserFailure: (retry) =>
          report("canvas-browser", canvasWords.browserFailed, undefined, retry),
        openFailed: (name, retry) =>
          report("canvas-browser", canvasWords.widgetFailed(name), undefined, retry),
      },
      changed,
    );
  }, [data, signIn, canvas, apps, collections, openList, push, clear, report, setSheet]);
  useLayoutEffect(() => () => clear("canvas-browser"), [actions, clear]);
  useLayoutEffect(() => (visible ? actions?.start() : undefined), [actions, visible]);
  useLayoutEffect(() => {
    if (visible) void actions?.refresh();
  }, [actions, visible, files, reach]);
  // Read only for a canvas that shows one: its cards draw again with the names.
  useView(actions?.placesDocumentCollection() ? views.documentCollections : null);
  useExpectSketch(actions?.placesSketch() ?? false);
  return actions ?? inactive;
}
