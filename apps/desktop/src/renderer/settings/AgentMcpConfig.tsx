import { useState } from "react";
import { CopyButton } from "../ui/CopyButton";

// What the config shows in place of the agent's secret until you copy it.
export const SECRET_ON_COPY = "Copy to make this agent's secret";

// `config` shows the secret's place; `getText` makes a secret and returns the
// config with it, which then shows here until you leave.
export function AgentMcpConfig(props: {
  config: string | null;
  unavailable: string | null;
  copyTestId: string;
  getText: () => Promise<string | null>;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const config = props.config === null ? null : (copied ?? props.config);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="text-[13px] text-ink">MCP settings for this workspace</span>
        <CopyButton
          label="Copy MCP config"
          size="button"
          testId={props.copyTestId}
          disabled={props.config === null}
          sensitive={AGENT_SECRET}
          failure="dohc could not make this agent's secret."
          getText={async () => {
            const text = await props.getText();
            if (text !== null) setCopied(text);
            return text;
          }}
        />
      </div>
      {config !== null ? (
        <pre
          data-testid="mcp-config"
          className="m-0 px-3 py-2.5 font-mono text-[12px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-ink"
        >
          {config}
        </pre>
      ) : props.unavailable ? (
        <p data-testid="mcp-unavailable" className="m-0 px-3 py-2.5 text-[12px] text-danger">
          {props.unavailable}
        </p>
      ) : null}
    </>
  );
}

const AGENT_SECRET = { what: "the MCP config", again: "Copy it again in Settings › Agents." };

export const MCP_SETUP =
  "Paste this into the MCP settings of a local app such as Claude Desktop or Cursor. Save the settings, then restart that app. Each copy makes a new secret. Copies made earlier keep working until you remove the agent, up to its last 20. If a config stops working, copy it again.";
