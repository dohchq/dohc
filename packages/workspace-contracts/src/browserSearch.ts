import { z } from "zod";

/** What the relay tells the owner's browser about one search of their home. */
export const BrowserSearch = z.object({
  ok: z.literal(true),
  /** The account and home that were searched, so a page opened by another account shows none of it. */
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  result: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ready"),
      results: z.array(z.object({ path: z.string(), title: z.string(), snippet: z.string() })),
      indexBuilding: z.boolean(),
      truncated: z.boolean(),
      complete: z.boolean(),
    }),
    /** Show on phone is off, so the server opens no copy of this home to search. */
    z.object({ status: z.literal("off") }),
    /** The server is still making its copy of this home, so it has not searched yet. Asking again finds it further along. */
    z.object({ status: z.literal("preparing") }),
    /** The query has no letter or number to look for. */
    z.object({ status: z.literal("needs-text") }),
  ]),
});
export type BrowserSearch = z.infer<typeof BrowserSearch>;
