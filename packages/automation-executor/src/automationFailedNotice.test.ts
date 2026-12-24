import { describe, expect, it } from "vitest";
import {
  isNoticeBody,
  isNoticeLine,
  isNoticeTarget,
  NOTICE_BODY_MAX_CHARS,
  NOTICE_TITLE_MAX_CHARS,
} from "@dohc/workspace-contracts/relay";
import {
  automationFailedNotice,
  AUTOMATION_SWITCHED_OFF_BODY,
  type AutomationFailure,
} from "./automationFailedNotice";

const failure = (overrides: Partial<AutomationFailure> = {}): AutomationFailure => ({
  automationId: "collection:object-tasks#stamp",
  claimId: "atc_1",
  neverStarted: false,
  chainStopped: false,
  error: "ana@dohc.test cannot edit Budget.",
  updatedAtMs: 5_000,
  generation: 1,
  datasetInstance: null,
  ...overrides,
});
const laptop = { installId: "install-a", label: "Ice's laptop" };

describe("a failed run's notice", () => {
  it("keeps a long error and name within what the relay takes", () => {
    const notice = automationFailedNotice({
      workspaceId: "ws",
      computer: laptop,
      failure: failure({ error: `Bad\u0001${"x".repeat(2_000)}` }),
      name: "n".repeat(300),
      collectionPath: "Projects/Tasks",
    });
    expect(isNoticeLine(notice.title, NOTICE_TITLE_MAX_CHARS)).toBe(true);
    expect(isNoticeBody(notice.body)).toBe(true);
    expect([...notice.body].length).toBeLessThanOrEqual(NOTICE_BODY_MAX_CHARS);
    expect(notice.body.endsWith("It ran on Ice's laptop.")).toBe(true);
  });

  it("delivers a switch-off Notice without oversized controls", () => {
    for (const collectionPath of ["x".repeat(1_008), "界".repeat(700)]) {
      const stopped = failure({ switchedOff: { reason: "consecutive-timeouts", collectionPath } });
      const notice = automationFailedNotice({
        workspaceId: "ws",
        computer: laptop,
        failure: stopped,
        name: "Slow",
        collectionPath,
      });
      expect(notice.body.startsWith(AUTOMATION_SWITCHED_OFF_BODY)).toBe(true);
      expect(notice.target).toEqual({ automation: stopped.automationId, run: stopped.claimId });
      expect(isNoticeTarget(notice.target)).toBe(true);
    }
  });

  it("differs for each computer and each failure, so none hides another", () => {
    const ids = [
      automationFailedNotice({
        workspaceId: "ws",
        computer: laptop,
        failure: failure(),
        name: null,
        collectionPath: null,
      }).noticeId,
      automationFailedNotice({
        workspaceId: "ws",
        computer: { ...laptop, installId: "install-b" },
        failure: failure(),
        name: null,
        collectionPath: null,
      }).noticeId,
      automationFailedNotice({
        workspaceId: "ws",
        computer: laptop,
        failure: failure({ generation: 2 }),
        name: null,
        collectionPath: null,
      }).noticeId,
    ];
    expect(new Set(ids).size).toBe(3);
  });
});
