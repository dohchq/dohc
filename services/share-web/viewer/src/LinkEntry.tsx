import { useCopy } from "./CopyWork";
import { Icon } from "./icons";
import type { ViewMeta } from "./model";
import "./LinkEntry.css";

export function linkAccessSummary(meta: ViewMeta): string {
  if (meta.access === "edit" && meta.effectiveSelector.versionId !== null)
    return "Anyone with this link can view this saved version";
  return `Anyone with this link can ${meta.access}`;
}

function accessDetail(meta: ViewMeta): string {
  if (meta.access === "view")
    return meta.channel
      ? "You can read files and channel messages."
      : "You can read files and comments.";
  if (meta.access === "comment")
    return meta.channel
      ? "Open the channel to see if you can post."
      : "You can post comments. Files are read-only.";
  return meta.effectiveSelector.versionId !== null
    ? "A saved version can't be edited."
    : "You can edit pages here. Editing pauses while the owner's workspace is offline.";
}

/** What this link reaches, in three facts: who can do what, what it includes, and how current it is. */
export function LinkAbout({
  meta,
  fileCount,
  updated,
}: {
  meta: ViewMeta;
  fileCount: number;
  updated: string;
}) {
  const { paths, versionId } = meta.effectiveSelector;
  const files =
    fileCount === 0 ? "No files yet" : fileCount === 1 ? "1 file" : `${fileCount} files`;
  // The paths say where the files sit, unless the link is named for its one path.
  const where =
    paths.length === 0 || (paths.length === 1 && paths[0] === meta.subjectName)
      ? ""
      : ` in ${paths.join(", ")}`;
  return (
    <section className="link-about" aria-labelledby="link-entry-title">
      <h2 id="link-entry-title">About this link</h2>
      <ul className="link-facts">
        <li>
          <Icon name="link" />
          <div>
            <p>{linkAccessSummary(meta)}</p>
            <p className="link-fact-detail">{accessDetail(meta)}</p>
          </div>
        </li>
        <li>
          <Icon name={fileCount === 1 ? "file-text" : "folder"} />
          <div>
            <p>{meta.subjectName ?? "Shared files"}</p>
            <p className="link-fact-detail">
              {files}
              {where}
            </p>
          </div>
        </li>
        <li>
          <Icon name="clock" />
          <div>
            <p>{versionId === null ? "Follows the current version" : "Shows a saved version"}</p>
            {updated && <p className="link-fact-detail">{updated}</p>}
          </div>
        </li>
      </ul>
    </section>
  );
}

/** The link's MCP address, and the two steps that connect an agent with it. */
export function LinkAgent({ secret }: { secret?: string | null }) {
  const mcpAddress = `${location.origin}/mcp/s/${secret ?? "<secret>"}`;
  return (
    <section className="link-agent" aria-labelledby="link-agent-title">
      <h2 id="link-agent-title">Use with an agent</h2>
      <div className="link-agent-address">
        <code>{mcpAddress}</code>
        <CopyAddress
          key={mcpAddress}
          text={mcpAddress}
          label={secret ? "Copy MCP address" : "Copy MCP template"}
        />
      </div>
      {!secret && (
        <p className="link-agent-missing">
          <Icon name="alert" size={14} />
          <span>Replace &lt;secret&gt; with the text after # in the original share link.</span>
        </p>
      )}
      <ol>
        <li>Add this address to your agent's MCP client.</li>
        <li>Allow the agent when its client opens the sign-in page.</li>
      </ol>
      <p className="link-fact-detail">
        The agent uses this link's access. It cannot access work outside this link or change its
        permissions. Anyone with the full address gets this link's access, so share it only as you
        share the link.
      </p>
    </section>
  );
}

/** One-click copy for the shareable `#<secret>` URL while held in memory (address bar stays scrubbed). */
export function CopyShareLink({ secret }: { secret: string }) {
  return (
    <CopyAddress
      text={`${location.origin}/s/${location.search}#${secret}`}
      label="Copy share link"
      menu
    />
  );
}

// Keep the action available after a failed copy, with a way to finish by hand.
function CopyAddress({
  text,
  label,
  menu = false,
}: {
  text: string;
  label: string;
  menu?: boolean;
}) {
  const { state, copy } = useCopy(text, true);
  const copied = state === "copied";
  const failure = menu
    ? "Could not copy. Use the original share link."
    : "Could not copy. Select and copy the address above.";
  return (
    <>
      <button
        type="button"
        className={menu ? "menu-item" : "handoff-button primary link-agent-copy"}
        aria-label={label}
        aria-describedby={menu ? "link-access-summary" : undefined}
        title={label}
        onClick={() => void copy()}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
        {copied ? "Copied" : menu ? label : "Copy"}
      </button>
      <span className={state === "failed" ? "link-copy-error" : "sr-only"} role="status">
        {state === "failed" ? failure : copied ? "Copied" : ""}
      </span>
    </>
  );
}
