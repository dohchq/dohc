import { z } from "zod";
import type { WriteFamily } from "./writeDeclaration";

const RUN_ID = z.string().min(1).max(256);
const RECORD_ID = z.string().min(1).max(256);
const FIELD = z.string().min(1).max(1_024);
const applied = {
  status: z.literal("applied"),
  recordPath: z.string().min(1),
  field: FIELD,
  shared: z.enum(["accepted", "pending"]),
};
const DESCRIPTION =
  "Apply again a change a Collection automation on the workspace's server saved when a shared file did not accept it. dohc writes the saved value as the workspace owner, with their current access, only while the field still holds what it held before the run, so newer work stays. dohc_read_automation_run with server true lists each change, and the ones to apply have state not-accepted. A run that changed a field more than once applies its last value for that field. Refused, with the reason, when the owner can no longer edit the shared file, when the field changed after the run, and after the run is undone. History shows the change, and the run's Undo reverses it. shared is pending until the shared host accepts it. Owner only.";

export const AUTOMATION_CHANGE_WRITE_DECLARATIONS = {
  applyAutomationChange: {
    access: "write",
    capabilityId: "automation.run.apply",
    ipc: {
      channel: "desktop:apply-automation-change",
      input: z
        .object({
          automationId: z.string().min(1).max(4_096),
          claimId: RUN_ID,
          recordId: RECORD_ID,
          field: FIELD,
        })
        .strict(),
      result: z.discriminatedUnion("status", [
        z.object(applied).strict(),
        z.object({ status: z.literal("refused"), reason: z.string().min(1) }).strict(),
      ]),
      inactiveMessage: "This window changed workspaces.",
    },
    socket: {
      verb: "automationApply",
      wait: "until-answered",
      input: z
        .object({
          path: z.string().min(1).max(4_096),
          automation: z.string().min(1).max(200),
          run: RUN_ID,
          recordId: RECORD_ID,
          field: FIELD,
        })
        .strict(),
      result: z.union([
        z.object({ ok: z.literal(true), ...applied }).strict(),
        z.object({ ok: z.literal(false), reason: z.string().min(1) }).strict(),
      ]),
      admission: {
        receivedShare: "owner",
        readOnlyWorkspace: "refuse-collection",
        run: "never-a-run",
        paths: "rebases-path",
      },
    },
    cli: {
      command: ["automation", "apply"],
      summary:
        "Apply again a change a server automation saved when a shared file did not accept it.",
      operands: "<collection> <automation> <run> <record-id> <field>",
      notes: [
        "dohc automation run <collection> <automation> <run> --server lists each change, with the record to apply on the last refused change to each field.",
        "Writes the saved value as you, with your current access, only while the field still holds what it held before the run. The run's Undo reverses it.",
      ],
      example: ["Tasks", "finish", "claim-1", "rec-1", "Note"],
    },
    mcp: {
      tool: "dohc_apply_automation_change",
      description: DESCRIPTION,
      levels: ["owner"],
      hints: "change-server",
      group: "automations-and-buttons",
      reason:
        "Only the workspace owner reads and changes the runs on their server, so shared profiles omit it. The socket refuses a shared view, a received share's folder, a request from a dohc agent run, and any request while an agent run is active.",
      input: z
        .object({
          collectionPath: z.string().min(1).max(4_096),
          automation: z.string().min(1).max(200),
          run: RUN_ID,
          recordId: RECORD_ID,
          field: FIELD,
        })
        .strict(),
    },
  },
} as const satisfies WriteFamily;
