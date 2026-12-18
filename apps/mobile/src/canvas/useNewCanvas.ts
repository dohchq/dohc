import { canvasWords as words } from "@dohc/interface-words/workspace";
import { starterTitle, type CreateCanvas } from "@dohc/workspace-contracts/canvas";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useRef, useState } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { useLatest } from "../useLatest";
import { useFailureReport } from "../workspace/useView";
import type { ConnectedCanvas } from "./connected";
import { canvasCreation } from "./connected/create";

export function useNewCanvas(
  allowed: boolean,
  entries: readonly ConnectedCanvas[],
  setSheet: (sheet: null) => void,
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
        !signIn.isCurrent()
      )
        return;
      busy.current = true;
      clear(notice);
      setSaving(true);
      setSheet(null);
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

  return {
    saving,
    start() {
      if (busy.current) return;
      const previous = pending.current;
      if (previous && !entries.some((entry) => entry.id === previous.requestId)) {
        void previous.run();
        return;
      }
      const titles = entries.flatMap((entry) =>
        entry.status === "ready"
          ? [entry.layout.title]
          : entry.status === "unfinished"
            ? [entry.title]
            : [],
      );
      save({ requestId: randomUUID(), title: starterTitle(titles), autoTitle: "available" });
    },
    finish({ id, title, autoTitle }: Extract<ConnectedCanvas, { status: "unfinished" }>) {
      save({ requestId: id, title, autoTitle });
    },
  };
}
