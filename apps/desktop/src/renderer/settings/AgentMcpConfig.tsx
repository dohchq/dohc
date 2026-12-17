import { CopyButton } from "../ui/CopyButton";

export function AgentMcpConfig(props: {
  config: string | null;
  unavailable: string | null;
  copyTestId: string;
  getText?: () => string | null | Promise<string | null>;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="text-[13px] text-ink">MCP settings for this workspace</span>
        <CopyButton
          label="Copy MCP config"
          size="button"
          testId={props.copyTestId}
          disabled={props.config === null}
          getText={props.getText ?? (() => props.config)}
        />
      </div>
      {props.config !== null ? (
        <pre
          data-testid="mcp-config"
          className="m-0 px-3 py-2.5 font-mono text-[12px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-ink"
        >
          {props.config}
        </pre>
      ) : props.unavailable ? (
        <p data-testid="mcp-unavailable" className="m-0 px-3 py-2.5 text-[12px] text-danger">
          {props.unavailable}
        </p>
      ) : null}
    </>
  );
}

export const MCP_SETUP =
  "Paste this into the MCP settings of a local app such as Claude Desktop or Cursor. Save the settings, then restart that app.";
