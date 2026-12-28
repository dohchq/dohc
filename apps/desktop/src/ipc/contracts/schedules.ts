import { ScheduleHostResult } from "@dohc/workspace-contracts/relay";
import { z } from "zod";
import type { OperationTable } from "../operationTable";

// Which of the owner's computers runs a workspace's schedules.
const ScheduleHostWorkspace = z.object({ workspaceId: z.string().min(1).max(256) });
// The workspace whose schedule host changed.
export const ScheduleHostChangedEvent = z.string().min(1).max(256);

export const scheduleHostOperations = {
  readScheduleHost: {
    capabilityId: "automation.host.read",
    scope: "workspace",
    handlerCheck: {
      check: "scheduleHostHandlers.currentRendererSession",
      reason: "The sender must show this workspace; relay calls run without a workspace lease.",
    },
    channel: "desktop:read-schedule-host",
    // `localOnly` answers "none" for a workspace that syncs, without asking
    // its relay, for a reader that needs only a workspace that does not.
    payload: ScheduleHostWorkspace.extend({ localOnly: z.boolean().optional() }),
    result: ScheduleHostResult,
    guard: "trusted-sender",
  },
  // Starts a handover to another of the owner's computers or server.
  chooseScheduleHost: {
    capabilityId: "automation.host.choose",
    scope: "workspace",
    handlerCheck: {
      check: "scheduleHostHandlers.currentRendererSession",
      reason: "The sender must show this workspace; relay calls run without a workspace lease.",
    },
    channel: "desktop:choose-schedule-host",
    payload: ScheduleHostWorkspace.extend({
      installId: z.string().min(1).max(256),
      generation: z.number().int().nonnegative(),
    }),
    result: ScheduleHostResult,
    guard: "trusted-sender",
  },
  // Ends a handover without the old computer, or moves a workspace that never
  // synced to this computer, at generation 0. A run can repeat if the old
  // computer is still on.
  takeOverScheduleHost: {
    capabilityId: "automation.host.takeover",
    scope: "workspace",
    handlerCheck: {
      check: "scheduleHostHandlers.currentRendererSession",
      reason: "The sender must show this workspace; relay calls run without a workspace lease.",
    },
    channel: "desktop:take-over-schedule-host",
    payload: ScheduleHostWorkspace.extend({ generation: z.number().int().nonnegative() }),
    result: ScheduleHostResult,
    guard: "trusted-sender",
  },
} satisfies OperationTable;
