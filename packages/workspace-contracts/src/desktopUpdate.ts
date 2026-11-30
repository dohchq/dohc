import { z } from "zod";

const UPDATE_CHANNELS = ["latest", "nightly"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

export const UPDATE_STATUSES = [
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "ready",
  "offline",
  "error",
] as const;

export const UPDATE_RESTART_ANSWER_MS = 2 * 60_000;

const LINUX_PACKAGE_PATH_MAX_BYTES = 4096;
const SHELL_QUOTED_CHARACTERS_PER_QUOTE = 4;

export const UpdateStateEvent = z.object({
  status: z.enum(UPDATE_STATUSES),
  message: z.string().min(1).max(500),
  currentVersion: z.string().min(1).max(200).optional(),
  channel: z.enum(UPDATE_CHANNELS).optional(),
  canCheck: z.boolean().optional(),
  canInstall: z.boolean().optional(),
  version: z.string().min(1).max(200).optional(),
  percent: z.number().finite().min(0).max(100).optional(),
  installCommand: z
    .string()
    .min(1)
    .max(
      "sudo apt install ''".length +
        SHELL_QUOTED_CHARACTERS_PER_QUOTE * LINUX_PACKAGE_PATH_MAX_BYTES,
    )
    .optional(),
  failure: z
    .object({
      step: z.enum(["check", "download", "install"]),
      id: z.number().int().positive(),
      notInstalled: z.string().min(1).max(200).optional(),
    })
    .optional(),
});
export type UpdateStateEvent = z.infer<typeof UpdateStateEvent>;

export const UpdateActionResult = z.object({
  accepted: z.boolean(),
  cancelled: z.boolean().optional(),
  reason: z.string().min(1).max(500).optional(),
  state: UpdateStateEvent,
});
export type UpdateActionResult = z.infer<typeof UpdateActionResult>;

export const UpdateCheckResult = z.object({
  checked: z.boolean(),
  state: UpdateStateEvent,
});
export type UpdateCheckResult = z.infer<typeof UpdateCheckResult>;
