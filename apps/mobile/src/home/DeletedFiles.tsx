import { confirmWords } from "@dohc/interface-words/confirmations";
import { useCallback, useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useWorkspaces } from "../chats/Workspaces";
import type { PhoneWorkspace } from "../chats/types";
import { ActionPill } from "../notices/ActionPill";
import { requestGenerations, type ServerClient } from "../server/client";
import { listDeletedFiles } from "../server/deletedFiles";
import { editableStem, parentFolder } from "../server/fileWrites";
import { serverName } from "../server/origin";
import {
  SettingsGroup,
  SettingsLoaded,
  SettingsRow,
  settingsStyles,
} from "../settings/SettingsChrome";
import { useRowPending, useServerList } from "../settings/useServerList";
import { useTheme } from "../theme";
import { EmptyLine, NoWorkspace } from "../workspace/ListStates";
import { useFileLifecycle } from "./FileNameSheet";
import { afterRestores, onRestoreEnded, type EndedRestore } from "./restores";

const OLDER = "older";
/** Room to scroll Show older clear of the Undo a delete leaves on screen. */
const TOAST_ROOM = 176;
const deletedOn = (ms: number) =>
  confirmWords.deletedOn(
    new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
  );

/** Pages deleted from the open workspace, each with Restore, or why it can't be restored now. */
export function DeletedFiles() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { current } = useWorkspaces();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[settingsStyles.page, { paddingBottom: TOAST_ROOM + insets.bottom }]}
    >
      {current ? <DeletedList key={current.id} workspace={current} /> : <NoWorkspace />}
    </ScrollView>
  );
}

function DeletedList({ workspace }: { workspace: PhoneWorkspace }) {
  const signIn = useSignIn();
  const { data } = useAccountStores();
  const { restore } = useFileLifecycle(workspace);
  const read = useCallback(
    (client: ServerClient, signal: AbortSignal) =>
      listDeletedFiles(client, workspace.id, null, signal),
    [workspace.id],
  );
  const deleted = useServerList(signIn, read);
  const { pending, act } = useRowPending(signIn);
  // Undo and a failed restore's Try again end here too, so a row never offers what one of them already did. Kept
  // while the list is open: a read that fails leaves its old rows.
  const [ended, setEnded] = useState<readonly EndedRestore[]>([]);
  useEffect(
    () =>
      onRestoreEnded((one) => {
        if (one.workspaceId === workspace.id) setEnded((all) => [...all, one]);
      }),
    [workspace.id],
  );

  const [older] = useState(() => requestGenerations());
  useEffect(() => older.abort, [older]);
  const showOlder = (before: number) =>
    act(OLDER, async () => {
      const { signal } = older.nextAbortable();
      await listDeletedFiles(signIn.client, workspace.id, before, signal).then((more) => {
        deleted.update((page) =>
          page.nextBefore === before
            ? { files: [...page.files, ...more.files], nextBefore: more.nextBefore }
            : page,
        );
      }, deleted.fail);
    });

  return (
    <SettingsLoaded load={deleted.load} server={serverName(signIn.origin)} onRetry={deleted.reload}>
      {({ files: listed, nextBefore }) => {
        const files = afterRestores(listed, ended);
        return (
          <>
            {files.length === 0 && nextBefore !== null ? null : (
              <SettingsGroup>
                {files.length === 0 ? (
                  <EmptyLine text={confirmWords.noDeletedPages} />
                ) : (
                  files.map((file) => {
                    const name = editableStem(file.path);
                    const folder = parentFolder(file.path);
                    const blocked =
                      file.blocked === "path-exists"
                        ? confirmWords.restoreNameTaken
                        : file.blocked && confirmWords.restoreUnavailable;
                    return (
                      <SettingsRow
                        key={file.deleteMomentId}
                        title={name}
                        detail={[folder, deletedOn(file.deletedAtMs)].filter(Boolean).join(" · ")}
                        {...(blocked && { secondDetail: blocked })}
                        trailing={
                          blocked ? undefined : (
                            <ActionPill
                              label={confirmWords.restore}
                              busy={pending.has(file.deleteMomentId)}
                              accessibilityLabel={`${confirmWords.restore}: ${name}`}
                              onPress={() =>
                                void act(file.deleteMomentId, async () => {
                                  if (data?.workspaceId === workspace.id)
                                    await restore(data, file, file.deleteMomentId);
                                })
                              }
                            />
                          )
                        }
                      />
                    );
                  })
                )}
              </SettingsGroup>
            )}
            {nextBefore === null ? null : (
              <View style={styles.older}>
                <ActionPill
                  label={confirmWords.showOlder}
                  busy={pending.has(OLDER)}
                  onPress={() => void showOlder(nextBefore)}
                />
              </View>
            )}
          </>
        );
      }}
    </SettingsLoaded>
  );
}

const styles = StyleSheet.create({ older: { alignItems: "center" } });
