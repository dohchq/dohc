import { collectionWords } from "@dohc/interface-words/collections";
import { useRouter } from "expo-router";
import { useLayoutEffect, useMemo, useReducer } from "react";
import { useAccountStores } from "../../account/AccountProvider";
import { confirm } from "../../confirm";
import { useVisible } from "../../conversation/useVisible";
import { views } from "../../server/workspaceData";
import { useFeed, useView } from "../../workspace/useView";
import { canvasSources, type Canvas, type Source } from "./sources";

const inactive = {
  source: (_id: string): Source => ({ kind: "unavailable" }),
  open: (_id: string) => {},
  refresh: () => {},
};
const confirmFilters = () =>
  confirm({ title: collectionWords.widgetFilters, confirm: collectionWords.openWithoutFilters });

/** Pass null unless the connected owner canvas is ready. Keep the input stable while the same layout is visible. */
export function useCanvasSources(canvas: Canvas | null): typeof inactive {
  const { data, signIn, apps, collections } = useAccountStores();
  const { push } = useRouter();
  const visible = useVisible();
  const reach = useFeed().state.reach;
  const files = useView(visible && canvas ? views.files : null).state.value;
  const [, changed] = useReducer((n) => n + 1, 0);
  const actions = useMemo(() => {
    if (!visible || !data || !signIn || !canvas) return null;
    const lists = collections?.workspaceId === canvas.workspaceId;
    return canvasSources(canvas, { data, signIn, apps, lists, confirmFilters, push }, changed);
  }, [visible, data, signIn, canvas, apps, collections, push]);
  useLayoutEffect(() => actions?.start(), [actions]);
  useLayoutEffect(() => {
    void actions?.refresh();
  }, [actions, files, reach]);
  return actions ?? inactive;
}
