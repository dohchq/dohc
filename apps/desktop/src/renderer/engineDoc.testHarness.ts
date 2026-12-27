import type { UseEngineDoc } from "./collab/useEngineDoc";

export function engineDocState(partial: Partial<UseEngineDoc>): UseEngineDoc {
  return {
    available: false,
    opening: false,
    engineMayEdit: true,
    readOnlyReason: null,
    doc: null,
    saveState: { kind: "saved-here" },
    saveError: null,
    readOnlyWhileEditing: false,
    deletedWhileEditing: false,
    ...partial,
  } as UseEngineDoc;
}
