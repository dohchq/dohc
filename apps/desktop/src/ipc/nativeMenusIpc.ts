import { CHANNELS } from "./channels";
import {
  ShowWorkbenchMenuPayload,
  ShowWorkbenchMenuResult,
  type WorkbenchMenuCommand,
} from "./bridgeContract";
import { COMMAND_ROWS } from "../renderer/commands/commandRows";
import { popupNativeMenu } from "../window/popupNativeMenu";
import type { createExactRendererWorkspaceReferenceOwner } from "../window/exactRendererWorkspaceReference";
import type { RegistryEntry } from "../workspaces/registryStore";

type NativeMenuOptions = Parameters<typeof popupNativeMenu>[0];

export function registerNativeMenusIpcHandlers<
  Sender,
  Event extends { sender: Sender },
  Workspace extends RegistryEntry & { attachmentId: symbol },
  Operation extends {
    workspace: Workspace;
    session: { generation: number };
    assertCurrent(): void;
  },
>(dependencies: {
  registerHandler(channel: string, handler: (event: Event, payload: unknown) => unknown): void;
  assertTrustedSender(event: Event): void;
  app: { readonly isPackaged: boolean };
  exactRendererWorkspaceReferences: ReturnType<
    typeof createExactRendererWorkspaceReferenceOwner<Sender, Workspace, Operation>
  >;
  windowForSender(sender: Sender): NativeMenuOptions["window"];
  buildFromTemplate: NativeMenuOptions["buildFromTemplate"];
  currentUpdateState(): { canInstall?: boolean };
}): void {
  const {
    registerHandler,
    assertTrustedSender,
    app,
    exactRendererWorkspaceReferences,
    windowForSender,
    buildFromTemplate,
    currentUpdateState,
  } = dependencies;

  registerHandler(CHANNELS.showWorkbenchMenu, async (event, payload) => {
    assertTrustedSender(event);
    const input = ShowWorkbenchMenuPayload.parse(payload);
    const inactiveMessage = "Workbench menu stopped because this window changed workspaces.";
    const workspaceReference = await exactRendererWorkspaceReferences.capture(
      event.sender,
      input.workspaceId,
      inactiveMessage,
    );

    const chosen = await (() => {
      if (process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged) {
        const choice = process.env.DOHC_TEST_WORKBENCH_MENU_CHOICE;
        if (choice !== undefined) {
          const parsed = ShowWorkbenchMenuResult.safeParse(choice);
          return parsed.success ? parsed.data : null;
        }
      }
      return popupNativeMenu<WorkbenchMenuCommand>({
        window: windowForSender(event.sender),
        buildFromTemplate,
        // A command with a palette row takes the row's label, as in the application menu.
        template: (item) => {
          const separator = { type: "separator" as const };
          return input.context === "tab"
            ? [
                item("Move into new editor group", "move-tab-to-new-group"),
                item("Close editor group", "close-editor-group", {
                  enabled: input.canCloseEditorGroup === true,
                }),
                separator,
                item("Close tab", "close-tab"),
                item("Close other tabs", "close-other-tabs"),
                ...(input.path === undefined
                  ? []
                  : [
                      separator,
                      item("Copy path", "copy-path"),
                      item("Show in Files", "show-in-explorer"),
                    ]),
              ]
            : input.context === "status"
              ? [
                  item(COMMAND_ROWS["show-history"].label, "open-history"),
                  separator,
                  item(COMMAND_ROWS["connect-cloud"].label, "connect-cloud"),
                  item(COMMAND_ROWS.settings.label, "settings"),
                  separator,
                  item(COMMAND_ROWS["check-updates"].label, "check-updates"),
                  item(COMMAND_ROWS["install-update"].label, "install-update", {
                    enabled: currentUpdateState().canInstall === true,
                  }),
                  separator,
                  item(COMMAND_ROWS["toggle-theme"].label, "toggle-theme"),
                ]
              : [item("Unpin", "unpin-app")];
        },
      });
    })();

    return exactRendererWorkspaceReferences.withReference(
      event.sender,
      workspaceReference,
      inactiveMessage,
      () => ShowWorkbenchMenuResult.parse(chosen),
    );
  });
}
