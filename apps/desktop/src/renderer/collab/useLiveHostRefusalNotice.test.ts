// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { SharedDocumentOpenState } from "../../ipc/sharedDocumentOpenState";
import { editingStopped } from "../readOnlyReasons";
import { reportLiveHostRefusal } from "../shell/useDocumentSaveNotices";
import { useLiveHostRefusalNotice } from "./useLiveHostRefusalNotice";

vi.mock("../shell/useDocumentSaveNotices", () => ({ reportLiveHostRefusal: vi.fn() }));

const HOST_FULL: SharedDocumentOpenState = {
  state: "failed",
  message: "The server is editing too many pages right now.",
  reason: "The server is editing too many pages right now.",
};
const DROPPED = editingStopped({
  readOnlyWhileEditing: true,
  readOnlyCause: "reconnecting",
  permanentFailureWhileEditing: false,
});

type Props = { refusal: SharedDocumentOpenState | null; available: boolean };

it("toasts a drop after the page opened, though an earlier open was refused", () => {
  const { rerender } = renderHook(
    (props: Props) =>
      useLiveHostRefusalNotice({ workspaceId: "ws-1", path: "a.md", retry: vi.fn(), ...props }),
    { initialProps: { refusal: HOST_FULL, available: false } as Props },
  );
  const last = () => vi.mocked(reportLiveHostRefusal).mock.lastCall;
  expect(last()?.[2]).toMatchObject({ quiet: false });
  rerender({ refusal: { ...HOST_FULL }, available: false });
  expect(last()?.[2]).toMatchObject({ quiet: true });
  rerender({ refusal: null, available: true });
  expect(last()?.[2]).toBeNull();
  rerender({ refusal: DROPPED, available: true });
  expect(last()?.[2]).toMatchObject({ reason: DROPPED!.reason, quiet: false });
});
