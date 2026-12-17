import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { UploadProvider, useStartUpload } from "./UploadProvider";

const data = { workspaceId: "A", instance: 1, joined: false, isOpen: () => true };
const signIn = { isCurrent: () => true };
const original = { data, signIn, canEditFiles: true };
const live = { current: original };
const pick = vi.fn(async () => ({ ok: false, reason: "canceled" }));

vi.mock("../account/AccountProvider", () => ({ useAccountStores: () => original }));
vi.mock("../chats/Workspaces", () => ({
  useWorkspaces: () => ({ current: { fileWritesAvailable: true } }),
}));
vi.mock("../useLatest", () => ({ useLatest: () => live }));
vi.mock("../notices/Toast", () => ({ useShowToast: () => vi.fn() }));
vi.mock("../workspace/useView", () => ({ useFailureNotice: vi.fn() }));
vi.mock("../server/binaryFiles", () => ({
  MAX_WORKSPACE_UPLOAD_BYTES: 1024,
  pickDocument: () => pick(),
  sanitizeUploadFileName: (name: string) => name,
}));

it("a menu opened in A cannot start the picker for a different store or sign-in", () => {
  const actions: (() => void)[] = [];
  function Menu() {
    actions.push(useStartUpload());
    return null;
  }
  renderToStaticMarkup(createElement(UploadProvider, null, createElement(Menu)));
  const upload = actions[0]!;
  live.current = { ...original, data: { ...data, workspaceId: "B", instance: 2 } };
  upload();
  live.current = { ...original, signIn: { ...signIn } };
  upload();
  live.current = { ...original, canEditFiles: false };
  upload();
  expect(pick).not.toHaveBeenCalled();
  live.current = original;
  upload();
  expect(pick).toHaveBeenCalledOnce();
});
