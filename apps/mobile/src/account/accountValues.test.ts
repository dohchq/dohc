import { describe, expect, it } from "vitest";
import { keepFields } from "./accountValues";

// A context consumer renders again exactly when its context's value is a different object (React compares with
// Object.is). These tests follow AccountProvider's split: what a screen that reads only stores sees, against what it
// saw when one context held the stores and the account's state together.
const account = { name: "account" };
const outbox = { name: "outbox" };
const signIn = { userId: "u1" };
const list = { name: "list" };
const data = { workspaceId: "w1" };
const apps = { name: "apps" };

const loading = { status: "loading" };
const signedIn = { status: "signed-in", signIn };
const listLoading = { status: "loading" };
const savedList = { status: "ready", workspaces: [{ workspaceId: "w1" }] };
const serverList = { status: "ready", workspaces: [{ workspaceId: "w1" }] };

// AccountProvider's renders across a cold start: the saved sign-in loads, the saved list shows, the workspace is
// chosen and then opens, the server's list arrives, and a Sign out's delete state settles.
const coldStart = [
  { stores: { account, outbox, signIn: null, list: null, data: null, apps: null }, state: loading },
  { stores: { account, outbox, signIn, list, data: null, apps: null }, state: signedIn },
  { stores: { account, outbox, signIn, list, data: null, apps: null }, workspaces: savedList },
  {
    stores: { account, outbox, signIn, list, data: null, apps: null },
    current: "w1",
    choosing: true,
  },
  { stores: { account, outbox, signIn, list, data, apps }, current: "w1", choosing: false },
  { stores: { account, outbox, signIn, list, data, apps }, workspaces: serverList },
  { stores: { account, outbox, signIn, list, data, apps }, deletion: "none" },
] as const;

function replay() {
  const keepStores = keepFields<Record<string, unknown>>();
  const keepStatus = keepFields<Record<string, unknown>>();
  const keepTogether = keepFields<Record<string, unknown>>();
  let status: Record<string, unknown> = {
    state: loading,
    workspaces: listLoading,
    currentWorkspaceId: null,
    choosingWorkspace: false,
    deletion: "none",
  };
  const seen = {
    stores: new Set<object>(),
    status: new Set<object>(),
    together: new Set<object>(),
  };
  for (const step of coldStart) {
    status = {
      ...status,
      ...("state" in step ? { state: step.state } : {}),
      ...("workspaces" in step ? { workspaces: step.workspaces } : {}),
      ...("current" in step ? { currentWorkspaceId: step.current } : {}),
      ...("choosing" in step ? { choosingWorkspace: step.choosing } : {}),
      ...("deletion" in step ? { deletion: step.deletion } : {}),
    };
    seen.stores.add(keepStores({ ...step.stores }));
    seen.status.add(keepStatus({ ...status }));
    seen.together.add(keepTogether({ ...step.stores, ...status }));
  }
  return { stores: seen.stores.size, status: seen.status.size, together: seen.together.size };
}

describe("the account's split contexts", () => {
  it("keep a store-only screen still while only the account's state changes", () => {
    const keep = keepFields<Record<string, unknown>>();
    const first = keep({ account, outbox, data });
    expect(keep({ account, outbox, data })).toBe(first);
    const opened = keep({ account, outbox, data: { workspaceId: "w2" } });
    expect(opened).not.toBe(first);
    expect(keep({ account, outbox, data: opened.data })).toBe(opened);
  });

  it("render a store-only screen 3 times across a cold start, where one context rendered it 6 times", () => {
    expect(replay()).toEqual({ stores: 3, status: 6, together: 6 });
  });

  it("change when a field is added or dropped, even one that is undefined", () => {
    const keep = keepFields<Record<string, unknown>>();
    const first = keep({ a: 1, b: undefined });
    expect(keep({ a: 1 })).not.toBe(first);
  });
});
