import { APP_DATASET_MAX_BINDINGS } from "@dohc/security-contract/dataset";
import type { SitePackageManager } from "@dohc/workspace-core";
import { z } from "zod";
import { PATH_STRING, SITE_ROOT_STRING, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";

const SiteDiagnostic = z.object({
  path: PATH_STRING.optional(),
  severity: z.enum(["warning", "error"]),
  code: z.string().min(1).max(100),
  message: z.string().max(10_000).optional(),
});

const SiteScripts = z.object({
  predev: z.string().optional(),
  dev: z.string().optional(),
  postdev: z.string().optional(),
  prestart: z.string().optional(),
  start: z.string().optional(),
  poststart: z.string().optional(),
  build: z.string().optional(),
});
export type SiteScripts = z.infer<typeof SiteScripts>;

const SitePackageScripts = z.record(z.string().min(1).max(200), z.string().max(10_000));

const SiteShareMountRoot = SITE_ROOT_STRING.refine((path) => path !== ".", {
  message: "site share mount roots must name the mounted share",
});

const SitePackageInfo = z
  .object({
    root: PATH_STRING,
    title: z.string().min(1).max(200),
    icon: z.string().min(1).max(64).optional(),
    summary: z.string().min(1).max(140).optional(),
    kind: z.enum(["static", "package", "configured"]),
    confidence: z.enum(["high", "medium", "low"]),
    entryPath: PATH_STRING.nullable(),
    configPath: PATH_STRING.nullable(),
    packagePath: PATH_STRING.nullable(),
    packageManager: z
      .enum(["pnpm", "npm", "yarn", "bun"] satisfies SitePackageManager[])
      .nullable(),
    scripts: SitePackageScripts,
    configuredScripts: SiteScripts,
    configuredPreviewMode: z.enum(["static", "dev", "build"]).nullable(),
    configuredBuildOutput: PATH_STRING.nullable(),
    buildOutputs: z.array(PATH_STRING).max(100),
    sourceFiles: z.array(PATH_STRING),
    diagnostics: z.array(SiteDiagnostic).max(100),
    authority: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("workspace") }),
      z.object({ kind: z.literal("share"), mountRoot: SiteShareMountRoot }),
    ]),
    declaredCollections: z
      .object({
        datasetPaths: z.array(PATH_STRING).max(APP_DATASET_MAX_BINDINGS),
        collectionPaths: z.array(PATH_STRING).max(1),
      })
      .optional(),
  })
  .superRefine((site, ctx) => {
    if (
      site.authority.kind === "share" &&
      site.root !== site.authority.mountRoot &&
      !site.root.startsWith(`${site.authority.mountRoot}/`)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Shared app folders must stay inside the shared folder.",
        path: ["root"],
      });
    }
  });
export type SitePackageInfo = z.infer<typeof SitePackageInfo>;

export const ListSitesPayload = WorkspaceIdPayload;
export type ListSitesPayload = z.infer<typeof ListSitesPayload>;

export const ListSitesResult = z.object({
  sites: z.array(SitePackageInfo),
});
export type ListSitesResult = z.infer<typeof ListSitesResult>;

export const SitePackagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
  includeDeclaredCollections: z.boolean().optional(),
  expectedVersionId: z.string().min(1).max(200).optional(),
});
export type SitePackagePayload = z.infer<typeof SitePackagePayload>;

export const SitePackageResult = SitePackageInfo.nullable();
export type SitePackageResult = z.infer<typeof SitePackageResult>;
