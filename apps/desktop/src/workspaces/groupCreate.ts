import { nameSlug } from "@dohc/workspace-contracts/names";
import type {
  ChatChannel,
  ChatChannelType,
  LinkedChatStore,
  WorkspaceId,
} from "@dohc/workspace-contracts/engine";
import { GROUP_NAME_TAKEN_ERROR } from "../ipc/errorWords";

export interface GroupCreateInput {
  workspaceId: WorkspaceId;
  name: string;
  type?: ChatChannelType;
  purpose?: string;
  folderPath?: string;
}

// The engine refuses a taken or malformed name by code. Whoever typed the
// name reads what to change.
function nameTaken() {
  const error = new Error("A group with that name already exists.");
  error.name = GROUP_NAME_TAKEN_ERROR;
  return error;
}

const INVALID_NAME = "Use 1 to 80 characters, including at least one letter or number.";

// New group, for a person in the window and for an agent through the CLI or
// MCP. A group is a folder: the folder is the group's slug unless the creator
// named one, and it exists before the group so its files have a home before
// the first post.
export async function createGroup(
  store: Pick<LinkedChatStore, "createChannel" | "findChannelBySlug">,
  ensureFolder: (folderPath: string) => Promise<void>,
  input: GroupCreateInput,
): Promise<ChatChannel> {
  const name = input.name.normalize("NFC").trim();
  const slug = nameSlug(name);
  if (!slug || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name))
    throw new Error(INVALID_NAME);
  if (slug === "my-agent" || slug.startsWith("my-agent-"))
    throw new Error(
      "Names that start with My agent are kept for agent chats. Choose another group name.",
    );
  const folderPath = input.folderPath ?? slug;
  if (!folderPath) {
    throw new Error("Give the group a name with a letter or a number, or name its folder.");
  }
  // Refuse known conflicts before creating a folder. The engine still decides concurrent creates.
  if (await store.findChannelBySlug({ workspaceId: input.workspaceId, slug })) throw nameTaken();
  await ensureFolder(folderPath);
  return await store
    .createChannel({
      workspaceId: input.workspaceId,
      name: input.name,
      kind: "channel",
      ...(input.type ? { type: input.type } : {}),
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      folderPath,
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.message === "channel-exists") throw nameTaken();
      if (error instanceof Error && error.message === "invalid-channel-name")
        throw new Error(INVALID_NAME);
      throw error;
    });
}
