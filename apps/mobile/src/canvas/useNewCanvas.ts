import { canvasWords as words } from "@dohc/interface-words/workspace";
import type { CreateCanvas } from "@dohc/workspace-contracts/canvas";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { useLatest } from "../useLatest";
import { useFailureReport } from "../workspace/useView";
import { nextCanvasTitle, type ConnectedCanvas, type Inventory } from "./connected/model";
import { canvasCreation } from "./connected/create";

export function useNewCanvas(
  allowed: boolean,
  home: Inventory,
  beginCreation: () => boolean,
  select: (id: string) => void,
) {
  const { data, signIn } = useAccountStores();
  const { report, clear } = useFailureReport();
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const writable = useLatest(allowed);
  const notice = "canvas-create-" + data?.instance;
  const pending = useRef<{ requestId: string; run(): Promise<void> } | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current = null;
      clear(notice);
    },
    [clear, notice, data, signIn],
  );

  function save(input: CreateCanvas) {
    if (!data || !signIn || busy.current || !writable.current) return;
    const { title, requestId } = input;
    const create = canvasCreation(data, signIn, input);
    const run = async () => {
      if (
        pending.current?.run !== run ||
        busy.current ||
        !writable.current ||
        !data.isOpen() ||
        !signIn.isCurrent() ||
        !beginCreation()
      )
        return;
      busy.current = true;
      clear(notice);
      setSaving(true);
      const status = await create();
      if (pending.current?.run !== run) return;
      busy.current = false;
      setSaving(false);
      if (status === "closed" || !writable.current) return;
      if (status === "ready" || status === "occupied") {
        pending.current = null;
        if (status === "occupied") {
          report(notice, words.changed, undefined);
          return;
        }
        select(requestId);
        haptics.tick();
      } else {
        report(
          notice,
          status === "waiting" ? words.openingFailed(title) : words.createFailed(title),
          undefined,
          () => void run(),
        );
      }
    };
    pending.current = { requestId, run };
    void run();
  }

  const { canvases, deleted, status } = home;
  const title = useMemo(
    () => nextCanvasTitle({ canvases, deleted, status }),
    [canvases, deleted, status],
  );
  return {
    saving,
    canStart: allowed && title !== null,
    start() {
      if (busy.current || !title) return;
      const previous = pending.current;
      if (
        previous &&
        !canvases.some((entry) => entry.id === previous.requestId) &&
        !deleted.some((entry) => entry.id === previous.requestId)
      ) {
        void previous.run();
        return;
      }
      save({ requestId: randomUUID(), title, autoTitle: "available" });
    },
    finish({ id, title, autoTitle }: Extract<ConnectedCanvas, { status: "unfinished" }>) {
      save({ requestId: id, title, autoTitle });
    },
  };
}
