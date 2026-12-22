import { confirmWords } from "@dohc/interface-words/confirmations";
import { canvasWords as words } from "@dohc/interface-words/workspace";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useRef, useState } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { useShowToast } from "../notices/Toast";
import { useLatest } from "../useLatest";
import { useFailureReport } from "../workspace/useView";
import { additions, place, type Choice } from "./arrangement";
import { shownCards, type CanvasCard } from "./connected/model";
import {
  changeWidget,
  matches,
  unchanged,
  type ReadyCanvas,
  type Target,
} from "./connected/widget";

export function useAddWidget(
  canvas: ReadyCanvas | null,
  allowed: boolean,
  picker: Target | null,
  close: (sheet: null) => void,
  loadingId: string | null,
) {
  const { data, signIn, apps } = useAccountStores();
  const show = useShowToast();
  const { report, clear } = useFailureReport();
  const latest = useLatest({ canvas, allowed, picker, loadingId });
  const notice = "canvas-widget-" + data?.instance;
  // A fast save can dismiss the sheet between taps of one double tap.
  const ignoreUntil = useRef(0);
  const [saving, setSaving] = useState(false);
  const busy = useRef<Target | null>(null);
  const undo = useRef<{ target: Target; original: CanvasCard } | null>(null);
  const [toastHeight, setToastHeight] = useState(0);
  const [added, setAdded] = useState<string | null>(null);
  useLayoutEffect(
    () => () => {
      busy.current = null;
      undo.current = null;
      clear(notice);
    },
    [data, signIn, clear, notice],
  );
  useLayoutEffect(() => {
    if (picker && (!allowed || (loadingId !== picker.id && !matches(picker, canvas)))) close(null);
    const held = undo.current;
    if (
      held &&
      (!allowed ||
        (loadingId !== held.target.id &&
          (!matches(held.target, canvas) || !unchanged(canvas, held.original))))
    ) {
      undo.current = null;
      clear(notice);
    }
  }, [allowed, picker, canvas, clear, close, notice, loadingId]);

  async function save(target: Target, choice: Choice, title: string, before?: CanvasCard) {
    const current = latest.current;
    if (
      !data?.isOpen() ||
      !signIn?.isCurrent() ||
      busy.current ||
      !current.allowed ||
      (before ? undo.current?.target : current.picker) !== target ||
      (!matches(target, current.canvas) && !(before && current.loadingId === target.id))
    )
      return;
    busy.current = target;
    if (!before) ignoreUntil.current = performance.now() + 300;
    setSaving(true);
    undo.current = null;
    clear(notice);
    close(null);
    const id = before?.id ?? randomUUID();
    const name = "name" in choice.display ? choice.display.name : words.room;
    const result = await changeWidget(
      data,
      signIn,
      {
        ...target,
        requestId: randomUUID(),
        ...(before
          ? { changes: [{ before, to: null }] }
          : {
              changes: [],
              additions: additions([place(shownCards(current.canvas!.layout), choice, id)]),
            }),
      },
      () => busy.current === target && latest.current.allowed,
    );
    if (busy.current !== target) return;
    busy.current = null;
    setSaving(false);
    if (result.status === "closed" || !data.isOpen() || !signIn.isCurrent()) return;
    if (result.status === "refused" || result.status === "unconfirmed") {
      if (!before && choice.source.kind === "app") void apps?.refresh();
      report(
        notice,
        before
          ? words.undoUnconfirmed
          : result.status === "refused"
            ? words.addRefused(name)
            : words.checkPlacement,
        undefined,
      );
      return;
    }
    haptics.tick();
    if (result.status !== "added") {
      show({ id: notice, tone: "success", title: words.widgetRemoved(name, title) });
      return;
    }
    setAdded(id);
    const original =
      latest.current.allowed &&
      (latest.current.loadingId === target.id || matches(target, latest.current.canvas))
        ? result.original
        : undefined;
    if (original) undo.current = { target, original };
    show({
      id: notice,
      tone: "success",
      title: words.widgetAdded(name, title),
      onHeight: setToastHeight,
      workspaceId: data.workspaceId,
      ...(original
        ? {
            holdsUndo: true,
            action: {
              label: confirmWords.undo,
              onPress: () => void save(target, choice, title, original),
            },
          }
        : { body: words.checkWidget }),
    });
  }

  return {
    saving,
    beginCreation() {
      if (busy.current) return false;
      undo.current = null;
      clear(notice);
      close(null);
      return true;
    },
    captureRepeat: () => performance.now() < ignoreUntil.current,
    added,
    toastHeight,
    add(choice: Choice) {
      if (picker && canvas) void save(picker, choice, canvas.layout.title);
    },
  };
}
