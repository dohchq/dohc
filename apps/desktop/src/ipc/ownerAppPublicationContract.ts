import { z } from "zod";
import {
  OwnerAppPublicationRequest as AppRequest,
  PrepareLocalAppRequest,
} from "@dohc/cli/app-publication";

export {
  isPersonalAppRequest,
  OwnerAppPublicationResult,
  PERSONAL_APP_ACTIONS,
} from "@dohc/cli/app-publication";

// Only the desktop window inspects first-open access and confirms that exact candidate.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const OwnerAppPublicationRequest = z.union([
  AppRequest,
  // Looks again at an app that waits for a person, after its source changed. It prepares nothing to approve.
  PrepareLocalAppRequest.extend({ waiting: z.literal(true) }),
  PrepareLocalAppRequest.extend({
    opening: z.union([z.literal("inspect"), digest, z.strictObject({ direct: digest })]),
  }),
]);
export type OwnerAppPublicationRequest = z.infer<typeof OwnerAppPublicationRequest>;
