import { emptyRendererRetirement } from "./emptyRendererRetirement";
import {
  createPhysicalWorkspaceRemoval,
  createWorkspaceForget,
} from "../workspaces/physicalWorkspaceRemoval";
import type { RegistryEntry } from "../workspaces/registryStore";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import {
  RendererWorkspaceSessionOwner,
  type RendererWorkspaceSender,
} from "../window/rendererWorkspaceSessionOwner";

export function forgettableWorkspace<Sender extends RendererWorkspaceSender>(
  workspace: RegistryEntry,
  retire?: (attachmentId: symbol) => Promise<void>,
) {
  let registered: RegistryEntry | null = null;
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: () => registered,
    canonicalizeRoot: (path) => path,
    createState: () => ({}),
    disposeState: (_state, binding) => retire?.(binding.attachmentId),
  });
  const register = () =>
    authorities.registerBinding(workspace, {
      persist: () => {
        registered = workspace;
      },
      rollback: () => {
        registered = null;
      },
    });
  const forget = createWorkspaceForget({
    currentBinding: (workspaceId) => authorities.currentBinding(workspaceId),
    findWorkspace: () => registered,
    removePhysicalWorkspace: createPhysicalWorkspaceRemoval({
      retireBinding: (binding, retirement) => authorities.retireBinding(binding, retirement),
      findWorkspace: () => registered,
      removeWorkspace: () => {
        registered = null;
      },
      removeDrafts: async () => undefined,
      onError: (_workspaceId, error) => {
        throw error;
      },
    }),
    forgottenShareViews: { remember: async () => true },
    shareStanding: async () => "removed",
    removeSecrets: async () => undefined,
    clearNotices: () => undefined,
    notifyRenderer: () => undefined,
  });
  const sessions = new RendererWorkspaceSessionOwner<Sender>({
    retirement: emptyRendererRetirement,
  });
  return {
    authorities,
    sessions,
    register,
    forget: () => forget(workspace.workspaceId),
    isRegistered: () => registered !== null,
  };
}
