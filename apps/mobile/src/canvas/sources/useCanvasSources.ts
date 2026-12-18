import { collectionWords } from "@dohc/interface-words/collections";
import { canvasWords } from "@dohc/interface-words/workspace";
import { useRouter } from "expo-router";
import { useLayoutEffect, useMemo, useReducer } from "react";
import { Platform } from "react-native";
import { useAccountStores } from "../../account/AccountProvider";
import { confirm } from "../../confirm";
import { useVisible } from "../../conversation/useVisible";
import { views } from "../../server/workspaceData";
import { useFailureReport, useFeed, useView } from "../../workspace/useView";
import { canvasSources, type Canvas, type Source } from "./sources";

const inactive = {
  target: (_ref: string): ReturnType<ReturnType<typeof canvasSources>["target"]> => null,
  source: (_id: string): Source => ({ kind: "unavailable" }),
  open: (_id: string) => {},
  refresh: () => {},
};
const confirmFilters = () =>
  confirm({ title: collectionWords.widgetFilters, confirm: collectionWords.openWithoutFilters });

/** Pass null unless the connected owner canvas is ready. Keep the input stable while the same layout is visible. */
export function useCanvasSources(
  canvas: Canvas | null,
  setSheet: (value: null) => void,
): typeof inactive {
  const { data, signIn, apps, collections } = useAccountStores();
  const { push } = useRouter();
  const visible = useVisible();
  const { report, clear } = useFailureReport();
  const reach = useFeed().state.reach;
  const files = useView(visible && canvas ? views.files : null).state.value;
  const [, changed] = useReducer((n) => n + 1, 0);
  const actions = useMemo(() => {
    if (!visible || !data || !signIn || !canvas) return null;
    const lists = collections?.workspaceId === canvas.workspaceId;
    return canvasSources(
      canvas,
      {
        data,
        signIn,
        apps,
        lists,
        confirmFilters,
        push,
        android: Platform.OS === "android",
        closeLibrary: () => setSheet(null),
        loadBrowser: () => {
          clear("canvas-browser");
          return import("expo-web-browser");
        },
        browserFailure: (retry) =>
          report("canvas-browser", canvasWords.browserFailed, undefined, retry),
      },
      changed,
    );
  }, [visible, data, signIn, canvas, apps, collections, push, clear, report, setSheet]);
  useLayoutEffect(() => () => clear("canvas-browser"), [actions, clear]);
  useLayoutEffect(() => actions?.start(), [actions]);
  useLayoutEffect(() => {
    void actions?.refresh();
  }, [actions, files, reach]);
  return actions ?? inactive;
}
