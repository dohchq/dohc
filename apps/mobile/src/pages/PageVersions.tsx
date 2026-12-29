import { documentWords } from "@dohc/interface-words/documents";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView } from "react-native";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import type { ServerClient } from "../server/client";
import { serverName } from "../server/origin";
import {
  listPageVersions,
  PAGE_VERSIONS_LISTED,
  versionSittings,
  type PageVersion,
} from "../server/pageVersions";
import {
  SettingsGroup,
  SettingsLoaded,
  SettingsRow,
  settingsStyles,
} from "../settings/SettingsChrome";
import { useServerList } from "../settings/useServerList";
import { useTheme } from "../theme";
import { routeParam } from "../workspace/fileRoute";
import { EmptyLine, ScreenFailure } from "../workspace/ListStates";
import { Strip } from "./pageParts";
import { versionTime } from "./useVersionRestore";

type Params = { workspace?: string; path?: string; objectId?: string; changed?: string };

/** A page's earlier versions, newest first. Each opens to read, with Restore. */
export function PageVersions() {
  const theme = useTheme();
  const { workspace, path, objectId, changed } = useLocalSearchParams<Params>();
  const { data } = useAccountStores();
  if (!path || !objectId || !data || data.workspaceId !== workspace)
    return <ScreenFailure text={documentWords.noLongerAvailable} />;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={settingsStyles.page}
    >
      <VersionList
        key={JSON.stringify([workspace, path, objectId])}
        workspaceId={workspace}
        path={path}
        objectId={objectId}
        changed={changed}
      />
    </ScrollView>
  );
}

function VersionList(props: {
  workspaceId: string;
  path: string;
  objectId: string;
  /** Names the restore this page's newer changes refused, once one has. */
  changed: string | undefined;
}) {
  const { workspaceId, path, objectId, changed } = props;
  const theme = useTheme();
  const router = useRouter();
  const signIn = useSignIn();
  const read = useCallback(
    (client: ServerClient, signal: AbortSignal) =>
      listPageVersions(client, workspaceId, { path, objectId }, signal),
    [workspaceId, path, objectId],
  );
  const { load, reload } = useServerList(signIn, read);
  const seen = useRef(changed);
  useEffect(() => {
    if (seen.current === changed) return;
    seen.current = changed;
    reload();
  }, [changed, reload]);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((all) => {
      const next = new Set(all);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <>
      {changed ? <Strip theme={theme} icon="lock" text={documentWords.versionsChanged} /> : null}
      <SettingsLoaded load={load} server={serverName(signIn.origin)} onRetry={reload}>
        {(found) => {
          if (typeof found === "string")
            return (
              <SettingsGroup>
                <EmptyLine text={documentWords.refusedMissing} />
              </SettingsGroup>
            );
          const { headMomentId, versions } = found;
          const row = (version: PageVersion, seconds: boolean) => (
            <SettingsRow
              key={version.momentId}
              title={versionTime(version.savedAtMs, seconds ? "medium" : "short")}
              onPress={() =>
                router.push({
                  pathname: "/page-version",
                  params: {
                    workspace: routeParam(workspaceId),
                    path: routeParam(path),
                    objectId: routeParam(objectId),
                    moment: routeParam(version.momentId),
                    head: routeParam(headMomentId),
                    saved: String(version.savedAtMs),
                  },
                })
              }
            />
          );
          return (
            <SettingsGroup
              footer={
                found.scanLimited && versions.length > 0
                  ? documentWords.versionsScanLimited
                  : versions.length >= PAGE_VERSIONS_LISTED
                    ? documentWords.latestVersionsOnly(versions.length)
                    : undefined
              }
            >
              {versions.length === 0 ? (
                <EmptyLine
                  text={
                    found.scanLimited
                      ? documentWords.noRecentVersions
                      : documentWords.noEarlierVersions
                  }
                />
              ) : (
                versionSittings(versions).flatMap((sitting) => {
                  const [newest] = sitting;
                  if (!newest) return [];
                  if (sitting.length === 1) return [row(newest, false)];
                  // Its oldest version names it: a new one at the top of a sitting leaves it open.
                  const id = sitting.at(-1)!.momentId;
                  const expanded = open.has(id);
                  return [
                    <SettingsRow
                      key={`sitting:${id}`}
                      title={versionTime(newest.savedAtMs)}
                      detail={documentWords.versionCount(sitting.length)}
                      expanded={expanded}
                      onPress={() => toggle(id)}
                    />,
                    ...(expanded ? sitting.map((version) => row(version, true)) : []),
                  ];
                })
              )}
            </SettingsGroup>
          );
        }}
      </SettingsLoaded>
    </>
  );
}
