import { z } from "zod";
import {
  OwnerAppPublicationRequest as AppRequest,
  PrepareLocalAppRequest,
} from "@dohc/cli/app-publication";

export { OwnerAppPublicationResult, PERSONAL_APP_ACTIONS } from "@dohc/cli/app-publication";

// Only the desktop window inspects first-open access and confirms that exact candidate.
export const OwnerAppPublicationRequest = z.union([
  AppRequest,
  PrepareLocalAppRequest.extend({
    opening: z.union([z.literal("inspect"), z.string().regex(/^[a-f0-9]{64}$/)]),
  }),
]);
export type OwnerAppPublicationRequest = z.infer<typeof OwnerAppPublicationRequest>;
