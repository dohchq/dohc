import type { OwnedSiteCatalog } from "../workspaces/ownedSiteCatalog";
import {
  ListSitesPayload,
  ListSitesResult,
  SitePackagePayload,
  SitePackageResult,
} from "./bridgeContract";

type SitesIpcHandler<Event, Result = unknown> = (event: Event, payload: unknown) => Promise<Result>;

interface SitesIpcHandlers<Event> {
  listSites: SitesIpcHandler<Event>;
  getSitePackage: SitesIpcHandler<Event>;
}

export interface SitesIpcDependencies<Event, Sender, Workspace> {
  authority: {
    requireTrustedSender(event: Event): Sender;
    withActiveWorkspace<Result>(
      sender: Sender,
      workspaceId: string,
      subject: string,
      work: (workspace: Workspace) => Promise<Result>,
    ): Promise<Result>;
  };
  catalog: OwnedSiteCatalog<Workspace>;
  withVersionLock?: <Result>(
    workspace: Workspace,
    work: (activeVersionId: string | null) => Promise<Result>,
  ) => Promise<Result>;
}

export function createSitesIpcHandlers<Event, Sender, Workspace>(
  dependencies: SitesIpcDependencies<Event, Sender, Workspace>,
): SitesIpcHandlers<Event> {
  const handle =
    <Payload extends { workspaceId: string }, RawResult, Result>(input: {
      parse(payload: unknown): Payload;
      run(workspace: Workspace, payload: Payload): Promise<RawResult>;
      validate(result: RawResult): Result;
    }): SitesIpcHandler<Event, Result> =>
    async (event, rawPayload) => {
      const sender = dependencies.authority.requireTrustedSender(event);
      const payload = input.parse(rawPayload);
      const result = await dependencies.authority.withActiveWorkspace(
        sender,
        payload.workspaceId,
        "apps request",
        (workspace) => input.run(workspace, payload),
      );
      return input.validate(result);
    };

  return {
    listSites: handle({
      parse: ListSitesPayload.parse,
      run: async (workspace) => ({
        sites: await dependencies.catalog.list(workspace),
      }),
      validate: ListSitesResult.parse,
    }),
    getSitePackage: handle({
      parse: SitePackagePayload.parse,
      run: (workspace, payload) => {
        const readSite = () =>
          payload.includeDeclaredCollections
            ? dependencies.catalog.get(workspace, payload.path, payload.effectivePreviewMode, {
                includeDeclaredCollections: true,
              })
            : dependencies.catalog.get(workspace, payload.path, payload.effectivePreviewMode);
        if (payload.expectedVersionId !== undefined && dependencies.withVersionLock) {
          return dependencies.withVersionLock(workspace, async (activeVersionId) => {
            if (activeVersionId !== payload.expectedVersionId) return null;
            return await readSite();
          });
        }
        return readSite();
      },
      validate: SitePackageResult.parse,
    }),
  };
}
