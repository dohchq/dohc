import { seedThroughDaemon } from "./daemonSeed";
import { launchDesktopApp } from "./desktopApp";
import { waitForCliEndpoint } from "./dohcCli";
import { openWorkspaceFromFirstRun, type TempWorkspace } from "./workspace";

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;

/**
 * Reopens the app on Main with Versions made from it, as a workspace has them
 * from before private copies. dohc itself makes no new ones, so its engine does
 * while the app is closed.
 */
export async function reopenWithVersions(
  desktop: Desktop,
  temp: TempWorkspace,
  ...names: string[]
): Promise<{ desktop: Desktop; ids: string[] }> {
  const { workspaceId } = await openWorkspaceFromFirstRun(desktop.page, temp);
  await desktop.close();
  const ids = await seedThroughDaemon(
    { workspaceId, rootPath: temp.rootPath },
    async ({ files }) => {
      const made: string[] = [];
      for (const name of names)
        made.push(
          (await files.createNamedVersion({ workspaceId, name, fromVersionId: "main" })).id,
        );
      return made;
    },
  );
  const reopened = await launchDesktopApp({ workspace: temp });
  try {
    await openWorkspaceFromFirstRun(reopened.page, temp);
    await waitForCliEndpoint(temp.homeDir);
  } catch (error) {
    // The caller never gets this handle, so its cleanup cannot close the app.
    await reopened.close().catch(() => undefined);
    throw error;
  }
  return { desktop: reopened, ids };
}
