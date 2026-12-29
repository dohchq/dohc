// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { ServerError } from "../server/client";
import { useServerList } from "./useServerList";

it("shows a retry in progress after a failed load and keeps existing rows on refresh", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const signIn = { isCurrent: () => true } as SignIn;
  let respond!: (value: string[]) => void;
  const read = vi
    .fn(
      () =>
        new Promise<string[]>((resolve) => {
          respond = resolve;
        }),
    )
    .mockRejectedValueOnce(new ServerError("offline"));
  let list!: ReturnType<typeof useServerList<string[]>>;
  function List() {
    list = useServerList(signIn, read);
    return null;
  }
  try {
    await act(async () => root.render(createElement(List)));
    expect(list.load.status).toBe("failed");
    await act(async () => list.reload());
    expect(list.load.status).toBe("loading");
    await act(async () => respond(["one"]));
    await act(async () => list.reload());
    expect(list.load).toMatchObject({ status: "ready", value: ["one"] });
    await act(async () => respond(["two"]));
    expect(list.load).toMatchObject({ status: "ready", value: ["two"] });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
