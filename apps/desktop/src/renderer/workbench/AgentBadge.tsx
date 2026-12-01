import { createContext, useContext, type ReactNode } from "react";
import { Plug } from "lucide-react";
import { AgentGlyph } from "../ui/KindGlyph";
import { PeekCard } from "../ui/PeekCard";
import type { ActorPresentation, ChatReportedAgentRecord } from "../../ipc/bridgeContract";
import { listAgents, type DesktopUserSettings } from "../../settings/userSettings";
import { AGENT_TOOLS, launchCommand } from "../../agents/agentToolCatalog";
import { useAgentInk } from "./ChatAvatar";
import { AS_REPORTED, reportedAgentLine } from "./reportedAgent";

export const AgentSettingsContext = createContext<DesktopUserSettings | null>(null);

export function AgentSettingsProvider(props: {
  settings: DesktopUserSettings | null;
  children: ReactNode;
}) {
  return (
    <AgentSettingsContext.Provider value={props.settings}>
      {props.children}
    </AgentSettingsContext.Provider>
  );
}

type AgentAuthor = {
  authorDisplayName: string;
  authorOwnerDisplayName?: string;
  authorUserId?: string;
  authorReported?: ChatReportedAgentRecord;
  // Your agent's run records its id. A name an agent gives itself never makes it yours.
  authorAgentId?: string;
  // An agent that signed in with a share link: no owner here, and the default agent color.
  linkAgent?: boolean;
};

export function AgentBadge(props: {
  testIdPrefix: string;
  author: AgentAuthor;
  // The agent's token where its avatar shows, so the glyph takes the avatar's hue.
  // Its `self` says the message is your person's, which a name alone never proves.
  presentation?: ActorPresentation;
  // Whether the agent gave the name shown. Left out, "Agent" is dohc's word
  // for an agent that gave none, since a chat post stores the two alike.
  named?: boolean;
  // What shows in place of the agent glyph, such as the agent's face, which
  // then says whose agent it is on hover or focus.
  children?: ReactNode;
}) {
  const settings = useContext(AgentSettingsContext);
  const ink = useAgentInk(props.author.linkAgent ? undefined : props.presentation);
  const { author } = props;
  // A connected agent wrote outside a run dohc started: the plug, and a card
  // that names it as reported. A share's agent post could be either kind, so
  // it takes the plug and its card claims no kind.
  const plug = props.presentation?.connected;
  const connected = plug === true;
  const label = connected ? "Connected agent" : "Agent";
  const Mark = plug ? Plug : AgentGlyph;
  const ownAgent =
    !plug && props.presentation?.self && settings && author.authorAgentId
      ? (listAgents(settings).find(({ id }) => id === author.authorAgentId) ?? null)
      : null;
  // Only your agent runs on this computer, so only its card names how: its
  // tool, or your runner command. The full command is the line's tooltip.
  const launch = ownAgent?.launch;
  const command = launch ? launchCommand(launch) : undefined;
  // An agent with a thread runs in its tool, wherever that tool runs it.
  const runsWith = ownAgent?.thread
    ? "Thread in T3 Code"
    : !launch
      ? undefined
      : "tool" in launch
        ? `${AGENT_TOOLS.find((tool) => tool.id === launch.tool)?.name ?? "Its tool"} on this computer`
        : "Your runner command";
  const reported = reportedAgentLine(author.authorReported);
  // A plug card says "(as reported)" once: on the reported line when it has
  // one, else on a name the agent gave.
  const nameAsReported =
    Boolean(plug) && !reported && (props.named ?? author.authorDisplayName !== "Agent");
  return (
    <PeekCard
      prefer="above"
      openOnClick
      className={ink}
      content={() => (
        <>
          <span className="font-medium">
            {author.authorDisplayName}
            {nameAsReported ? <span className="text-muted"> {AS_REPORTED}</span> : null}
          </span>
          {author.linkAgent || plug === "unknown" ? null : (
            <span className="text-muted">
              {connected
                ? "Connected agent"
                : author.authorOwnerDisplayName
                  ? `Owned by ${author.authorOwnerDisplayName}`
                  : "Owner name unavailable"}
            </span>
          )}
          {runsWith ? (
            <span
              data-testid={`${props.testIdPrefix}-agent-runs-with`}
              title={command}
              className="text-muted"
            >
              {runsWith}
            </span>
          ) : null}
          {reported ? (
            <span
              data-testid={`${props.testIdPrefix}-agent-reported`}
              className="wrap-anywhere text-muted"
            >
              {reported.slice(0, -AS_REPORTED.length)}
              <span className="whitespace-nowrap">{AS_REPORTED}</span>
            </span>
          ) : null}
        </>
      )}
    >
      {({ descriptionId }) => (
        <span
          data-testid={`${props.testIdPrefix}-agent-badge`}
          data-chat-escape-local="true"
          tabIndex={0}
          aria-label={label}
          aria-describedby={descriptionId}
          className="inline-flex rounded"
        >
          {props.children ?? <Mark size={12} strokeWidth={1.9} aria-hidden />}
          <span className="sr-only">{label}</span>
        </span>
      )}
    </PeekCard>
  );
}
