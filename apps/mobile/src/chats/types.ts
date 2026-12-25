import type { AgentState } from "../agents/agentState";
import type { IdentityHue } from "../theme";

// The chat list as Chats draws it, from the server's reads or the sample.
export type ChatKind = "group" | "person" | "agent" | "comment";

export interface ChatRowData {
  readonly id: string;
  readonly kind: ChatKind;
  readonly name: string;
  readonly unread: boolean;
  /** Unread messages: ink when you were addressed (a person or your agent), quiet for a group you follow. */
  readonly count?: number;
  readonly muted?: boolean;
  readonly online?: boolean;
  /** Agents only: a connected agent, one dohc does not start, which shows the plug in place of the sparkle. */
  readonly connected?: boolean;
  /** Agents only: the agent's chosen identity colour; none takes the agent olive. */
  readonly agentHue?: IdentityHue;
  /** People only: initials and colour. */
  readonly initials?: string;
  readonly hue?: string;
  readonly unsent?: boolean;
  /** What the agents in it are doing. */
  readonly agentKind?: AgentState["kind"];
  readonly agentName?: string;
  readonly agentText?: string;
  readonly agentFinish?: number;
  /** Other-workspace cached chat row: tapping switches workspace and opens this chat. */
  readonly workspaceId?: string;
}

export interface ChatSection {
  readonly key: string;
  readonly title: string;
  readonly rows: readonly ChatRowData[];
  /** Starts collapsed until expanded (Archived, other workspaces). */
  readonly defaultCollapsed?: boolean;
  /** Present for other-workspace sections; tapping switches to this workspace. */
  readonly workspaceId?: string;
}

/** A workspace as the phone lists it, from the sample or the server. */
export interface PhoneWorkspace {
  readonly id: string;
  readonly name: string;
  readonly initial: string;
  readonly color: string;
  /** False for a server's workspace whose sync isn't set up yet, which the phone can't open. */
  readonly canOpen?: boolean;
  /** Whether the server supports owner file lifecycle writes for this workspace. */
  readonly fileWritesAvailable?: boolean;
  /** Whether the server lists this workspace's deleted pages. */
  readonly deletedFilesAvailable?: boolean;
  /** Whether the server lists and restores a page's earlier versions. */
  readonly pageVersionsAvailable?: boolean;
  readonly sections: readonly ChatSection[];
}
