import { describe, expect, it } from "vitest";
import { detectCsvBound } from "./csvBound";
import { detectAgentAddressed, type AddressedAgentFacts } from "./agentAddressed";
import { observeFolderAppOffers, readFolderAppOffer } from "./folderApp";
const candidate = { id: "agent:default", kind: "agent" as const, handle: "agent", label: "Agent" };
const facts: AddressedAgentFacts = {
  workspaceId: "one",
  agentId: candidate.id,
  presentation: { group: "", hue: null, self: true },
  runActive: false,
  paused: false,
  liveRun: false,
  reach: "C:\\work",
};

describe("CSV preview offer", () => {
  it("excludes incomplete reads, received shares, datasets, non-CSV and invalid counts", () => {
    const base = {
      path: "data.csv",
      totalRows: 1000,
      source: "workspace-file" as const,
      complete: true,
    };
    for (const override of [
      { complete: false },
      { source: "received-share" as const },
      { source: "dataset" as const },
      { path: "data.tsv" },
      { path: "shared-with-me/team/data.csv" },
      { path: "../data.csv" },
      { totalRows: NaN },
    ]) {
      expect(detectCsvBound({ workspaceId: "one", ...base, ...override })).toBeNull();
    }
  });
});
describe("agent pick offer", () => {
  it("requires a roster pick of the agent the facts describe", () => {
    expect(detectAgentAddressed("one", null, facts)).toBeNull(); // Typed @agent has no pick.
    expect(detectAgentAddressed("one", { ...candidate, kind: "user" }, facts)).toBeNull();
    expect(detectAgentAddressed("one", candidate, { ...facts, agentId: "other" })).toBeNull();
    expect(detectAgentAddressed("one", candidate, null)).toBeNull();
    expect(detectAgentAddressed("one", candidate, facts)).toMatchObject({
      agent: candidate,
      state: "runs",
      working: false,
      reach: "C:\\work",
    });
  });
});
describe("workspace response guard", () => {
  it("drops a delayed answer after A -> B -> A and a newer request", async () => {
    let token = { workspaceId: "one", generation: 1 };
    let release!: (value: {
      workspaceId: string;
      folder: string;
      isApp: boolean;
      run: null;
    }) => void;
    const read = () =>
      new Promise<{ workspaceId: string; folder: string; isApp: boolean; run: null }>((resolve) => {
        release = resolve;
      });
    const response = readFolderAppOffer({ token, currentToken: () => token, folder: "app", read });
    token = { workspaceId: "two", generation: 2 };
    token = { workspaceId: "one", generation: 3 };
    release({ workspaceId: "one", folder: "app", isApp: false, run: null });
    expect(await response).toBeNull();
  });
});

it("rejects agent facts from A after switching the roster to B with the same agent id", () => {
  expect(detectAgentAddressed("two", candidate, facts)).toBeNull();
  expect(detectAgentAddressed("two", candidate, { ...facts, workspaceId: "two" })?.state).toBe(
    "runs",
  );
});

it("ignores answers for folders nobody asked about in the same workspace", () => {
  const token = { workspaceId: "one", generation: 1 };
  let listener!: (answer: {
    workspaceId: string;
    folder: string;
    isApp: boolean;
    run: null;
  }) => void;
  const received: unknown[] = [];
  const dispose = observeFolderAppOffers({
    token,
    currentToken: () => token,
    wants: (folder) => folder === "app",
    subscribe: (callback) => {
      listener = callback;
      return () => {};
    },
    onChanged: (answer) => received.push(answer),
  });
  const answer = { workspaceId: "one", folder: "other", isApp: false, run: null };
  listener(answer);
  listener({ ...answer, folder: "app/nested" });
  expect(received).toEqual([]);
  listener({ ...answer, folder: "app" });
  expect(received).toEqual([{ ...answer, folder: "app" }]);
  dispose();
});
