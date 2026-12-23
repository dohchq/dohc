// Metadata describes existing doors and drives desktop MCP registration. It never invokes a handler or admits a call.
import { DECLARATION_FAMILIES } from "./allDeclarations";
import type { McpAccessLevel, OperationDeclaration } from "./operationDeclaration";
import type { WriteDeclaration } from "./writeDeclaration";
import { WRITE_DECLARATION_FAMILIES } from "./allWriteDeclarations";

export const CAPABILITY_WAYS = [
  "control",
  "palette",
  "menu",
  "shortcut",
  "cli",
  "mcp",
  "app",
] as const;
export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;
export const RETIRED_CAPABILITY_IDS: readonly string[] = [
  "version.try",
  "version.try.read",
  "version.try.dismiss",
  "share.live.restore",
  "workspace.notes.convert",
  "workspace.notes.convert.offer.read",
  "workspace.example.offer.read",
  "workspace.example.create",
  "workspace.example.add",
  "workspace.example.approve",
  "workspace.ui.read",
  "workspace.ui.write",
  "workspace.last.seen.read",
  "workspace.last.seen.write",
  "app.recognition.read",
  "agent.run.state.read",
  "settings.user.reset",
  "settings.user.path.read",
  "history.rules.file.open",
  "settings.workspace.write",
  "settings.workspace.reset",
  "version.unversioned.list",
  "inbox.capture.files",
  "inbox.archive.undo",
  "inbox.move.undo",
  "direct.list",
  "direct.read",
  "direct.send",
  "direct.block",
  "workspace.trust.read",
  "workspace.trust.request",
  "workspace.trust.restrict",
];

export interface CapabilityMetadata {
  readonly description: string;
  readonly mcp: Readonly<Record<McpAccessLevel, readonly string[]>>;
}

// These doors keep their own approvals and reach. B1 adds no tags or exposure.
export const SEPARATE_CAPABILITY_DOORS = {
  app: {
    source: "packages/security-contract/src/app-publication.ts",
    reason: "Owner-approved data capabilities, independent of local operation metadata.",
  },
  automationExecutor: {
    source: "packages/automation-executor/src",
    reason: "Executor steps retain their configured reach and approval checks.",
  },
  shareLink: {
    source: "services/share-web/src/remoteMcp.ts",
    reason:
      "Credential, selector, version, generation, and live-host checks; adoption is a separate reviewed change.",
  },
} as const;

const ADMIN_COLLECTION_ACCESS = {
  view: ["dohc_collection_access"],
  comment: ["dohc_collection_access"],
  edit: ["dohc_collection_access"],
} as const;

const publishAppTool = {
  owner: ["dohc_publish_app"],
  view: ["dohc_publish_app"],
  comment: ["dohc_publish_app"],
  edit: ["dohc_publish_app"],
};

// Omitted MCP levels offer no tool.
function capability(
  description: string,
  exposure: { mcp?: Partial<Record<McpAccessLevel, readonly string[]>> } = {},
): CapabilityMetadata {
  return { description, mcp: { owner: [], view: [], comment: [], edit: [], ...exposure.mcp } };
}

