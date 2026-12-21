import { useState } from "react";
import { USE_THIS_COMPUTER } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { useRequestSequence } from "../useRequestSequence";
import type { CanvasContext } from "./types";

export function useKeepTablesHere(ctx: CanvasContext) {
  const requests = useRequestSequence([ctx.workspaceId]);
  const [busy, setBusy] = useState(false);
  async function keep(onKept: () => void) {
    const token = requests.next();
    setBusy(true);
    try {
      const { kept } = await bridge().keepCollectionsHere({ workspaceId: ctx.workspaceId });
      if (kept && requests.isCurrent(token)) onKept();
    } catch (error) {
      if (requests.isCurrent(token))
        ctx.report("Couldn't keep the tables on this computer.", error, () => void keep(onKept));
    } finally {
      if (requests.isCurrent(token)) setBusy(false);
    }
  }
  return { busy, keep };
}

export function KeepTablesHere({ ctx, onKept }: { ctx: CanvasContext; onKept: () => void }) {
  const { busy, keep } = useKeepTablesHere(ctx);
  return (
    <button type="button" disabled={busy} onClick={() => void keep(onKept)}>
      {USE_THIS_COMPUTER}
    </button>
  );
}
