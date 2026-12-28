import { expect, it } from "vitest";
import { captureFeedback, clearWorkspaceToasts, NO_TOASTS, showToast } from "./toastSlots";

const capture = { tone: "failure", title: "Paper bags", workspaceId: "shop" } as const;
const undo = {
  tone: "success",
  title: "Added Stock",
  holdsUndo: true,
  workspaceId: "shop",
} as const;
const done = { tone: "success", title: "Done", holdsUndo: true } as const;

it("keeps Undo visible over a capture and clears both on a home switch", () => {
  const shown = showToast(NO_TOASTS, undo);
  const queued = showToast(shown, capture);
  expect(queued).toEqual({ shown: undo, waiting: capture });
  expect(clearWorkspaceToasts(queued)).toEqual(NO_TOASTS);
  expect(clearWorkspaceToasts(showToast(NO_TOASTS, capture))).toEqual(NO_TOASTS);
});

it("keeps account-wide notices when switching homes", () => {
  expect(clearWorkspaceToasts({ shown: done, waiting: capture })).toEqual({
    shown: done,
    waiting: null,
  });
  const notice = { tone: "failure", title: "Unable to connect" } as const;
  expect(clearWorkspaceToasts({ shown: undo, waiting: notice })).toEqual({
    shown: notice,
    waiting: null,
  });
});

it("keeps an unread refusal in Notices even when the owner has switched homes", () => {
  const event = {
    workspaceId: "shop",
    seq: 1,
    kind: "refused",
    title: "Paper bags",
    reason: "Incoming is occupied.",
  } as const;
  const list = {
    status: "ready",
    workspaces: [{ workspaceId: "shop", name: "Print fair", canOpen: true, showOnPhone: true }],
    pending: new Set<string>(),
    problem: null,
  } as const;
  for (const current of ["shop", "other", null]) {
    const { notice, toast } = captureFeedback(event, current, list);
    expect(notice).toMatchObject({ read: false, folder: "Print fair", failed: true });
    expect(notice?.body).toContain("Incoming is occupied.");
    expect(notice?.body).toContain("All work");
    if (current === "shop")
      expect(toast).toMatchObject({ workspaceId: "shop", tone: "failure", body: notice?.body });
    else expect(toast).toBeUndefined();
  }
  const home = { workspaceId: "shop", seq: 1 } as const;
  const saved = { title: "Paper bags", path: "Incoming/bags.md", objectId: "o-1" } as const;
  expect(captureFeedback({ ...home, kind: "queued" }, "other", list).toast?.title).toBe(
    "Waiting to send to Incoming in Print fair",
  );
  // Being online isn't enough for a photo its server may not take.
  for (const current of ["shop", "other"]) {
    const body = (forPhotos: boolean) =>
      captureFeedback({ ...home, kind: "queued", forPhotos }, current, list).toast?.body;
    expect(body(true)).toContain("server says it can take them");
    expect(body(false)).toContain("back online");
  }
  const elsewhere = captureFeedback({ ...home, kind: "saved", ...saved }, "other", list, () => {});
  expect(elsewhere.toast).toMatchObject({
    title: "Paper bags",
    body: "Saved to Incoming in Print fair",
  });
  expect(elsewhere.toast?.action).toBeUndefined();
  for (const kept of [{ kind: "queued" }, { kind: "saved", ...saved }] as const) {
    expect(captureFeedback({ ...home, ...kept }, "shop", list).toast?.tone).toBe("success");
  }
});

it("shows what a capture saved, and opens it where the server put it", () => {
  const list = { status: "loading" } as const;
  const opened: string[] = [];
  const saved = {
    workspaceId: "shop",
    seq: 2,
    kind: "saved",
    title: "Paper bags",
    path: "Incoming/bags.md",
    objectId: "o-1",
  } as const;
  const { toast } = captureFeedback(saved, "shop", list, ({ path }) => opened.push(path));
  expect(toast).toMatchObject({ title: "Paper bags", body: "Saved to Incoming", landed: true });
  toast?.action?.onPress?.();
  expect(opened).toEqual(["Incoming/bags.md"]);
  // A capture still on this phone hasn't landed anywhere.
  const queued = captureFeedback(
    { workspaceId: "shop", seq: 3, kind: "queued" },
    "shop",
    list,
    () => undefined,
  ).toast;
  expect(queued?.landed).toBeUndefined();
  expect(queued?.action).toBeUndefined();
});

it("distinguishes a placed page from a save whose placement is uncertain", () => {
  const saved = {
    workspaceId: "shop",
    seq: 3,
    kind: "saved",
    title: "Booth",
    path: "Incoming/booth.md",
    objectId: "page",
  } as const;
  const list = { status: "loading" } as const;
  const placed = { ...saved, canvas: { title: "Fair", placed: true } };
  const queued = { workspaceId: "shop", seq: 2, kind: "queued", canvasTitle: "Fair" } as const;
  expect(captureFeedback(queued, "shop", list).toast).toMatchObject({
    title: "Waiting to add to Fair and Incoming",
  });
  expect(captureFeedback(placed, "shop", list).toast).toMatchObject({
    tone: "success",
    body: "Added to Fair and saved to Incoming",
  });
  const uncertain = { ...saved, canvas: { title: "Fair", placed: false } };
  const open = () => {};
  const here = captureFeedback(uncertain, "shop", list, open);
  expect(here.toast).toMatchObject({ tone: "failure", action: { label: "Open" } });
  expect(here.notice?.body).toContain("Saved to Incoming");
  expect(here.notice?.body).toContain("Fair");
  const away = captureFeedback(uncertain, "other", list, open);
  expect(away.toast).toBeUndefined();
  expect(away.notice?.failed).toBe(true);
});
