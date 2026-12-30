// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { WorkspaceCollections } from "./collectionStore";
import type { KeptChange } from "./keptChanges";
import { NewRecordSheet } from "./NewRecordSheet";

const modal = vi.hoisted(() => vi.fn(() => null));
vi.mock("../home/FileNameSheet", () => ({ SheetModal: modal }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: object) => styles },
  ScrollView: "div",
  Text: "span",
  View: "div",
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAvoidingView: "div" }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../haptics", () => ({ haptics: {} }));
vi.mock("./FieldInput", () => ({
  FieldInput: () => null,
  useAttachmentUpload: () => ({ uploadingField: null, errors: {}, reset: () => {} }),
}));
vi.mock("./KeptChangeLine", () => ({ addRecord: vi.fn() }));
vi.mock("./RelationPicker", () => ({ RelationPicker: () => null }));

it("allows Back and Cancel after OK fails locally without enabling another create", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const form = { id: "one", datasetId: "trip", tableId: "items", history: undefined };
  const render = async (why: KeptChange["why"]) => {
    await act(async () =>
      root.render(
        createElement(NewRecordSheet, {
          open: true,
          form,
          table: {
            tableId: "items",
            name: "Items",
            primaryFieldId: null,
            canRead: true,
            canCreate: true,
            canDelete: false,
            fields: [],
            createFields: [
              { fieldId: "item", name: "Item", type: "text", required: false, options: [] },
            ],
          },
          collections: {} as WorkspaceCollections,
          kept: {
            id: form.id,
            state: "saved",
            why,
            check: false,
            atRisk: false,
            waiting: false,
            refusal: null,
            change: {
              kind: "create",
              names: { list: "Trip", table: "Items", fields: [] },
              request: {
                ...form,
                idempotencyKey: "key",
                revision: 1,
                revisionSha256: "a".repeat(64),
                values: { item: "Lunch" },
              },
            },
          },
          renderKept: () => null,
          onClose: vi.fn(),
          onCreated: vi.fn(),
          onAgreed: vi.fn(),
        }),
      ),
    );
    return modal.mock.calls.at(-1);
  };
  try {
    expect((await render(null))?.at(0)).toMatchObject({
      closeDisabled: true,
      actionDisabled: true,
    });
    expect((await render({ kind: "notDiscarded" }))?.at(0)).toMatchObject({
      closeDisabled: false,
      actionDisabled: true,
      dirty: false,
    });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