const LISTED_CAPABILITIES = {
  // withDeclaredTools adds the MCP tools of the operations declared with these.
  "links.edges": capability("Read a bounded page of file links."),
  "links.connections": capability("Read how Collections, apps, and automations connect."),
  "links.in": capability("Read documents that link to a file."),
  "links.resolve": capability("Resolve links from one document."),
  "drawing.read": capability("Read a drawing's elements, as an open canvas holds them."),
  "drawing.create": capability("Create a drawing, optionally with elements."),
  "drawing.edit": capability("Add, change, or delete a drawing's elements."),
  "inbox.list": capability("List items in the workspace's Incoming folder."),
  "inbox.add": capability("Add a note or link to the workspace's Incoming folder."),
  "inbox.archive": capability("Mark an item in the workspace's Incoming folder as Archived."),
  "inbox.move": capability(
    "Move an item in the workspace's Incoming folder, with any attachments it links there, into an owned folder.",
  ),
  "workspace.search": capability(
    "Search pages, Collections, records, and chats in the owning workspace.",
  ),
  "settings.user.read": capability("Read this computer's user settings."),
  "settings.user.reload": capability("Reload and apply this computer's user settings file."),
  "settings.user.write": capability("Save changes to this computer's user settings."),
  "agent.color.set": capability(
    "Choose a personal color for an agent shown in the admitted workspace.",
  ),
  "app.phone.retry": capability("Try again to send an app to your phones."),
  "app.pin.set": capability("Pin or unpin an app in this computer's sidebar."),
  "chat.archive.set": capability(
    "Archive or unarchive a chat in this computer's sidebar for the admitted workspace.",
  ),
  "app.intake.publish": capability(
    "Review, publish, receive submissions from or end a form link in the original home window.",
  ),
  "app.view": capability(
    "Open, theme or close an approved app in a tab of the admitted workspace.",
  ),
  "browser.view": capability(
    "Open, move through or close a web page on a canvas of the admitted workspace.",
  ),
  "app.work.summary.set": capability(
    "Turn an approved app's daily work summary on or off, from the window only.",
  ),
  "app.preview": capability(
    "Preview an app awaiting the owner's review in its own window, on temporary data.",
  ),
  "visual.preview": capability(
    "Show HTML from the admitted workspace in a sandboxed frame with no network or workspace access.",
  ),
  "settings.agents.order": capability(
    "Change the order of the agents in this computer's user settings.",
  ),
  "settings.user.file.open": capability(
    "Open this computer's user settings file in the system editor.",
  ),
  "settings.workspace.file.open": capability(
    "Open the admitted workspace's settings file in the system editor.",
  ),
  "settings.workspace.read": capability("Read the admitted workspace's settings."),
  "settings.workspace.update": capability("Update the admitted workspace's settings."),
  "file.create": capability("Create a workspace file, optionally refusing an existing path."),
  "file.zip.export": capability("Export workspace files to a user-selected zip archive."),
  "document.file.export": capability("Export supplied document content to a user-selected file."),
  "file.import": capability("Import native picks or screened dropped files into a workspace."),
  "file.text.read": capability("Read workspace text with its content hash for editing."),
  "file.text.write": capability("Save workspace text if its expected content hash still matches."),
  "file.asset.write": capability("Write an image attachment inside a writable workspace."),
  "file.image.pick": capability(
    "Read user-selected images for insertion into a writable workspace.",
  ),
  "file.external.open": capability("Open a contained workspace file with its system application."),
  "file.reveal": capability("Show a contained workspace path in the system file manager."),
  "explorer.menu.read": capability("Read the actions the Explorer offers for a path."),
  "access.object.read": capability("Read observed grants covering an object."),
  "access.sharing.read": capability("Page observed granted and received shares."),
  "access.refresh": capability("Request paced Sharing observations through the desktop or CLI."),
  "cloud.connect.link.take": capability(
    "Take the server a dohc://connect link named, for the window it brought forward.",
  ),
  "share.handoff.status.read": capability(
    "Read the pending dohc://open handoff status on this computer.",
  ),
  "share.handoff.accept": capability("Accept the pending dohc://open handoff on this computer."),
  "share.handoff.retry": capability("Retry the pending dohc://open handoff on this computer."),
  "share.handoff.dismiss": capability("Dismiss the pending dohc://open handoff on this computer."),
  "share.mount.add": capability("Mount a received share in a writable host workspace."),
  "share.mounts.refresh": capability(
    "Pull changes into every share mount in a writable host workspace.",
  ),
  "share.mount.remove": capability("Remove a received share mount from a writable host workspace."),
  "share.view.open": capability(
    "Open a share code as a received-share workspace in an empty chosen folder.",
  ),
  "share.proposals.list": capability("List change proposals sent to a workspace you shared."),
  "share.proposal.read": capability("Read the files in a change proposal."),
  "share.proposal.file.read": capability("Read a change proposal file preview."),
  "share.proposal.settle": capability("Accept or decline a change proposal."),
  "share.proposal.submit": capability("Send a change proposal from a received share."),
  "share.direct.writes.push": capability("Push direct writes from a received share."),
  "share.proposals.sent.list": capability("List change proposals you sent from a received share."),
  "share.proposal.withdraw": capability("Withdraw a change proposal you sent."),
  "group.share": capability("Share a workspace Group."),
  "group.joined.list": capability("Read joined Groups for the requested Group identities."),
  "group.shares.list": capability("List Group grants and invitations for this workspace."),
  "group.join": capability("Join a shared Group in this workspace."),
  "group.leave": capability("Leave a shared Group in this workspace."),
  "share.live.documents.list": capability("List the owner's live documents.", {
    mcp: { owner: ["dohc_list_live_documents"] },
  }),
  "share.live.refusals.list": capability("List live document refusals."),
  "share.live.retry": capability("Retry live editing for a share."),
  "share.create": capability("Create a share for a named recipient."),
  "share.canvas.create": capability("Share a canvas, its Room and chosen lists with one person.", {
    mcp: { owner: ["dohc_share_canvas"] },
  }),
  "share.link.create": capability("Create a new share from paths or a version with a share link."),
  "share.link.add": capability("Add a share link to an existing share."),
  "share.links.list": capability("List the workspace's share links."),
  "share.link.access.set": capability("Change a share link's access level."),
  "share.link.rotate": capability("Rotate a share link."),
  "share.link.revoke": capability("Revoke a share link."),
  "share.link.agents.list": capability("List the agents connected through a share link.", {
    mcp: { owner: ["dohc_list_link_agents"] },
  }),
  "share.link.agent.disconnect": capability("Disconnect one agent from a share link.", {
    mcp: { owner: ["dohc_disconnect_link_agent"] },
  }),
  "share.discussion.read": capability("Read a share's discussion."),
  "share.discussion.post": capability("Post to a share's discussion."),
  "share.discussion.message.delete": capability("Delete a discussion message."),
  "share.discussion.principal.block": capability("Block a principal from a discussion."),
  "share.discussion.principal.unblock": capability("Unblock a principal from a discussion."),
  "share.discussion.pause": capability("Pause a share's discussion."),
  "share.discussion.resume": capability("Resume a share's discussion."),
  "share.grant.promote": capability("Promote a share grant."),
  "share.grant.access.set": capability("Change a person's access on a share.", {
    mcp: { owner: ["dohc_set_share_level"] },
  }),
  "share.grant.invitation.resend": capability("Email a person their share invitation again."),
  "share.grant.revoke": capability("Revoke a share grant.", {
    mcp: { owner: ["dohc_end_share"] },
  }),
  "share.live.document.stop": capability("Stop live editing for a document.", {
    mcp: { owner: ["dohc_stop_live_editing", "dohc_stop_again"] },
  }),
  "share.live.document.resume": capability("Resume live editing for a document."),
  "share.live.document.retry": capability(
    "Try once more to send a document's edits the server refused.",
    { mcp: { owner: ["dohc_retry_kept_edits"] } },
  ),
  "share.live.document.recovery.save": capability(
    "Save a document's edits the server refused next to its file.",
    { mcp: { owner: ["dohc_save_recovery_copy"] } },
  ),
  "share.live.document.recovery.list": capability(
    "List the recovery packages kept on this computer that have no readable copy.",
  ),
  "share.list": capability("List shares for the connected account."),
  "share.received.read": capability("Read a received share."),
  "share.revoke": capability("Remove a share."),
  "share.leave": capability("Leave a share someone else made, or clear one they ended."),
  "share.revoke.undo": capability("Undo a share removal."),
  "share.discussion.activity.wait": capability("Wait for share discussion activity."),
  "share.discussion.activity.cancel": capability("Cancel a share discussion activity wait."),
  "share.skips.dismiss": capability("Acknowledge skipped changes in a received share."),
  "app.member.list": capability(
    "List the apps members can open in a workspace and whether members may share apps.",
  ),
  "app.member.inspect": capability(
    "Show a Member app's author, Collection access, and source files.",
  ),
  "app.member.share": capability("Share a Personal app with a workspace's members, or update it."),
  "app.member.source": capability("Read one source file of a Member app."),
  "app.member.fork": capability("Copy a Member app's source into a new Personal app."),
  "app.member.promote": capability(
    "Copy a Member app's source into a new folder of an owned workspace, to publish it.",
  ),
  "app.member.withdraw": capability("Stop sharing a Member app with a workspace."),
  "app.member.sharing": capability("Turn members' app sharing on or off."),
  "members.list": capability(
    "List a workspace's people, invites, removed accounts, member level, and invite link.",
    {
      mcp: {
        owner: ["dohc_members"],
        view: ["dohc_members"],
        comment: ["dohc_members"],
        edit: ["dohc_members"],
      },
    },
  ),
  "members.folder.rule": capability("Set or clear access to a workspace folder.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.folder.marker.remove": capability("Remove an unreadable or unknown folder marker.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.invite": capability("Invite someone to a workspace by email.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.level.set": capability(
    "Set what every member can do in a workspace: View, Comment, or Edit.",
    {
      mcp: {
        owner: ["dohc_members"],
        view: ["dohc_members"],
        comment: ["dohc_members"],
        edit: ["dohc_members"],
      },
    },
  ),
  "members.group.rule": capability(
    "Show or set what members can do in one Group: post, view, or nothing.",
    {
      mcp: {
        owner: ["dohc_members"],
        view: ["dohc_members"],
        comment: ["dohc_members"],
        edit: ["dohc_members"],
      },
    },
  ),
  "members.role.set": capability("Make a member an admin, or an admin a member.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.remove": capability("Remove a person or an invite from a workspace.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.readmit": capability("Let a removed account back into a workspace.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.link.change": capability("Turn a workspace's invite link on or off, or reset it.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.end": capability("End membership of a workspace for everyone.", {
    mcp: {
      owner: ["dohc_members"],
      view: ["dohc_members"],
      comment: ["dohc_members"],
      edit: ["dohc_members"],
    },
  }),
  "members.leave": capability("Leave a workspace you are a member or an admin of."),
  "share.copy.read": capability(
    "Read one owned grant's share code and named-account invite link.",
    { mcp: { owner: ["dohc_read_share_copy"] } },
  ),
  "share.access.read": capability("Check the current user's received share access."),
  "share.direct.writes.feedback": capability(
    "Subscribe to and acknowledge shared-view write feedback.",
  ),
  "share.view.refresh": capability("Pull changes into a received share."),
  "share.capture.notice.dismiss": capability("Dismiss a received share's capture Notice."),
  "share.access.saved.dismiss": capability("Dismiss a joined workspace's recovery folder Notice."),
  "share.restore.pending.read": capability("Read unfinished Stop and restore progress."),
  "share.restore.pending.dismiss": capability("Dismiss unfinished Stop and restore progress."),
  "capture.recovery.read": capability("Read capture recovery status."),
  "capture.held.retry": capability("Retry recording the outside edit to a held file."),
  "capture.recovery.clear": capability("Clear a capture recovery notice persistently."),
  "capture.outside.read": capability("List live notes whose file changed outside dohc."),
  "capture.outside.keep": capability(
    "Keep a live note's outside change as a copy and put the note's text back in its file.",
    { mcp: { owner: ["dohc_keep_outside_change"] } },
  ),
  "capture.history.retry": capability("Restart History recording that stopped."),
  "capture.secret.retry": capability(
    "Retry saving protected files that wait on the workspace secret key.",
  ),
  "file.observation.retry": capability("Retry reading a workspace's file changes."),
  "version.list": capability("List workspace versions.", {
    mcp: { owner: ["dohc_list_versions"] },
  }),
  "version.create": capability("Create a workspace version.", {
    mcp: { owner: ["dohc_create_version"] },
  }),
  "version.switch": capability("Switch workspace versions.", {
    mcp: { owner: ["dohc_switch_version"] },
  }),
  "version.compare": capability("Compare workspace versions.", {
    mcp: { owner: ["dohc_compare_version"] },
  }),
  "version.merge": capability("Merge a workspace version.", {
    mcp: { owner: ["dohc_merge_version"] },
  }),
  "version.update": capability("Update a workspace version from Main.", {
    mcp: { owner: ["dohc_update_version"] },
  }),
  "version.archive": capability("Archive or restore a workspace version.", {
    mcp: { owner: ["dohc_archive_version"] },
  }),
  "version.conflicts.list": capability("List version conflicts.", {
    mcp: { owner: ["dohc_list_version_conflicts"] },
  }),
  "version.conflict.resolve": capability("Resolve a version conflict.", {
    mcp: { owner: ["dohc_resolve_version_conflict"] },
  }),
  "file.kept.list": capability("List kept file copies.", {
    mcp: {
      owner: ["dohc_list_kept_copies"],
      view: ["dohc_list_kept_copies"],
      comment: ["dohc_list_kept_copies"],
      edit: ["dohc_list_kept_copies"],
    },
  }),
  "file.kept.save": capability("Save a kept copy beside its file.", {
    mcp: { owner: ["dohc_save_kept_copy"] },
  }),
  "file.protected.restore": capability(
    "Write back a protected file's change that a sync replaced, kept on this computer.",
  ),
  "file.protected.discard": capability("Remove a protected file's kept change for good.", {
    mcp: { owner: ["dohc_discard_protected_copy"] },
  }),
  "file.retained.list": capability(
    "List old file copies kept on a drive that cannot tell whether a program uses them.",
    { mcp: { owner: ["dohc_list_retained_copies"] } },
  ),
  "file.retained.delete": capability(
    "Delete listed old file copies after accepting that a program still using one may lose its next write.",
    { mcp: { owner: ["dohc_delete_retained_copies"] } },
  ),
  "search.start": capability("Start a streamed workspace search."),
  "search.cancel": capability("Cancel a streamed workspace search."),
  "crash.read": capability("Read a crash report on this computer."),
  "crash.dismiss": capability("Dismiss a crash report."),
  "crash.mark": capability("Mark a crash report read, so its toast does not show again."),
  "crash.send": capability("Send a confirmed crash report."),
  "collection.copies.left.read": capability(
    "Read which workspaces hold offline Collection copies an account change could not remove.",
  ),
  "collection.copies.left.remove": capability(
    "Try again to remove the offline Collection copies an account change left.",
  ),
  "window.old.read": capability(
    "Read whether this window was left showing a workspace it can no longer edit, and whether another window shows it.",
  ),
  "window.old.go": capability(
    "Bring the other window that shows this window's workspace to the front.",
  ),
  "diagnostics.read": capability("Read diagnostics about this computer's dohc."),
  "diagnostics.save": capability("Save diagnostics to a file the person picks."),
  "reports.notice.read": capability("Read which reports the notice must name."),
  "reports.notice.acknowledge": capability("Record that a window showed the notice about reports."),
  "reports.error.send": capability("Report an error a dohc window met."),
  // Privacy only. No agent door reads or changes the usage record.
  "usage.read": capability("Read this computer's usage record."),
  "usage.clear": capability("Clear this computer's usage record."),
  "usage.switch": capability("Turn this computer's usage record on or off."),
  "usage.start": capability("Set aside a usage record dohc cannot read, and start a new one."),
  "usage.restore": capability("Restore the usage record set aside last."),
  "chat.dispatch.notices.read": capability("Read notices about agent replies."),
  "chat.dispatch.notice.dismiss": capability("Dismiss a notice about agent replies."),
  "chat.dispatch.pause.read": capability("Read whether agent replies are paused on this computer."),
  "chat.dispatch.pause.switch": capability("Pause or resume agent replies on this computer."),
  "chat.wakes.retry": capability(
    "Try again to start this computer's agents for messages from your phone.",
  ),
  "agent.ask.prepare": capability("Preview selected evidence for a private question."),
  "agent.ask.send": capability("Ask your own agent a private question about a canvas."),
  "agent.ask.stop": capability("Stop your private request."),
  "agent.run.retry": capability(
    "Run an agent's stopped request in a conversation again, as Try again does.",
  ),
  "agent.listening.read": capability(
    "Read which agents you run are waiting for messages on this computer.",
  ),
  "agent.secret.issue": capability(
    "Make a new secret for an agent you run, which its MCP config carries.",
  ),
  "agent.secret.read": capability("Read which agents you run have a secret on this computer."),
  "agent.thread.canvas.manage": capability("Connect, move, or disconnect a thread on this device."),
  "agent.thread.canvas.open": capability("Open a linked canvas thread in T3 Code."),
  "agent.thread.canvas.read": capability("Read your linked canvas threads and their questions."),
  "agent.thread.canvas.send": capability("Send a message or answer to your linked canvas thread."),
  "agent.thread.connect": capability(
    "Connect one of your agents to its own thread in another tool.",
  ),
  "agent.thread.lines.read": capability(
    "Read what your agents' threads are doing with the messages dohc forwarded.",
  ),
  "agent.thread.open": capability("Open one of your agents' threads in its own tool."),
  "agent.thread.question.answer": capability(
    "Answer a question one of your agents' threads asks you in its own tool.",
  ),
  "agent.thread.question.read": capability(
    "Read a question one of your agents' threads asks you in its own tool.",
  ),
  "agent.thread.read": capability("Read which thread one of your agents is connected to."),
  "agent.thread.t3code.allow": capability("Allow dohc in T3 Code on this computer."),
  "agent.thread.t3code.list": capability("List your projects, threads, and models in T3 Code."),
  "agent.thread.t3code.start": capability("Start a thread in T3 Code for an agent you add."),
  "agent.thread.tool.list": capability(
    "List your conversations in Claude Code, Codex, or OpenCode in a workspace's folder.",
  ),
  "agent.thread.t3code.read": capability(
    "Read whether dohc is allowed in T3 Code on this computer.",
  ),
  "agent.personal.read": capability("Read the personal agents of your server account."),
  "agent.personal.change": capability(
    "Rename, recolor, change the reach of, sign out, or remove a personal agent.",
  ),
  "automation.host.read": capability("Read the computer that runs schedules."),
  "automation.host.choose": capability("Choose the computer that runs schedules."),
  "automation.host.takeover": capability("Take over scheduled work."),
  "notice.list": capability("List Notices rows and where each opens.", {
    mcp: {
      owner: ["dohc_list_notices"],
      view: ["dohc_list_notices"],
      comment: ["dohc_list_notices"],
      edit: ["dohc_list_notices"],
    },
  }),
  "notice.mark": capability("Mark Notices."),
  "document.typing.kept.list": capability("List typing kept for workspaces no longer in the list."),
  "document.typing.kept.dismiss": capability(
    "Delete typing kept for a workspace no longer in the list.",
  ),
  "automation.schedule.run": capability("Run a skipped schedule."),
  "automation.notice.open": capability(
    "Find the Collection that holds an automation a Notice names.",
  ),
  "automation.notice.retry": capability("Retry an automation from a Notice."),
  "share.move.retry": capability("Retry updating share links after a folder move."),
  "workspace.open.failures.take": capability("Take the launch open failures held for this window."),
  "workspace.open.retry": capability("Open a folder again after a launch could not open it."),
  "chat.bookmarks.list": capability("List the local person's saved chat bookmarks."),
  "chat.bookmark.save": capability("Save a thread or message as a chat bookmark."),
  "chat.bookmark.archive": capability("Archive a saved chat bookmark."),
  "chat.thread.revision.read": capability("Read a thread's revision without marking it read."),
  "chat.decisions.list": capability("List the decisions in a thread."),
  "chat.decision.resolve": capability("Resolve a question or poll in a thread."),
  "chat.attachments.list": capability("List file attachments in a thread."),
  "chat.navigation.list": capability("List Groups and file-linked threads for chat navigation."),
  "chat.unread.list": capability("List each chat's unread message count on this computer."),
  "chat.follows.list": capability("List the local person's chat follows."),
  "chat.follow.set": capability("Set whether the local person follows a Group, thread, or author."),
  "chat.inbox.seen.mark": capability("Mark the personal chat feed seen through its head cursor."),
  "group.create": capability("Create a Group and its folder.", {
    mcp: { owner: ["dohc_create_group"], edit: ["dohc_create_group"] },
  }),
  "chat.thread.read.mark": capability("Mark a thread read through a message sequence."),
  "chat.reactions.list": capability("List a thread's reactions for the current viewer."),
  "chat.reaction.set": capability("Set the local person's reaction to added or removed."),
  "chat.message.delete": capability(
    "Delete a message in a Group or a file's Comments: your own, or any as the owner or an admin.",
    {
      mcp: {
        owner: ["dohc_members"],
        view: ["dohc_members"],
        comment: ["dohc_members"],
        edit: ["dohc_members"],
      },
    },
  ),
  "chat.message.link": capability("Make a web link to a message in a workspace that syncs."),
  "work.link.resolve": capability(
    "Find the message a work link names, in the window's workspace or another on the link's server.",
  ),
  "canvas.list": capability("List canvases in a home or a received canvas share."),
  "canvas.read": capability("Read a canvas in a home or a received canvas share."),
  "canvas.widget.place": capability(
    "Place a Markdown page, app or list on a canvas in the owning home.",
    {
      mcp: { owner: ["dohc_place_widget"] },
    },
  ),
  "canvas.widget.update": capability(
    "Change a widget's view or bounds on a canvas in the owning home, or its bounds on a canvas shared with Edit.",
  ),
  "canvas.widget.remove": capability("Remove a widget from a canvas in the owning home."),
  "browser.open": capability("Open a web page on the current private Room's canvas.", {
    mcp: { owner: ["dohc_browser_open"] },
  }),
  "browser.status": capability("List the web pages open on the current private Room's canvas.", {
    mcp: { owner: ["dohc_browser_status"] },
  }),
  "browser.navigate": capability("Load another address in a web page on this Room's canvas.", {
    mcp: { owner: ["dohc_browser_navigate"] },
  }),
  "browser.snapshot": capability("Read a web page on this Room's canvas, with a picture.", {
    mcp: { owner: ["dohc_browser_snapshot"] },
  }),
  "browser.act": capability(
    "Click, type, choose, press or scroll in a web page on this Room's canvas.",
    {
      mcp: { owner: ["dohc_browser_act"] },
    },
  ),
  "browser.wait": capability(
    "Wait for a web page on this Room's canvas to load or show something.",
    {
      mcp: { owner: ["dohc_browser_wait"] },
    },
  ),
  "browser.close": capability("Pause a web page on this Room's canvas, keeping its card.", {
    mcp: { owner: ["dohc_browser_close"] },
  }),
  "work.reference.make": capability(
    "Make a link to a chat, thread, message, file, app, Collection or record for a chat message.",
    { mcp: { owner: ["dohc_link"] } },
  ),
  "work.reference.describe": capability(
    "Show what the work links in chat messages name, and where each opens.",
  ),
  "group.list": capability("List the Groups in this workspace.", {
    mcp: {
      owner: ["dohc_list_groups"],
      view: ["dohc_list_groups"],
      comment: ["dohc_list_groups"],
      edit: ["dohc_list_groups"],
    },
  }),
  "chat.threads.list": capability("List the threads in a Group."),
  "chat.inbox.read": capability(
    "List unread threads. For an agent, also list its unread requests: your mentions of it, its DMs, and your replies in threads it posted in.",
    { mcp: { owner: ["dohc_wait_for_messages"] } },
  ),
  "chat.show": capability("Show a thread or message and mark the thread read."),
  "chat.post": capability("Start a thread in a Group.", {
    mcp: {
      owner: ["dohc_start_group_chat"],
      comment: ["dohc_start_group_chat"],
      edit: ["dohc_start_group_chat"],
    },
  }),
  "chat.reply": capability("Reply in a thread.", {
    mcp: {
      owner: ["dohc_reply_to_chat"],
      comment: ["dohc_reply_to_chat"],
      edit: ["dohc_reply_to_chat"],
    },
  }),
  "chat.react": capability("Add your reaction to a message, or remove it if it is already there.", {
    mcp: { owner: ["dohc_react_to_chat"] },
  }),
  "chat.search": capability("Search message text and thread titles."),
  "chat.export": capability("Save threads as Markdown files, one file per thread."),
  "history.list": capability("List changes to files, newest first.", {
    mcp: {
      owner: ["dohc_list_changes"],
      view: ["dohc_list_changes"],
      comment: ["dohc_list_changes"],
      edit: ["dohc_list_changes"],
    },
  }),
  "history.operation.read": capability("Read the paths changed by one operation.", {
    mcp: { owner: ["dohc_read_operation"] },
  }),
  "history.operation.undo": capability("Undo a delete, move, or rename recorded in History.", {
    mcp: { owner: ["dohc_undo_operation"] },
  }),
  "history.agent.run.plan": capability(
    "List which files saved during an agent run can be safely undone.",
  ),
  "history.agent.run.undo": capability("Undo safe file changes saved during an agent run."),
  "history.read": capability("Print a file's text as one change left it.", {
    mcp: {
      owner: ["dohc_read_change"],
      view: ["dohc_read_change"],
      comment: ["dohc_read_change"],
      edit: ["dohc_read_change"],
    },
  }),
  "file.chats.list": capability("List chats linked to a workspace file.", {
    mcp: {
      owner: ["dohc_list_file_chats"],
      view: ["dohc_list_file_chats"],
      comment: ["dohc_list_file_chats"],
      edit: ["dohc_list_file_chats"],
    },
  }),
  "chat.read": capability("Read a chat thread.", {
    mcp: {
      owner: ["dohc_read_chat"],
      view: ["dohc_read_chat"],
      comment: ["dohc_read_chat"],
      edit: ["dohc_read_chat"],
    },
  }),
  "collection.query": capability("Query a Collection.", {
    mcp: {
      owner: ["dohc_query_collection"],
      view: ["dohc_query_collection"],
      comment: ["dohc_query_collection"],
      edit: ["dohc_query_collection"],
    },
  }),
  "collection.record.read": capability("Read one Collection record.", {
    mcp: {
      owner: ["dohc_read_record"],
      view: ["dohc_read_record"],
      comment: ["dohc_read_record"],
      edit: ["dohc_read_record"],
    },
  }),
  "collection.record.edit": capability("Edit fields on a Collection record.", {
    mcp: { owner: ["dohc_set_record_fields"], edit: ["dohc_set_record_fields"] },
  }),
  "collection.record.create": capability("Create a Collection record.", {
    mcp: { owner: ["dohc_create_record"], edit: ["dohc_create_record"] },
  }),
  "file.write": capability("Write ordinary workspace files.", {
    mcp: { owner: ["dohc_write_file"], edit: ["dohc_write_file"] },
  }),
  "file.duplicate": capability("Duplicate one workspace file with a fresh identity.", {
    mcp: { owner: ["dohc_duplicate_file"] },
  }),
  "file.move": capability("Move a workspace path.", { mcp: { owner: ["dohc_move_path"] } }),
  "file.delete": capability("Delete a workspace path.", { mcp: { owner: ["dohc_delete_path"] } }),
  "document.read": capability("Read the current Markdown, including edits in an open editor.", {
    mcp: {
      owner: ["dohc_read_document"],
      view: ["dohc_read_document"],
      comment: ["dohc_read_document"],
      edit: ["dohc_read_document"],
    },
  }),
  "document.held.read": capability(
    "Read a change dohc held: the file on disk and what saving the change would write.",
    { mcp: { owner: ["dohc_read_held_change"] } },
  ),
  "document.held.change": capability(
    "Drop or restore a held note change on the owner's computer.",
    { mcp: { owner: ["dohc_held_note_change"] } },
  ),
  "document.edit": capability(
    "Replace matching text or append Markdown through the live document.",
    { mcp: { owner: ["dohc_edit_document"], edit: ["dohc_edit_document"] } },
  ),
  "document.create": capability(
    "Create a Markdown document without overwriting an existing file.",
    { mcp: { owner: ["dohc_create_document"], edit: ["dohc_create_document"] } },
  ),
  "file.chat.start": capability("Start a chat linked to a file.", {
    mcp: {
      owner: ["dohc_start_file_chat"],
      comment: ["dohc_start_file_chat"],
      edit: ["dohc_start_file_chat"],
    },
  }),
  "automation.runs.list": capability("List an automation's runs on this computer, newest first.", {
    mcp: { owner: ["dohc_list_automation_runs"] },
  }),
  "automation.list": capability(
    "Read a Collection's automation definitions and on/off file state.",
    {
      mcp: {
        owner: ["dohc_list_automations"],
        view: ["dohc_list_automations"],
        comment: ["dohc_list_automations"],
        edit: ["dohc_list_automations"],
      },
    },
  ),
  "automation.switch": capability("Switch one automation on or off in its file.", {
    mcp: { edit: ["dohc_switch_automation"] },
  }),
  "automation.run.read": capability(
    "Show one run: what started it, what each step changed, and why it failed.",
    { mcp: { owner: ["dohc_read_automation_run"] } },
  ),
  "automation.run.retry": capability(
    "Try a failed run again. It resumes after the last step that finished.",
    { mcp: { owner: ["dohc_retry_automation_run"] } },
  ),
  "automation.run.apply": capability(
    "Apply again a change a server automation saved when a shared file did not accept it.",
  ),
  "automation.button.press": capability(
    "Press a Button field on one record, as a person clicks it in dohc.",
    {
      mcp: {
        owner: ["dohc_press_button"],
        view: ["dohc_press_button"],
        comment: ["dohc_press_button"],
        edit: ["dohc_press_button"],
      },
    },
  ),
  "automation.buttons.inspect": capability(
    "Inspect Button fields and the actions they require you to confirm.",
    {
      mcp: {
        owner: ["dohc_inspect_buttons"],
        view: ["dohc_inspect_buttons"],
        comment: ["dohc_inspect_buttons"],
        edit: ["dohc_inspect_buttons"],
      },
    },
  ),
  "dataset.list": capability("List Collections.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.describe": capability("Show a Collection's tables, fields, and operations.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.types.write": capability(
    "Write TypeScript types for a Collection's tables and operations.",
    { mcp: { owner: ["dohc_dataset"] } },
  ),
  "dataset.sql.read": capability(
    "Run a read-only SQL query or EXPLAIN QUERY PLAN against a Collection.",
    { mcp: { owner: ["dohc_dataset"] } },
  ),
  "dataset.trace.read": capability(
    "Show recent operation timings and SQL metrics for a Collection.",
    { mcp: { owner: ["dohc_dataset"] } },
  ),
  "dataset.history.list": capability("List saved operations, with values to undo edits.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.history.revision": capability("Show the saved source of one past revision.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.history.restore.prepare": capability(
    "Prepare a change that reverses one saved change.",
    { mcp: { owner: ["dohc_dataset"] } },
  ),
  "dataset.lifecycle.read": capability("Show a Collection's archive state and its apps.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.delete.preview": capability("Review what deleting a Collection affects.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.delete": capability("Permanently delete a Collection and all its data.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.archive": capability("Stop a Collection's operations and keep its records.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.restore": capability("Restore an archived Collection under its rules.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.attempts.list": capability("List pending responses that still hold a retry.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.attempt.reconcile": capability("Clear the retry of a saved pending response.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.attempt.cancel": capability("Cancel an unconfirmed pending response.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.permissions.read": capability("List app bindings and explicit data grants.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.grant.set": capability("Add or change an explicit data grant.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.defaults.set": capability(
    "Set the actions each workspace level gets in a Collection by default.",
    { mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS } },
  ),
  "dataset.grant.remove": capability("Remove an explicit data grant.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.holder.keep": capability(
    "Keep a workspace's Collections on this computer, after confirming when another computer may have them.",
  ),
  "dataset.offline.writes.read": capability(
    "Read queued offline changes saved for an owner's Collection on this computer.",
  ),
  "dataset.offline.writes.save": capability(
    "Save queued offline changes for an owner's Collection on this computer.",
  ),
  "dataset.export": capability("Save a private recovery archive of a Collection.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.recovery.prepare": capability("Check a recovery archive before restoring it.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.recovery.claim": capability("Restore a Collection from a prepared archive.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.recovery.discard": capability("Cancel a prepared recovery before it installs.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.file.upload": capability("Upload a file for a file field.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.file.read": capability("Read an uploaded file.", { mcp: { owner: ["dohc_dataset"] } }),
  "dataset.form.create": capability("Create a form app that adds records to a Collection.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.relation.choices.prepare": capability("Prepare public choices for a relation field.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.approval.read": capability("Show who approved the rules a Collection runs.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.approval.confirm": capability(
    "Approve the rules a Collection runs again as the Owner, without changing them.",
    { mcp: { owner: ["dohc_dataset"] } },
  ),
  "dataset.create": capability("Write source for a new Collection, ready to approve.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.prepare": capability("Capture existing Collection source for review.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.approve": capability("Approve prepared source.", { mcp: { owner: ["dohc_dataset"] } }),
  "dataset.discard": capability("Discard prepared source. The files stay in place.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.migration.prepare": capability("Prepare new source and migration SQL for review.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.change.ask": capability(
    "Write a prepared Collection change to a file a chat message can ask a person to apply.",
    { mcp: { owner: ["dohc_dataset"] } },
  ),
  "dataset.migration.preview": capability("Read more records a prepared migration changes.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.schema.change.prepare": capability("Prepare one field, table, or name change.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.migration.approve": capability("Apply a reviewed migration.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.migration.discard": capability("Discard a prepared migration.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.operation.invoke": capability("Run an approved operation.", {
    mcp: { owner: ["dohc_dataset"], ...ADMIN_COLLECTION_ACCESS },
  }),
  "dataset.operation.batch": capability("Run an approved operation on many records.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "dataset.operation.cancel": capability("Request cancellation of a running operation.", {
    mcp: { owner: ["dohc_dataset"] },
  }),
  "app.frontend.verify": capability(
    "Verify a candidate, a local app, or a workspace app's served bundle in dohc's sandbox against an empty ephemeral Collection.",
    { mcp: publishAppTool },
  ),
  "app.link.create": capability("Create a share link for an app.", { mcp: publishAppTool }),
  "app.personal.folder": capability(
    "Show your Personal app folder on this computer for a joined workspace or a canvas shared with you, and the apps in it.",
    { mcp: publishAppTool },
  ),
  "app.personal.offer": capability(
    "Offer a Personal app to the owner of a canvas shared with you, who reviews it before it runs.",
    { mcp: publishAppTool },
  ),
  "app.local.list": capability("List an app's publications on this computer.", {
    mcp: publishAppTool,
  }),
  "app.local.check": capability("Show an app's approval here and if its source changed.", {
    mcp: publishAppTool,
  }),
  "app.local.prepare": capability("Prepare an app to open on this computer.", {
    mcp: publishAppTool,
  }),
  "app.local.stage": capability(
    "Stage an app and its new or updated Collections locally for one owner approval.",
    { mcp: publishAppTool },
  ),
  "app.local.staged.list": capability(
    "List staged app and Collection approvals waiting on this computer.",
    { mcp: publishAppTool },
  ),
  "app.local.staged.approve": capability(
    "Apply a reviewed staged proposal, creating or updating its Collections and approving the app.",
    { mcp: publishAppTool },
  ),
  "app.local.staged.discard": capability(
    "Discard a staged app proposal on this computer without changing workspace files.",
    { mcp: publishAppTool },
  ),
  "app.island.update": capability(
    "Check for, or write and stage for review, an update of the workspace's Workshop Island to the one this dohc ships.",
    { mcp: publishAppTool },
  ),
  "app.local.launch": capability("Get a local URL for an approved app.", { mcp: publishAppTool }),
  "app.publication.list": capability("List an app's shared publications.", { mcp: publishAppTool }),
  "app.publication.readiness": capability(
    "Read what a workspace app gives each member now: whether it opens and which actions they can run.",
    { mcp: publishAppTool },
  ),
  "app.publication.prepare": capability("Prepare an app for a share link.", {
    mcp: publishAppTool,
  }),
  "app.publication.approve": capability("Publish a prepared app.", { mcp: publishAppTool }),
  "app.publication.deploy": capability(
    "Verify and publish an app on its share link in one step, asking for review when its access changes.",
    { mcp: publishAppTool },
  ),
  "app.publication.rollback": capability(
    "Put an app link's previous version back live, asking for review when its access changes.",
    { mcp: publishAppTool },
  ),
  "app.publication.cancel": capability("Discard a prepared app before approval.", {
    mcp: publishAppTool,
  }),
  "app.publication.withdraw": capability("Stop a shared publication.", { mcp: publishAppTool }),
  "app.collection.revoke": capability("Remove a shared publication's Collection access.", {
    mcp: publishAppTool,
  }),
  "app.publication.reactivation.review": capability(
    "Prepare a stopped publication to publish again.",
    { mcp: publishAppTool },
  ),
  "app.responses.list": capability("List responses link holders sent through a share link."),
  "app.responses.undo": capability("Remove responses link holders sent through a share link."),
  "app.users.list": capability("List the people who signed in to the apps on a share link.", {
    mcp: publishAppTool,
  }),
  "app.users.remove": capability(
    "Remove a person who signed in to the apps on a share link, and sign them out.",
    { mcp: publishAppTool },
  ),
  "workspace.list": capability("List registered workspaces.", {
    mcp: {
      owner: ["dohc_list_workspaces"],
      view: ["dohc_list_workspaces"],
      comment: ["dohc_list_workspaces"],
      edit: ["dohc_list_workspaces"],
    },
  }),
  "workspace.sync.stop": capability("Stop this device's workspace sync.", {
    mcp: { owner: ["dohc_stop_workspace_sync"] },
  }),
  "workspace.status": capability("Read workspace sync status.", {
    mcp: {
      owner: ["dohc_workspace_status"],
      view: ["dohc_workspace_status"],
      comment: ["dohc_workspace_status"],
      edit: ["dohc_workspace_status"],
    },
  }),
  "file.list": capability("List workspace files.", {
    mcp: {
      owner: ["dohc_list_files"],
      view: ["dohc_list_files"],
      comment: ["dohc_list_files"],
      edit: ["dohc_list_files"],
    },
  }),
  "file.read": capability("Read settled file content.", {
    mcp: {
      owner: ["dohc_read_file"],
      view: ["dohc_read_file"],
      comment: ["dohc_read_file"],
      edit: ["dohc_read_file"],
    },
  }),
  "file.search": capability("Search workspace file content.", {
    mcp: {
      owner: ["dohc_search_files"],
      view: ["dohc_search_files"],
      comment: ["dohc_search_files"],
      edit: ["dohc_search_files"],
    },
  }),
  "folder.create": capability("Create a workspace folder.", {
    mcp: { owner: ["dohc_create_directory"] },
  }),
  "app.detect": capability("Find apps in workspace source.", {
    mcp: {
      owner: ["dohc_detect_apps"],
      view: ["dohc_detect_apps"],
      comment: ["dohc_detect_apps"],
      edit: ["dohc_detect_apps"],
    },
  }),
  "app.create": capability("Create app source in the workspace.", {
    mcp: { owner: ["dohc_create_app"] },
  }),
  "app.test": capability("Check an app in the workspace.", {
    mcp: {
      owner: ["dohc_test_app"],
      view: ["dohc_test_app"],
      comment: ["dohc_test_app"],
      edit: ["dohc_test_app"],
    },
  }),
  "data.import": capability("Import data into the local database.", {
    mcp: { owner: ["dohc_import_data"] },
  }),
  "data.import.undo": capability("Remove an unchanged database imported during this app run."),
  "data.query": capability("Query the local database.", {
    mcp: {
      owner: ["dohc_query_database"],
      view: ["dohc_query_database"],
      comment: ["dohc_query_database"],
      edit: ["dohc_query_database"],
    },
  }),
  "document.shared.admission.wait": capability(
    "Wait until a shared document is ready for live editing.",
  ),
  "document.typing.recovery": capability("Keep and recover typing during an outage."),
  "document.aside.list": capability("Read the edits this computer set aside."),
  "document.aside.write": capability("Write an edit this computer set aside to disk."),
  "document.aside.remove": capability("Remove an edit this computer set aside."),
  "document.aside.move": capability("Move the edits this computer set aside with a rename."),
  "document.draft.discard": capability("Discard the recovery copy of a set-aside draft."),
  "document.draft.list": capability("Read saved live drafts for review."),
  "document.save.retry": capability("Try again to save an open document to its file."),
  "document.image.add": capability("Store an image for the Sketch open in this window."),
  "workspace.copy.preview": capability(
    "Preview what a copy of this workspace into a new, unsynced one holds.",
  ),
  "workspace.copy.create": capability(
    "Copy this workspace's current work into a new, unsynced workspace.",
  ),
  "workspace.name.suggest": capability(
    "Suggest a new workspace's folder name that is free in a location dohc offered.",
  ),
  "device.motion.read": capability("Read this computer's reduced-motion preference."),
  "device.update.check": capability("Check for a dohc update."),
  "device.update.download": capability("Download the dohc update the last check found."),
  "device.update.install": capability("Restart dohc into the downloaded update."),
  "device.ended.copy.preview": capability(
    "Check that a received copy's share or membership ended, and list its files that may exist only on this computer.",
  ),
  "device.ended.copy.trash": capability(
    "Move a received copy whose share or membership ended to this computer's trash.",
  ),
  "device.ended.copy.keep": capability(
    "Keep the files of a received copy whose share or membership ended as the person's own folder.",
  ),
  "device.privacy.open": capability("Open macOS privacy settings at Files & Folders."),
  "account.delete.preview": capability(
    "Review what deleting the connected server account removes.",
  ),
  "account.delete": capability("Delete the connected server account with its password."),
  "account.usage.read": capability(
    "Read what the connected server account stores against its plan's limits.",
  ),
  "account.homes.list": capability(
    "List the homes the connected server account owns that this computer hasn't opened.",
  ),
  "workspace.secrets.list": capability(
    "List the names, usages, and allowed hosts of this workspace's sealed secrets.",
  ),
  "workspace.secrets.set": capability("Save or replace a sealed secret for this workspace."),
  "workspace.secrets.delete": capability("Delete a sealed secret from this workspace."),
  "workspace.webhooks.list": capability(
    "List incoming webhook metadata and recent deliveries for this workspace.",
  ),
  "workspace.webhooks.create": capability(
    "Create an incoming webhook URL for a private Collection in this workspace.",
  ),
  "workspace.webhooks.update": capability(
    "Rename, pause, or resume an incoming webhook in this workspace.",
  ),
  "workspace.webhooks.rotate": capability(
    "Rotate an incoming webhook token, invalidating its previous URL.",
  ),
  "workspace.webhooks.delete": capability("Delete an incoming webhook from this workspace."),
} as const;

// Each declared operation and write adds its MCP tool to its capability. A tool
// that repeats a listed one or another declaration's fails at load. The desktop
// operation tables refuse a repeated IPC name.
function withDeclaredTools<Listed extends Readonly<Record<string, CapabilityMetadata>>>(
  listed: Listed,
  ...families: readonly Readonly<
    Record<
      string,
      (OperationDeclaration | WriteDeclaration) & { readonly capabilityId: keyof Listed }
    >
  >[]
): Listed {
  const joined: Record<string, CapabilityMetadata> = { ...listed };
  const tools = new Set(Object.values(listed).flatMap((meta) => Object.values(meta.mcp).flat()));
  for (const family of families) {
    for (const [name, { capabilityId, mcp }] of Object.entries(family)) {
      const id = capabilityId as string;
      const meta = joined[id];
      if (!meta) throw new Error(`${name} names an unknown capability ${id}.`);
      if ("none" in mcp) continue;
      if (tools.has(mcp.tool)) throw new Error(`${mcp.tool} is declared twice.`);
      tools.add(mcp.tool);
      joined[id] = {
        ...meta,
        mcp: {
          ...meta.mcp,
          ...Object.fromEntries(mcp.levels.map((level) => [level, [...meta.mcp[level], mcp.tool]])),
        },
      };
    }
  }
  return joined as Listed;
}

export const CAPABILITIES = withDeclaredTools(
  LISTED_CAPABILITIES,
  ...Object.values(DECLARATION_FAMILIES),
  ...Object.values(WRITE_DECLARATION_FAMILIES),
);

export type CapabilityId = keyof typeof CAPABILITIES;
