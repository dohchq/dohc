# Security boundaries

Use this reference when changing sharing, app execution, datasets, or automations.
The product invariants remain in [AGENTS.md](../../AGENTS.md).

## Grants authorize each action

The relay owns share selectors, grants, and link credentials. It derives authority
server-side and checks current access at reads and authoritative commits.
Browser identities provide provenance, not additional authority.
See the [grant transitions](share-grants.md) when changing generations or credentials.

Share-web exchanges a link secret for a scoped relay capability. It has no standing
workspace authority and does not read relay storage directly. Keep generic public
refusals, origin checks, and credential isolation.
Every link route, the live routes included, takes that capability as
`Authorization: LinkCapability <capability>`, so the relay never reads one as
another kind of credential.
The [operations reference](../../services/share-web/README.md) defines deployment controls.

A person the owner named on a file share may also open its link in dohc, which gives them a grant under the link. While their named grant is current, the grant under the link authorizes nothing: the named grant alone sets their level, even when the link's is higher, and gives what only a named person gets. An email invitation counts once their account claims it. Once the name ends, the grant under the link counts again, as a link's (`validateCurrentShareGrant` in `services/sync-relay/src/shareAuthorization.ts`). A canvas share takes no link.

## An owner reads their workspace in a browser with their own sign-in

The owner signs in on share-web with their email and password. That makes a
`browser` session, which share-web keeps in its host-only cookie. For the owner,
share-web forwards that cookie to the relay with its own origin and the relay
exchange key. The page names the workspace
with `Authorization: DohcOwner <workspace>`. The relay finds the person from the
cookie, checks that they own the workspace and that the account isn't fenced,
and gives them the owner's reach. Secret files, ignored files, and folder markers
stay hidden. The owner holds no share or grant, so the relay checks ownership
again on every read.

This is the one place a browser session carries authority: the owner's browser
reads what the owner's computer reads. It reaches only the link read routes
(`/sync/link/share`, `current`, `log`, and `blobs`) and the list of the
workspaces the account owns at `/sync/members/workspaces`, which lists no other
workspace. It also reaches the named-chat routes for the workspace's Groups and
file Comments. The owner posts there only as a person, under the relay's own
`relay:owner-browser:` origin, and deletes any message there. A new owner post wakes the
owner's agents as the phone's does, in the append's transaction, after the relay
checks ownership again. A share recipient's or link holder's post never wakes them, and an
agent message counts only from the owner's own computers. Only the owner's
scheme reaches `/sync/named-chat/wakes`, which answers each wake's state and
agent name for one owner post in the named Group or file, never a computer.
A share recipient or link holder gets the 404 an unknown share gets. The owner's browser
edits a page live as the owner's phone does, through the page open and the
one-use ticket for `/sync/workspaces/<id>/live/owner`, without the phone's Show
on phone switch. Its edits are the owner's own and never an agent's, and the
relay checks its sign-in every minute. The owner's browser also reads and edits
the workspace's transactional Collections through `/sync/live/named-collections`
(standard table read, edit, create, delete, and relation lookups only — never
custom actions, bulk operations, webhooks, or raw SQL), re-checking ownership
and account fence standing on every read and commit. `/sync/live/named-canvases`
opens one of the owner's canvases: its layout, its Room's ID, and where each work
reference on it leads. It takes only a workspace ID and a canvas ID, resolves only
references that layout holds, and names only files the owner's file reads show. It
gives no app an address. It checks the session
again, then checks ownership and builds the whole answer in one read. It refuses
an intake workspace. The answer names its account, so a page opened by one account
shows nothing answered for another. `/sync/<id>/ops/searchWorkspace` searches the home's Markdown pages
on the server's copy, as the owner's phone does. It needs Show on phone, because turning that off
promises that the server opens no copy for the account. Only the verified owner learns that the setting is
why search is off. After its last check of the session, ownership, account fence, intake and setting, it drops a
result whose path no longer holds the page that was indexed, and says the answer is incomplete. A share
recipient or link holder gets the 404 a missing home gets.
The owner's browser also lists the devices
its own account is signed in on and signs one of them out, so a lost phone can be
removed from any browser. That takes a `browser` session through share-web and
only `/sync/live/named-account-devices` and its `/remove`; share-web admits only
its own origin's pages there, not a sibling host's. The relay takes the account
and the asking device from the cookie. Another account's device answers like one
that doesn't exist, and no answer holds a session token. The other account
routes, settings, and sharing still refuse a cookie. A
browser can't read General, direct messages, or agent chats. Each new read checks the session
again, so signing the browser out ends its access. A history read already
waiting for changes does not check the session again, so it can return the
changes made during its wait.

## An automation notifies someone who has an included list only through operations

A notice carries what its text read, so it is a way to read the list. Someone who
cannot view the list's folder gets one only when all of this holds:

- They hold a data grant on the list through one canvas share made to them by name.
  A grant opened from a share link never counts.
- The list is active and dohc generated its operations.
- For every table the run touches, that share's granted reads show every record and
  every field. A read limited to a person's own records does not count, and neither
  does an operation that only adds or changes records.
- The automation uses only that list, runs no code or action, reads no web response,
  and its formulas name only records and dohc's own helpers. A formula dohc cannot
  follow does not count.

Only the workspace's server sends these. The run checks when the text is written and
again before it sends. A saved notice whose text was written while the person could
not read it is never sent to them. The server then asks the dataset host again, as
that person, in the transaction that stores the notice (`noticeShare` in
`services/sync-relay/src/datasetAutomations.ts`). No request can name a list this way.
The stored notice names the canvas share and no file or record. When any check fails,
the step stops for the owner, as it does for anyone who cannot view the list. A
notice already delivered stays with its person when their operations narrow.

## A person invited by name edits a Collection's records in a browser

`/sync/live/named-collections` takes a `browser` session's cookie only from
share-web, with its origin and the relay exchange key. It refuses a request that
also sends `Authorization`, and a phone or desktop session. The request names
either one invitation (`grantId`) or, for a workspace owner, one owned workspace
(`workspaceId`). For an invitation, the relay accepts it only when that grant is
the caller's own, made to them by name, and not one they joined through a link.
For an owner, it verifies ownership and fence standing on admission, inside
each read and write, and after the write. The Collection authority is the
dataset host's for that grant (or owner): the owner's data grant for it plus
the workspace's defaults, limited to standard table reads, field edits, record
creation, record deletion, and relation option lookups (excluding `bulk`
operations, custom actions, webhooks, and raw SQL). Collection writes need
Edit: below Edit, only the granted read-only operations run. A link, a redeemed
link, or a form gains nothing here. The route answers only seven operations: listing
Collections, describing one, reading records, changing one field of one record,
creating a record, deleting a record, and listing relation options. It reads
and changes records only through the non-bulk operations the Collection's rules
declare. Custom actions, webhooks, bulk operations, and raw SQL stay off this
route. Streaming attachment upload and download use dedicated routes
(`/api/named/collection-attachment/{upload,read}` ->
`/sync/live/named-collection-attachment/{upload,read}`) under the same browser
session, ownership/invitation, and fence checks; downloads stream with
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: sandbox` so attachments cannot execute on the viewer
origin.

For link-app sign-in, `/sync/link/app-publications/:id/sign-in/account` is the
single narrow link route that accepts the browser account cookie (forwarded by
share-web with `Origin`, relay exchange key, and explicit `expectedUserId`).
The relay verifies the browser session from a cookie-only synthetic request,
requires `caller.userId === expectedUserId` (returning 409 on account switch),
looks up the verified email server-side, re-checks the session and live
publication, and issues the same scoped `appUserId` as emailed codes.

## A desktop agent reads a canvas shared by name

In a received canvas's own desktop profile, `canvas list`, `canvas show`, and
`links work` use the signed-in recipient's current grant. The desktop checks
the relay, account, grant generation, and exact canvas folder before reading
and again before returning results. An agent needs the relay online for these
reads. When the relay can't confirm the grant, the agent gets nothing, and is
told whether access changed or the check failed. A membership or a folder under
`shared-with-me` cannot use this route.

With Edit, `canvas update` can also move or resize a widget the agent can read
there. See [moving widgets](#edit-can-move-widgets-on-a-shared-canvas).

The agent sees only widget references that resolve to available files inside
the share, including the records of an included Document Collection, or lists
with a current read operation for that table. Lists open
by ID. The agent gets no private app paths, browser addresses, or Room
conversations from these operations. It also gets no saved views, revisions,
or Room and web-page bounds, so the owner's saved searches and filters are
never shown to a recipient. Only the owning home can place, change or remove
widgets.
Ending access stops further canvas reads. It cannot recall copies already delivered.

## Asking a personal agent about a canvas

Only a send from the active desktop window starts a private question. The desktop
looks up the selected Room message or unprotected changes on Main and checks the
canvas, account, access and agent again at send. The owner can select a Room
message. A recipient can select History with Edit access. A shared view stays isolated. A question never starts a Room run,
and its answer goes only to the requesting window. Posting takes a separate send.

Each question starts a fresh local Claude Code or Codex process in an empty
folder, without shell or file tools, conversation reuse or other MCP servers.
The desktop holds the answer in memory and writes no run log. These controls
rely on the chosen program honoring its settings. The program and its provider
receive the question, quoted selection and tool results under their own policies.

The socket accepts the run's proof only for placed pages and lists on this
canvas. Calls are read-only unless the person enabled edits for this question.
List operations must match the table, approved revision and current access.
Received work also needs a live grant. Stopping, leaving the workspace or
losing access ends the request. Changes already made remain in the work.

## Agent runs in private copies

A run the owner starts in a chat may write in its workspace and in that workspace's
[private copies](../how-to/build-with-agents.md#let-an-agent-work-on-a-copy), which are in one folder,
`~/dohc-copies/<workspace>-<ID>`. A run in a Room, one an automation started, and one in a
workspace someone shared get no access to it. dohc reads the workspace from the run's
secret, so its copy commands reach only that workspace's copies, whatever folder they
start in.

- Only the desktop window can answer a merge. A run hears that dohc asked and ends. A merge
  writes the files a person saw, checked by their hashes, so a file that changes later stops it.
- dohc fills a new copy outside that folder, then moves it in whole, only where nothing is yet.
  A link a run leaves in the folder can't lead dohc to write anywhere else.
- Each program's own rules keep the run's edits in those folders. If the path has a character those
  rules could read as a pattern, the run starts without the copies.
- Claude Code and OpenCode can't edit any copy's `.dohc` folder. Codex can't write in the
  `.dohc` of a copy that is there when it starts, but it can in one made during the run.
  That can break that copy, and changes nothing in the workspace. A Codex run of a workspace
  with more than 40 copies starts without them.
- With Commands on, Claude Code and OpenCode run commands as the person, in any folder.

## Agents act with their link's access

An agent connection holds no authority beyond its link grant. The relay keeps
only keyed hashes of its codes, tokens, and MCP address.

Share-link MCP at `<share-web origin>/mcp/s/<secret>` accepts two ways to call
with the link's access:

- **Direct link secret:** because `/mcp/s/<secret>` already carries the share
  link's bearer secret, requests without an `Authorization` header authenticate
  directly by exchanging `<secret>` with the relay (`/sync/link-exchange`).
  Share-web creates a session keyed by an independent `Mcp-Session-Id` header
  and holds a private per-session random profile secret in memory. It calls the
  relay with `Authorization: LinkCapability` and `x-dohc-link-profile-secret`
  (never `x-dohc-agent-resource`), so separate direct callers remain distinct
  anonymous link principals with independent quotas, idempotency namespaces, and
  moderation state while they retain their `Mcp-Session-Id`. An unknown,
  expired, or cross-link `Mcp-Session-Id` is rejected with `404` so a client
  never silently switches principals mid-retry. As with clearing browser
  cookies, dropping `Mcp-Session-Id` starts a fresh anonymous principal, so
  blocking one direct principal stops that session while ending or resetting the
  share link revokes all direct access. `dohc_wait_for_messages` requires an
  OAuth connection so the relay can assign a persistent handle.
- **Optional OAuth 2.1 sign-in:** an agent may sign in through share-web using
  `/.well-known/oauth-protected-resource/mcp/s/<secret>` and
  `/.well-known/oauth-authorization-server` for a persistent named connection,
  per-connection Disconnect, and `dohc_wait_for_messages`. Share-web sends each
  step to the relay's agent routes with the exchange key. It keeps no client,
  code, token, or authority, so a restart signs no agent out. The relay starts
  a sign-in only for `<share-web origin>/mcp/s/<secret>` of a link it can
  serve. The consent decision must come from share-web's own `Origin` and carry
  a `__Host-` cookie, set for that one request, that matches the form's secret.
  These checks stop a page on another site from allowing an agent through a
  person's browser. They do not limit who can sign in. The MCP address holds
  the link secret, so anyone who has it can use the link directly or allow
  their own agent for the link's full access. Treat the MCP address as the link
  itself.

The consent page sends a `same-origin` referrer policy, so its form's post
carries the `Origin` the decision checks. Its CSP lets the form post only to
share-web and follow the redirect to the origin of the redirect URI the relay
accepted. The sign-in error pages allow no form. The metadata, registration,
token, and MCP answers allow any origin but no credentials. The consent page
and its decision send no CORS headers.

Share-web calls the relay's link routes for an agent with
`Authorization: DohcAgent <access token>`, the MCP address in
`x-dohc-agent-resource`, and the relay exchange key. The relay refuses an agent
request that also sends a link profile or a cookie. It refuses a link
capability that names an MCP address. Every refusal is the response for a link
that does not exist.

Each read and write checks the access token's expiry, the connection's status,
the MCP address, the link's current credential and generation, and the current
access. With this header, an agent reads the share, its files, its discussion,
and a Group link's messages. It posts to the discussion and writes a Collection
through an Edit link. Through an Edit link, it also finds a Markdown file and
opens it as a live document. Agent chat takes the access token and the MCP
address in its request body and makes the same checks. Other link routes refuse
an agent.

A live ticket issued to an agent names its connection. Redeeming the ticket
checks the access token again, with the clock read in that transaction. So does
every later check of the live session: each wake, read, and edit. Disconnect,
Reset link, and End link each commit a relay write, which wakes every live
session, so the agent's session closes. Nothing writes when an access token
expires, so its session closes at the next check. Each live edit records the
connection's own link principal, never a link holder's.

On the link routes, a response, blob or JSON, checks again before each chunk.
Agent chat checks once, before it answers. A write checks again in its
transaction, with the clock read there. The agent writes as its connection's
link principal, so pause and block apply to it. Each message and Collection
write it makes records its agent connection.

The relay keeps a used refresh token for 30 days after its use. Reuse in that
time ends the connection. After that the token is unknown, and the next refresh
deletes it.
See the [agent link tests](../../services/sync-relay/src/linkAgentAuthority.test.ts),
the [live route tests](../../services/sync-relay/src/namedLiveRoutes.test.ts),
and the [sign-in tests](../../services/share-web/src/mcpSignIn.test.ts).

## A personal agent's live session is provenance only

A personal agent edits a live document with its owner's access, and adds only
its name to the record. It edits only in a workspace its owner owns, only where
the owner gave it Edit, and never through a share.

Share-web calls `/sync/live/personal-document`, `/sync/live/personal-tickets`,
and the `/sync/live/personal?workspaceId=` socket with the agent's access
token, its MCP address, and the relay exchange key, as it calls the agent's
other personal routes. A request names only a workspace and a path, or an
object. The relay derives the agent, its owner, its reach, and the account's
fence from the token and its own tables.

The open, the mint, and the socket each read the fence again. Each checks the
token, the agent's Edit reach in a workspace its owner owns, and the
self-hosted live host. A ticket names the agent's connection, so another
connection, another agent, or a link can't redeem it. The session's authority
is `personal`, with the agent's id and no grant. Each edit records the agent as
its author, on behalf of the workspace's owner. The relay ignores any context
an update declares.

The relay reads the fence again before it sends the initial state, before it
releases each received update, and before it commits each edit. Each session
registers as running work that needs Edit. Sign-out, removing the agent,
narrowing its reach, lowering its level below Edit, and a newer fence each end
the session at the commit that makes the change. An expired token ends it at
the next update. Share-web mints a ticket and opens a session for each tool
call, with the token that call carries, so no ticket or socket serves more
than one tool call.
See the [personal live route tests](../../services/sync-relay/src/personalLiveRoutes.test.ts),
the [held open tests](../../services/sync-relay/src/personalLiveDocumentRoutes.test.ts),
and the [share-web tool tests](../../services/share-web/src/personalLiveDocument.test.ts).

## What another app shares waits for the person

On Android any app can hand dohc text or a link (`ShareTextActivity` in
`apps/mobile/modules/capture-shortcut`). It takes only a plain text share, reads
the text and its subject and never a file, passes on nothing else from the
intent, and survives extras it can't read. A share is at most 256 KiB, and at most
8 wait, in one list in memory whose limit holds while the app runs. Past either,
it says which. It says nothing about being saved: the person sees the text and its
home, and Add saves it.

A share belongs to the sign-in it arrived in. When that sign-in ends, by Sign out
or a 401, everything waiting goes in the same step that names the next one, and so
does a share a form already holds. One that arrives signed out waits for the next
sign-in, and no home is chosen for it (`apps/mobile/src/home/sharedText.ts`).

On an iPhone a share extension keeps text and web links in the app group, one
file each (`SharedFolder.swift` in `apps/mobile/modules/shared-folder`). It holds
no token, account, server or home, sends nothing, and says "Kept" only once the
file would survive power loss. It is in a build only when
`DOHC_SHARE_EXTENSION=1` is set as the project is generated.

The extension files each share under a random name the app leaves it, which only
kept.db ties to an account. The name is there only while that account is signed
in, and goes after a 401, at Sign out, or once kept.db is found damaged. The
extension then keeps nothing and says to sign in. It reads the name before it
reads anything from the other app, and keeps the share only if the name is still
the same one. The app and the extension take one lock, so nothing is kept under a
name that has gone. With the name goes how many files still fit, so an account
never has more than 50 shares waiting. An account keeps its name and its shares
through a 401, and another account is never offered them and never deletes them.

Sign out takes the name away, deletes the account's shares, as rows in its one
commit and then as files, before its token goes, and fails if a file stays. When
kept.db is damaged nothing says whose a file is, so deleting it deletes every
waiting share, which its confirmation says
(`apps/mobile/src/server/keptShares.ts`).

## A phone edits a page only with its sign-in's ticket

A phone sign-in reaches a page for editing in two steps. Each one checks the
sign-in, its account fence, the workspace's owner, and Show on phone.

1. **Open.** The phone sends `POST /sync/:workspaceId/ops/openPage` with
   `{path}` and its Bearer. A widget or a retry after a pause also sends
   `expectedObjectId` to keep the editor on the original file. A different file
   at that path, a secret path and a missing page all answer `missing` before
   enrollment. The phone has its own pace and its account's.
   - **A page with no live history.** If no computer has opened the page live,
     the relay checks for a bounded, valid Markdown source on `main`
     (`hostedSeedSource`). When present, a phone or browser `owner-open` marks
     the enrollment server-seedable (`seedable`), and the self-hosted live host
     creates the canonical initial Y.Doc lineage safely, refusing lossy Markdown
     with `live-seed-fidelity-refused` and oversized Markdown with
     `live-document-too-large`. Desktop `owner-open` and personal agents do not
     request server seeding.
   - **A page with history.** The open enrolls it as the owner's open. It never
     resumes a Pause or Stop. When the owner stopped editing and can resume
     it, the phone gets `paused` with the file's `objectId`. After a rename
     this requires the same file at its new path and a fully drained enrollment
     at the old path. Other moves answer `document-unavailable`. The phone
     suggests Resume only when the ID matches the page on screen. A mismatch
     or an older server's reply without an ID keeps the generic read-only message.
     **Try again** checks for an explicit Resume. It cannot clear the stop.
     An account keeps at most 16 owner-demand pages
     concurrently; when at capacity, the enrollment transaction atomically frees
     a slot in tiered order (clearing `owner_demand` on an Edit-share-covered
     page, reclaiming a `seed-fidelity`-blocked starting page, reclaiming the
     least-recently-used disconnected page past `RECLAIM_MIN_HOLD_MS`, or
     reclaiming the oldest disconnected page that finished a live session)
     without evicting actively connected editors or in-flight opens. If all 16
     slots are actively held or draining, the open answers `live_host_full`.
     Pages enrolled only through a share or an agent don't count, and neither
     does the page being opened if it is already enrolled. Until the live host
     activates the page, the open answers `preparing`.
   - **Checks.** The open checks access again after reading the body, and
     before and after minting.
2. **Ticket and connection.** Once the page is ready, the open reads the
   sign-in from the session table without a cache. The sign-in must still be
   a phone sign-in for the same account. That read and the mint each stop
   waiting after 10 seconds. The ticket ends within 30 seconds, and never after
   the sign-in. Only the response body carries it. The open reads the page
   again after minting. A page moved to a secret path meanwhile answers
   `missing`, and one whose binding changed answers `preparing`. The
   phone presents the ticket once, as the `dohc-live-ticket.*` protocol beside
   its Bearer, on the owner connection. Only that sign-in can redeem it, for
   that page's current binding.

The connection ends when the phone signs out or the sign-in is revoked, at
once through the relay, or within 60 seconds when another process deletes it.
It also ends when the sign-in expires, when Show on phone turns off, when the
account is fenced, and when the binding changes. A reconnect needs a new open.
An edit admitted before the end is kept and saved.
See the [phone page tests](../../services/sync-relay/src/phonePages.test.ts),
the [owner connection tests](../../services/sync-relay/src/namedLiveRoutes.test.ts),
and the [native phone open proof](../../services/share-web/src/selfHostedLiveNative.integration.ts).

## Office copies on desktop

Opening an Office editor gives a sandboxed frame the file’s bytes and name over a private message port. Each session gets a separate `dohc-office://` origin. The protocol serves bundled scripts, workers, fonts and WebAssembly only. It cannot read workspace paths. The frame receives no desktop bridge and cannot navigate to another document. Its content policy restricts connections to its own origin.

The desktop asks for an export only after the person chooses to save. It accepts one response for the current request and asks for confirmation if the editor reports a loss. The main process checks ownership, the file type, History policy and the open version. It derives the destination beside the source and creates a new file exclusively. The source may have moved while the editor was open. The new file follows the destination folder’s sharing rules. A received share cannot open this editor.

## Live documents have one canonical host

The session host holds the canonical Y.Doc. It journals accepted updates durably
before acknowledgement and settles Markdown through the engine.
With no host online, shared files remain readable but live editing pauses.
Automatic device-to-service failover requires fences against competing writers.

Direct Edit checks the sender's grant in full when the relay accepts each edit,
not again when the edit is saved to the note. An edit accepted before access
ended is kept. It is saved to the note, or, if the note can no longer take it,
kept in the copy its owner gets when the note pauses. Each save holds one
sender's edits and is stored under the access that sender had when the relay
accepted them, never the owner's. Others' edits handed to a reader check its access again at
most once a second, so a reader whose link session or token expires can receive
them for up to a second more. Its own edits are refused at once, and access
removed by hand ends its connection at once.

Direct Edit also requires stop and restore. Before they close the note, stop
and restore save every edit the relay accepted, or keep it in the note's copy
when the note pauses.
The relay refuses to change a workspace's identity until every note live there
has stopped.
Restore creates a forward change and preserves legitimate unsynced work.
It cannot promise selective removal of one author's interleaved edits or recovery
of work already deleted before the restore point.

## App approval pins code and capabilities

Only an immutable publication grants the operations an app requests. Opening a
canvas or placing a widget grants nothing. A folder whose only site file is
`index.html` is an app that requests nothing: no data, sign-in, outside
services, work summary or agent messaging. The widget shows what a new app
can use. Opening it prepares the same digest again and checks that the app
has never held access here. App access under the widget menu handles earlier
decisions, sensitive grants, staged changes and withdrawal.

A person approves what an app reaches. Outside the desktop window, an approval on
this computer can't go beyond Main's active one: no other Collection, action,
writable field, link read, outside service or sign-in, and no work summary or
agent messages. An app never approved here opens only if it asks for nothing,
and one whose approval ended waits for a person. The window is the line because
the CLI can't tell a person from an agent: a caller names its own actor. The
window's IPC registration marks its own requests, and each approval there follows
a click. The store compares the app before anything changes, here or on a synced
home's server, and again inside the commit, so an approval that ends meanwhile counts
([the rule](../../apps/desktop/src/workspaces/appApproval.ts)). The
comparison counts what it doesn't know as more: another kind of access, and a field
it doesn't recognize that appears, changes or goes. The card shows the person what
the same comparison finds.

An update may move to a Collection's changed rules when the two revisions are
compatible and no action the app uses gained a field it may use. Another version's
preview reads the same records, so it is held to Main's approval too, and ends when
that approval ends or narrows. The approval keeps
who gave the access: an update within it leaves that unchanged.

This limits apps, not agents. An agent you run still reads your Collections
directly, and a process running as the same OS user can bypass dohc.

Sharing follows the same rule, against the version its audience has now. Outside
the window, a link or a canvas recipient gets no more than their live version may
still use, so access its owner ended doesn't come back. A first version that uses
data waits for a person, and so does a link whose app was unpublished. An app
that moved keeps the access its links had.

Personal apps on a canvas shared with you follow the rule too. The person allows
what one reaches in the window, under Your apps on that canvas. The share doesn't
include its lists' rules, so any changed rules wait for the person. A Personal app
runs only the actions their own access allows, and stays on this computer.

An app refused on this computer, or a Personal app, leaves one row in that
workspace's Notices with what the comparison found. The row approves nothing, and
agents can't read it. If an agent takes the request back, the row stays until the
person opens the app's access card, which then finds that nothing waits. A refused
earlier version leaves none.

An app that an agent can't publish on a link or include for a person on a canvas
leaves such a row too: one for the app's links and one for each person. It goes when
a person publishes, includes, unpublishes or removes the app here, or when Publish
app or Manage apps reads the server's list and finds that people have another version
or none. It also goes when dohc lists the shares and the link or the person's access
has ended. An answer never removes what an agent asked for after it started.

Only the account that was signed in sees the row, and the window hides it as soon as
that account goes. The person's address comes from the shares this computer has
saved. If those don't hold the share yet, dohc lists them once more, and leaves no
row if that finds no canvas for the person.

A person can ask a private Room to build and open a new local app. Only the
authenticated run on Main in the owning home can open it, and only with no
data or the exact Collection revisions it created. The local store checks the
root's authority revision at commit. An existing or withdrawn root cannot
become a new app this way. A Room cannot approve staged changes, sign-in,
likely secrets, outside services, work summaries or agent messaging.

Ordinary canvas apps on Main follow saved changes automatically through live
reload. This excludes paused sync, sign-in, outside services, agent messaging,
work summaries and changes with likely secrets or inputs outside the app folder.
Automatic updates recheck eligibility after compilation and skip versions in
the app's history so a restore holds. Once someone interacts with a widget,
the update waits for Reload app to protect unfinished work.

Owners can also toggle live reload on a Main app on the canvas. Both automatic
and manual live reload are limited to a
personal workspace this computer created where no other person or share link can
or could edit the files a build reads (an unsynced home, or a synced or
paused-sync personal home checked against the relay roster, fresh when syncing),
so no one else's edit runs unreviewed with the owner's access. Joined workspaces
and received shares refuse live reload. In the owner's home, an edit grant, edit
link, former editor, ended grant or ended link refuses it for an app when its
paths cover the app's folder, a folder inside it, or any file the build reads,
such as an input beside the folder. An ended chat grant reaches no files. A
membership that can edit, and a grant whose listing names no paths, refuse it
for every app. On a synced or paused home, live reload starts only when the
source matches the approved app, even if the home has no recorded remote changes.
Each build checks the engine's remote change count before and after capture.
A synced edit to the app folder or any selected input since the session began
keeps the app waiting for review. Other edits can pass only when the engine
can account for every change since the first capture. If it loses that path
history, a change to the home-wide count requires review. Live reload
cannot start while a counted page update or settlement still awaits a
write. In an existing session, a settlement bound to the same file counts
against that path. A deferred update that could create a recovery file
elsewhere requires review for every app.
Each clean build of the saved source
then runs in that view in a new session,
with its own origin and policy, bound to the approved publication: every request
still checks that approval. A build that needs different capabilities, outside
services, work summary, agent, or Collection revision doesn't run, and the view
asks for review. Nothing is saved. Phones, share links, and other views keep the
approved app, and turning live reload off returns the view to it.

Visitor preview runs under the same solo-personal-workspace gate, in its own
network-isolated app partition whose session and proxy block all requests
outside the local launch server. On synced homes, visitor preview seeds strictly
locally from the owner's verified Collection replica without contacting the
relay, evaluates requests in a disposable per-session copy through the sandboxed
app runtime (never saved to the workspace, local Collection store, or relay),
refuses declared outside calls, and isolates change events so preview writes and
state never reach the relay or collaborators.

Collection-create responses are ordinary shared files. Anyone with the share can
read every response field, including fields outside `readFields`.
Private responses require a dataset with explicitly authorized reads.

### Publishing a form from a local canvas

Only the original home window can approve this publication. A local approval,
placing a widget and signing in each leave the app private. Publishing sends
the reviewed compiled app and a new empty list definition to the selected
account's relay. It sends the list name, the selected text fields
and their identifiers, and the create action. No home, canvas, Room, source
folder or existing rows are connected. Review the app code too. Anything it
bundles can become public.

The relay pins the generated revision in a separate scope with a random ID.
The link reaches the published snapshot and one create action. The two other
actions, reading a pending submission and removing a delivered one, require
the owner. The desktop uses the original approved create and its field limits
to write each response as a link visitor. A stable receipt per submission
prevents a second record if the desktop stops before acknowledging delivery.
The local list keeps working offline. Delivery resumes when the owner opens
the home signed in to the publishing account. If the list can no longer accept
an entry, the entry stays pending on the server.

End link revokes the grant. The desktop can still collect earlier submissions
and the server retains their history. Restore an archived list to resume
delivery. End the link and finish delivery before changing the list’s rules,
deleting it permanently or connecting the home to sync. Changing a display
name keeps the same access. A new publication needs a fresh review and gets a new link.

### Network access and withdrawal

Frontends can contact external services and send received data elsewhere.
Approval does not certify app behavior. Withdrawal stops later authorized dohc
reads and writes; it cannot recall data or stop a loaded app's external traffic.
Keep these limits visible during approval and launch.

In dohc's own tab, an app reaches the internet and nothing on this computer or a
local network. Its session sends every connection, its own launch server's too,
through a SOCKS5 guard in main (`apps/desktop/src/security/appNetworkGuard.ts`).
The guard resolves each name itself and refuses an answer that holds any address
the outbound HTTPS checks below call non-public: loopback, private, link-local,
carrier-grade NAT, unique local, and the rest. It refuses `localhost`, `.local`,
and single-label names without asking DNS. It connects only to the addresses it
checked, so a redirect or a name whose answer changes can't get past it. The one
port on this computer it opens is the app's own launch server on `127.0.0.1`.
WebRTC sends no UDP outside the proxy, so its connections go through the guard
too. See the [guard tests](../../apps/desktop/src/security/appNetworkGuard.test.ts).
Previews and frontend verification reach only their own origin. App backends
have no network. A shared app opened by link runs in the visitor's browser, and
an app on a phone runs in its web view. Neither has this guard: what they reach on
the visitor's local network is up to that browser or phone.

The fixed compiler reads declared inputs and bundles approved dependencies.
It does not run app-provided configuration, plugins, build hooks, or source.
Remote scripts stay blocked. On Windows, the compiler's process limits and
minimal environment do not provide OS network denial. On macOS, Seatbelt also
denies the network, reads of file contents other than the compiler's, the OS
libraries' and the build directory's, and writes outside the build directory.
It does not stop a compromised worker reading other processes' arguments and
environment. [App compiler containment](app-compiler.md) states what each
platform bounds. Arbitrary build scripts need a separate, credential-free sandbox before
they can run.

### dohc-dev runs a developer's own app

`dohc-dev` stages, approves and launches each named app through the desktop's own code, without the desktop.
Whoever runs the command approves the app by running it, so nothing asks again.
That approval lives in a private temporary folder. Its Collections start empty, or with the records a [private copy](../how-to/build-with-agents.md#let-an-agent-work-on-a-copy) already holds in its own folder. It never reaches a workspace, its records or its approvals.

- The launch server listens on `127.0.0.1` and checks the exact `Host` and `Origin`, as for any local app.
- With `--with`, two apps share a temporary store. Each gets a separate approval, operation binding, loopback origin and link secret. Neither page can reach the internet. Restarting replaces both builds and the store.
- The link's secret lasts until the command stops, so an open page can load each new build. Anyone who gets the link on that computer can use the app until then.
- The page can't reach the network unless the command has `--allow-network`. With it, an app whose source seems to hold a secret key is refused, and so is one that would start with a private copy's records.
- An app that calls outside services is refused. Sign-in, agent messages and the work summary are off.
- The temporary folder is private to the person and goes when the command stops. If the command is killed, the next run removes it.
- It writes in the app's folder only for `--new`, into a new or empty folder, and `.dohc/types` when the app's `tsconfig.json` extends the settings there. It refuses a link in place of either.
- The compiler runs [without its process bounds](app-compiler.md#dohc-dev-compiles-without-an-owner).

## A named canvas recipient runs an approved build

The relay accepts an explicit canvas publication from the owner's desktop for
one existing canvas grant. It checks the registered Main app object and records
the build and its list bindings together. Sending an app to phones, saving
files and placing a widget do not publish it to a recipient. An update must
name the previous publication. It can keep or drop lists and operations within
the same list revision. A different permission set needs a new inclusion.

The recipient's desktop resolves the widget's reference through that share.
The answer contains the built files and revisions. The source mapping remains
private. Files already in the shared canvas folder still follow its ordinary
file grant. As with a link, anything the app bundles is visible to its reader.

On the received canvas, Open app starts the selected build in its own
in-memory browser session. The frame allows scripts and form events so an
app can handle Submit. The content security policy blocks sending forms. Its network
guard limits the browser to its own local launch server, and outside links
stay closed. Only the desktop sends the account credentials and launch
revision to the relay. It rechecks the grant before handing off or resuming
the build and every 15 seconds while it runs. A lost connection can end the
session. Reopen the app to use the current build.

Each request uses the recipient's own account and current grant. A list must
still be included. Its granted actions intersect with the app's approved
actions, including actions otherwise open to link visitors. View and Comment
can only read. This path has no sign-in, outside calls, agent access or work
summary. A level change, replacement or Undo requires a fresh launch. Ending
the share or withdrawing the publication stops later requests. A new share
has a new grant and inherits no app approvals.

## Workspace Publications and Member apps open for no one

A workspace has no members ([ADR 0023](adr/0023-share-is-the-only-access-model.md)).
A publication whose audience is the workspace, a Workspace Publication or a
Member app, opens for no one now, the owner included, on a phone, in a browser
or through an agent. The relay keeps their rows until a later change drops
them. The owner's own apps open on the owner's phone, and a link app opens
through its link.

## Only the desktop window reads workspace files

The desktop renderer shows workspace images and audio through
`dohc-file://<workspaceId>/<path>`. Subframes in the same session can't be
trusted by session membership alone, so the main process adds a per-launch
secret header to a `dohc-file` request only when the request comes from a
top-level frame that passes the IPC sender check, and the handler refuses any
request without it. Worker loads never pass through `webRequest`, so they never
get the header. The admission is the default session's only
`onBeforeSendHeaders` listener. A second registration would replace it, and the
window's own images and audio would stop loading.

## Web pages on the canvas

A web page on a canvas runs in a `<webview>` like a Chrome tab with less reach
(`apps/desktop/src/window/browserViews.ts`).

- **Admission.** Main answers an open with a one-use `dohc-launch:<token>`
  partition, bound to the window, workspace and view. One gate
  (`webviewGate.ts`) takes every `<webview>`: a launch partition goes to the page
  host, any other to the app host. Main replaces the renderer's preferences and
  partition, drops `src`, and closes a guest it didn't admit, one in another
  window or session, and one whose page closed first. The guest starts blank and
  main loads the address. Apps and pages share the window's guests: eight, or
  two or four on a computer with little memory. One view's opens and closes run
  in order, so a close that arrives mid-open leaves no guest behind.
- **Profiles.** Default pages share `persist:dohc-browser:default`, so sign-ins
  last. Incognito pages use the window's own in-memory partition. When its last
  Incognito page closes, main closes its connections and clears its cookies,
  storage, HTTP cache and sign-in cache. The next Incognito page waits for that;
  if cleanup fails, main allocates a fresh partition instead of reusing it.
- **Network.** Every page session goes through one SOCKS5 guard in browser mode.
  A page reaches the internet, and this computer only as `localhost`,
  `127.0.0.1` or `[::1]` on a port no dohc listener holds. Each listener
  registers its port for as long as it listens (`internalLoopbackPorts.ts`): the
  dev server, the network guards, app launch servers, visual previews and the T3
  Code sign-in redirect. As for apps, a name that resolves to loopback or a
  local network, `0.0.0.0`, `::`, `127.0.0.2`, a mapped address, `.local` and
  single-label names are refused. WebRTC sends no UDP outside the proxy. See the
  [guard tests](../../apps/desktop/src/security/appNetworkGuard.test.ts). The
  guard can't tell which page asked, so the session also cancels any request to
  loopback other than a top-level load unless its initiator is itself on
  loopback. A public page can't reach `localhost` from a fetch, image, frame or
  WebSocket, while a local dev page still reaches its own servers.
- **Permissions.** A page may write sanitized text to the clipboard, go
  fullscreen and lock the pointer. `loopback-network` goes only to a page that is
  itself on loopback. Everything else is denied. Downloads are cancelled and
  reported.
- **Navigation.** A page loads only http and https at the top. A `mailto:` link
  leaves dohc after a real press; other schemes do nothing. A window or tab
  needs a press in the last 5 seconds. A sign-in window opens sandboxed in the
  same session, loads only http and https and opens nothing further. Its
  downloads are cancelled and reported on its page. A link opened as a tab is
  offered beside the page instead. An address with a user name or password is
  refused.
- **Identity.** Pages, their workers and sign-in windows send Chrome's reduced
  user agent and low-entropy `sec-ch-ua` hints with no Electron or dohc brand.
  `prepare` pins `session.defaultSession` to dohc's native user agent before
  setting `app.userAgentFallback` to Chrome's reduced string so workers and
  sign-in popups' first load inherit Chrome's user agent (both HTTP headers and
  `navigator.userAgent`) while dohc's own default session keeps its native
  identity. Electron adds client hints only to subresources, so the session's
  one `onBeforeSendHeaders` listener adds them to trustworthy frame loads.
- **Input.** dohc attaches no debugger to a page. Middle-drag panning, Escape and
  dohc's shortcuts reach the canvas from `before-*-event`. Ctrl or Cmd+wheel zoom
  comes from a sandboxed preload in every frame (`browserViewPreload.ts`) that
  sends only a screen point and a delta, or that the page scrolled. A press or key lets the page open one
  window, tab or mail link within 5 seconds, until the page navigates.

## A phone runs an app in a locked web view

The phone posts a one-use handoff to the app's bootstrap on a random host under
the app domain. The app runs in the bootstrap's sandboxed `srcdoc` frame, with
no top navigation and no same-origin access. The server's CSPs allow no frames
in the app, no form posts and no workers. Its permissions policy allows no
camera, microphone or location. These hold in any browser that opens the app.

The phone's web view adds its own refusals. After the bootstrap it refuses
every top-level navigation, hands no address to the system, saves no download,
grants no camera, microphone or location, and turns a new window into a link
the person tapped. The phone asks before that link leaves dohc, and only for
HTTPS outside the dohc server and the app domain (`apps/mobile/src/apps/`).
The app's own requests and subresources follow its CSP.

An app opens its own table or record on the phone the way it does beside it on
the desktop, through the broker's `host.openCollection`, which needs a click
or key press in the app. A phone launch's bootstrap answers it by navigating
its own page to `/open-collection` on the launch host. The web view refuses
that load like any other and, only for a top-level load of exactly that host
and path, opens the Collection above the app, at the alias the app's review
says it reaches. The app's frame has no top navigation, so it can't make that
request itself; its own load of the address does nothing. The phone has no
History, so the bootstrap answers a History request false. The same way, when a
phone launch's session ends with its app still there, the bootstrap loads
`/ended`, and the phone launches the app again if it's still the running app and
still launchable, as a tap on Open would. Once the app's own document loads in
its frame, the bootstrap loads `/shown`, which only plays the moment an app just
approved has as it arrives. Active phone launches slide their
thirty-minute idle window forward on authenticated `/status`, `/backend`, and
`/file` activity (and align the launch cookie's `Max-Age` on every renewal) up to a hard
12-hour cap, still enforcing revocation, sign-out, Show on phone, and authority
checks on every call; one that ends within a minute isn't opened again. The
owner's own current publications launch directly without a duplicate phone
review ceremony. So the owner's desktop sends an app
only while that computer holds an active approval of it, and only within it. That
includes refreshing a sent app after its Collection's rules change, and finishing
one another send left. An app someone else can edit, or could, goes only at the
exact approved source (`phoneAppSender.ts`). Each computer needs its own approval,
so another computer of the same account can't send what this one holds back. A
dohc from before this rule still sends without it, and removing an approval
doesn't take back an app the phone already has.

- iOS uses react-native-webview: incognito, a navigation rule for every frame,
  and a separate web content process.
- Android uses dohc's own view (`apps/mobile/modules/app-web-view`), which
  decides in native code and refuses by default. Android doesn't report HTTP(S)
  frame loads or POSTs to it, so those rules rest on the sandbox and CSP.
- On Android, an app shares the web renderer process with dohc's page editor.
  Browser rules separate them, but a Chromium exploit would not be contained.
- On Android, the launch cookie lives in the app's shared cookie jar until the
  last open app closes, when dohc clears that jar and the web cache. In case
  Android ended dohc before that was done, it clears them again 5 s after the
  next start, or once an app opened before then closes. This is best effort:
  Android doesn't say when the cache is gone. Each launch has its own host and
  needs the launch's proof.

## A phone opens a named canvas invitation

`GET /sync/account/received-canvases` requires a phone Bearer session. The first
page can claim invitations for the account's verified address, including the
linked Room and the owner's chosen list operations. It leaves workspace
invitations and unrelated shares alone. A link or Room ID cannot
open a canvas. The existing desktop and browser routes keep their session
checks.

Opening `/sync/account/received-canvases/:shareId` checks the phone session
again after sender lookup and reads the current named grant and file index
together. The phone receives relative file names and kinds within the grant.
List internals, hidden files, drawings and the layout stay out of the index,
including a layout renamed without changes. The phone keeps these results
only on the visible screen, rechecks the open canvas every 30 seconds and
clears results on failure or when leaving the screen.

Each file has an opaque ID for its position in the canvas and a revision for
the saved bytes. Neither authorizes a read. The phone requests
`/sync/account/received-canvases/:shareId/files/:revision`. The relay resolves
the revision only within the visible index. It checks the same session, grant
generation, path, workspace epoch and saved content before each chunk. A grant
change also stops registered downloads. The phone previews plain text up to
512 KiB and JPEG or PNG photos up to 5 MiB and 16 megapixels in memory.
It does not open web content, resolve links, or write to the owner's files.
An authorized recipient can see the preview limit and the saved file's byte
count or a lower bound on visible files. Neither reports the owner's quota.

The phone reads the Room or posts text at
`/sync/account/received-canvases/:shareId/room`. The relay resolves the linked
chat grant and checks both grants for the same named recipient, owner and
workspace. The channel must be the ordinary chat in this canvas folder. View
allows reading. Posting also requires Comment or Edit and a writable Room.
The relay stamps the human author, checks both grants again at commit and
binds retries to the original message. The phone keeps a draft in memory
and retries only when the person asks. It clears history on backgrounding,
which doesn't cancel a message or list change it has already sent.

The phone posts list requests to `/sync/account/received-canvases/:shareId/lists`.
The relay supplies the workspace and grant from the invitation. Only this
person's data grants for this canvas apply, even when another invitation allows more.
The list catalog omits hidden and archived lists and lists with no remaining
operations. Its cursor names a visible list. Descriptions and record pages use
the same Collection operations as other phones, including the checks on
relation labels. The phone displays the current page in memory and clears it
when it leaves the foreground or a refresh fails.

Only an Edit invitation with an explicit operation for that table allows
record changes. The phone can create or delete one record or edit one field
at a time. It cannot change relations or attachments. The relay checks the
session, invitation, list grants and rules again before committing. A change
names the access revision from the description and, for edits and deletions,
the version the person saw. Older servers without an access revision stay
read-only. Undo submits a new edit against the saved version.

If the reply is lost, the change may already have saved. The phone keeps
the request and its original key in memory until the person retries, discards
it or leaves the session. It never queues a retry on disk. After the app
quits, check the list before creating the same record again.

## A phone keeps unconfirmed changes to the owner's lists

In a home the account owns, the phone stores an edit or a new record in its own
database, with the account, server and workspace it belongs to, and then sends
it. If the first save fails or takes longer than two seconds, the phone sends
the change anyway and says to keep dohc open. A stored change stays until the
server confirms it or the person discards it, and shows only in that account's
workspace. Sign out says how many there are and deletes them. The phone never
sends one again by itself: Try again repeats the identical request and key. A
change with a file isn't stored, and the phone says so. Neither are deletions,
Undo, or text that hasn't been submitted.

A server names each list's history, and restoring the list starts another. A
change names the history it was made in, and the server refuses it under any
other. When the phone holds a change from another history, or an earlier server
stops naming one, it sends nothing. The person checks the list, then enters the
change again or discards it. An editor or new-record form also remembers the
history it opened under, and asks before sending to a list restored since. When
a change names no history, Try again asks first. Entering an unsent change again
asks when the change or its server names none. Once an unsent change is gone, an
editor or form that opened on it or sent it sends nothing more, and Discard
inside a new-record form closes the form.

An unsent change shows on its own list and record. Home keeps a row for a list
the server no longer names while the phone holds an unsent change to it.

One case is an accepted limit. If a form opens against a server that doesn't
name histories, and the server is upgraded and the list restored while the form
is open, its first send goes without asking.

See the [kept change tests](../../apps/mobile/src/collections/keptChanges.test.ts)
and the [phone Collection tests](../../services/sync-relay/src/phoneCollections.test.ts).

## A browser page keeps unconfirmed changes to the owner's lists

In a home the account owns, share-web keeps a submitted edit or new record in
the open page's memory until the server confirms it or the person discards it.
It stays when the person moves to another canvas or list on that page. It never
sends itself again: Try again repeats the identical request and key, after
reading the list's description. List histories work as on the phone, above,
with the same words and the same accepted limit.

Nothing is written to browser storage, since a browser may be shared and its
storage can be cleared or blocked. So a reload, leaving the page, signing out,
or a browser that drops the tab loses the change. Each kept change says so, or
says it after two seconds while it is still sending, and the browser warns
before a reload or a close where it can. A phone browser that drops a tab gives
no warning.

Each change names the account and home it belongs to. A page that goes out of
view hides its changes. When the page comes back or gets focus while it holds a
change, it asks the server who is signed in before it shows or sends any, and
before it signs out. If another account is signed in, the page deletes the
changes and shows nothing about them. If nobody is, it deletes them and says
only that unsent list changes were deleted, also when the canvas's or the
files' own read is what found out. A check that gets no answer deletes nothing,
and hides the changes until one does. An answer from before the page went out of
view counts for nothing. An open question about the changes closes when they are
hidden or the account changes. The server still decides what each request may do
from its cookie.

After the person agrees to sign out, the canvas or Files page takes no typing or
presses until signing out finishes, fails or needs another question, so nothing
new is typed into a list. Notices and the search shortcut still work. A change
they weren't told about makes it ask again.

Two cases are decided and accepted:

- Sign out counts only the changes its own tab holds, and says that other tabs
  aren't checked. Those tabs delete theirs at their next check.
- If the same account signs out and in again while a tab is out of view, the
  tab still holds its changes. Another account that signs in during that gap can
  neither see nor send them.

A list opened through an invitation or a joined workspace keeps nothing this
way, because that access can end while a change waits. An open editor there
still asks before the person leaves it. Deletions, Undo, file uploads still
running and text that hasn't been submitted aren't kept either.

See the [kept change tests](../../services/share-web/viewer/src/KeptListChanges.test.tsx)
and the [browser test](../../services/share-web/e2e/owner-canvas.spec.ts).

## A phone lists only the workspaces its account owns

The phone lists the workspaces its account owns (`GET /sync/account/workspaces`).
"Show on phone" is the owner's choice, and turning it off ends the server
copy's account reason. A workspace someone shares with the account never
appears there: the phone opens a received canvas only through
`/sync/account/received-canvases`. The relay answers every phone read, write
and live page for a workspace the account doesn't own exactly as it answers a
workspace that does not exist, even when the account holds a share in it.

See the [phone workspace list tests](../../services/sync-relay/src/accountWorkspaceRoutes.test.ts)
and the [phone app tests](../../services/sync-relay/src/phoneApps.test.ts).

## A phone sees what changed on its owner's canvas

The phone's canvas read (`POST /sync/:workspaceId/ops/workReferences` with
`canvas: true`) gives each placed file its latest change on `main`: an opaque ID
and, when the log records exactly one, its author. It is the same request as
before, with the same checks on the sign-in, the owner and Show on phone, before
and after the lookup. Only the owner's phone gets a change. A chat's work links,
other accounts and received canvases don't.

- A file the read hides, or one that has left the path the read judged, has no
  change.
- The relay's own record of a live edit's authors wins over what the row's writer
  claimed. An author nothing recorded, or several, reads as no author.
- Another person's agent reads as that person, whose account the relay checked,
  because an agent chooses its own name. A row that merely claims the agent works
  for someone else, without the relay's own record, reads as no author. A share
  link's visitor reads as a link, never by the name they typed.
- The answer carries the change feed's cursor from before the lookup, so the
  phone asks again only about a file that changed since.
- The phone keeps the last change ID it showed for each reference in its cache,
  which sign-out deletes. It decides only what is marked, never what opens.

`POST /sync/:workspaceId/ops/collectionRecordsById` reads up to 50 records of one
Collection table by ID, for the canvas's record cards.

- Each record goes through the table's own read, as a single one does. The sign-in,
  the owner, Show on phone, the rules and the list's history are checked again
  before the answer, and a change to any of them refuses the whole answer.
- A record that is missing, refused or unreadable is left out, and the answer
  doesn't say which it was. When every record asked for is refused or fails, the
  request fails instead, as a single read of one does.
- Only the owner's phone sign-in can use it, through the account route. Other
  sign-ins, received canvases and lists shared by name answer as if it weren't
  there.
- Every 10 lookups take one request from the sign-in's allowance. The answer names
  the records it had no allowance, room (256 KiB) or time (2 s) left for, or that
  the Collection stopped answering for.

`POST /sync/:workspaceId/ops/fileChanges` tells the same phone what changed in
one file since a change it names: who, when, and the file's text then and now.
Only a phone sign-in of the workspace's owner reads it, while the workspace shows
on the phone. Everyone else gets the answer for a workspace that isn't there.

- The file is named by its object ID and has to be the one at its path on `main`
  now. The change it starts from has to be that object's own, so an ID from
  another file or workspace compares nothing.
- A file at a hidden path reads as missing. If it was at one before, neither that
  path nor the text it held there is sent, and the list says it leaves some out.
- Authors follow the rules above, but everyone a change records is listed.
- It lists every save since the change it starts from. The log doesn't record
  which ones the relay refused, so the answer says when one may have been. A save
  from before the workspace was last restored isn't listed.
- Each text is at most 512 KiB, and the relay checks a version's size before it
  reads any of it. The answer isn't kept on the phone.

The phone's page edits name its signed-in account as their author, as the
owner's browser's do. The relay records it only when it matches the account that
opened the connection, and refuses an edit from either that names an agent.

See the [work reference tests](../../services/sync-relay/src/phoneWorkReferences.test.ts).

## A phone lists the questions its account's own agents asked

`GET /sync/account/open-questions` requires a phone Bearer session. A cookie, a
desktop session and a fenced account answer 404. It covers only the workspaces
the account owns now that show on its phone, read in one transaction with
nothing awaited between the sign-in's check and the answer.

A question counts only when an agent wrote it as this account. The relay admits
a message's author account from the signed-in sender, never from the message's
words, so a question asked by a recipient of a share, or by that person's agent,
is left out of the list and its count. So are a thread the log puts on a hidden
file, a deleted question, and anything from before the last restore, and the
answer doesn't say so.

The answer holds IDs and the time asked, and none of the question's words. It
authorizes nothing. Before a phone shows a question it reads the thread as any
phone read does, and an answer is written as any reply is: when another answer
already won, the reply still posts and the question keeps the first.

A decision counts only when every copy would take it, so a malformed one neither
hides a question nor breaks the list. A share recipient who can write to a Room
can still send a valid decision that marks a question open or resolved. The relay
checks the thread it names and not the question's own, so that reaches any
question whose ID they know, here and in every copy alike.

Each read takes a fixed number of decisions and messages, shared across the
account's workspaces, and says its list is cut short when there are more.

See the [open question tests](../../services/sync-relay/src/openQuestions.test.ts).

## A home lists its own agents' questions on this computer

The desktop's `listOpenQuestions` reads one home from the engine on this
computer, with no account and no network. The window names only the workspace.
The main process reads the account that owns it from its own records, and
refuses a received share or a joined workspace.

A question counts only when an agent wrote it, and its message has the owner's
account or none. The relay admits an agent message's author account from the
signed-in sender and refuses one without it. The engine never sends a message
with no account, so an agent's was written on this computer. The home trusts its own relay
for this: the engine doesn't check a pulled message again, so an unattributed
one from a relay that skipped the rule would count as the owner's agent's. A
display name never counts.
So a question asked by a recipient of a share, or by that person's agent, is
left out.

Also left out are deleted and answered questions, chats on hidden files, direct
messages, and Groups joined from another person's share, whose own relay vouches
for their authors. A file counts as hidden by its paths in any version, and once
deleted from the active one, also by its last path and the paths its chats
recorded. The answer doesn't say what a rule left out.

The answer holds IDs, the time asked and the thread's place, and none of the
question's words. It authorizes nothing. As on the phone, a share recipient who
can write to a Room can send a valid decision that marks a question open or
resolved.

Each read walks at most 100,000 of the workspace's decisions, looks up at most
10,000 open ones, reads 50,000 rows of file paths and lists 200. Past any of these it
says its list is cut short, as it does when it leaves out a question whose IDs
the desktop can't open (over 200 characters) or whose time the answer can't hold.

The CLI and MCP don't offer this list. Their chat reads already show the open
questions in the chats an agent reads, and a list across a home would tell any
agent run what every other agent is waiting for.

See the [engine tests](../../crates/dohc-engine-domain/tests/chats_open_questions.rs)
and the [bridge tests](../../apps/desktop/src/ipc/chatsIpc.test.ts).

## A phone answers an agent's question from its alert

An iPhone can send a reply typed in an alert, without opening dohc. iOS asks for the phone to be
unlocked first, and the saved sign-in stays readable only while it is. The alert authorizes nothing.
The relay offers Reply only in an alert that shows the words of an open question without choices, asked
by the account's own agent. That mark only shows the field.
The phone sends the reply only when the alert names its current sign-in's registration, and fresh
reads show that the account still shows that workspace on its phone and that the exact message is
still an open text question the account's own agent asks, which this phone hasn't answered. It then
goes through the outbox as any answer does, so the server checks it again, under an operation ID the
phone makes, never one the alert gives.

As the reply arrives, iOS is given an alert to show unless dohc withdraws it. It says "Not sent"
until dohc asks the outbox to keep the reply, "May not have been sent" while it does, and that the
reply is still sending after that, so it is true whenever the app ends. It never shows the words the
person typed. A tap keeps them as a draft of that chat and shows them, only to the account that wrote
them, and only from an alert the phone made itself, never from a field in one a server sent.

The end of a sign-in takes down every alert at once, and no words of a reply show after it. While
the phone can't read its sign-in, or whether a Sign out is pending, the alerts stay, and no reply is
sent and no words are shown. A Sign out
deletes a reply the outbox keeps, with the rest of the account's messages. When the server ended the
session, the outbox keeps it for the next sign-in to that account, as it keeps any message, and an
alert without the words says the reply may not have been sent.

See the [alert reply tests](../../apps/mobile/src/push/alertReply.test.ts).

## An Android alert goes only to Google's push service

An Android sign-in names the address its alerts go to, so the relay doesn't trust it.
`PUT /sync/push/android-devices` takes only `https://fcm.googleapis.com/fcm/send/<token>`, and the relay checks it again before each send, with the public-address check and without following redirects.
The operator's `DOHC_RELAY_PUSH_HOSTS` can leave Google out, never widen this.

- Each alert is encrypted to the phone's own key (RFC 8291). Google sees the address, the server's key and contact, each alert's time, size, urgency and lifetime, and nothing that names the chat.
- The checks of an iPhone's alert apply, before and after the account server confirms the sign-in: the binding, the sign-in, Show on phone, the person's access, and their alert preferences.
- Revoking the sign-in or deleting the account ends the binding and its queued alerts in the same transaction, and a registration already on its way can't bind after it. An alert Google has already taken can still reach the phone for up to 15 minutes.
- A sign-in holds one binding, an iPhone's or an Android phone's.

See the [Android alert tests](../../services/sync-relay/src/pushAndroid.test.ts).

## A phone sees who else has its owner's page open

`POST /sync/:workspaceId/ops/pagePeople` takes a page's object ID and requires a
phone Bearer session of the workspace's owner, with Show on phone on. The page's
current path on `main` must be a page the phone shows. A hidden or deleted page,
one that isn't a page, a desktop or browser session, another account and a
workspace hidden from the phone all answer 404. The answer has
`Cache-Control: no-store`.

It names people from the relay's own open connections, never from what a client
says: invited people whose browser has the page open for editing. Each one's
Edit access is checked as the answer is made. The answer never counts the owner,
whichever device they use. Names are looked up in between, so the sign-in, Show
on phone, the page's path and the people are all checked again before it is
sent. Someone who left meanwhile is left out.

Each person is a name, or nothing when they have none or it holds an email
address, as in presence. The answer carries no account, share, connection or
session ID and no caret. At most five people are named and the rest are counted.

Only the owner learns this. The connections are not published as presence, which
View and Comment recipients can read. These people are left out, and the phone
doesn't say so:

- People on a share link's page, and anyone who can only view or comment. Someone
  who accepted the link into their account is an invited person.
- Someone with the page open in dohc on their computer. Its command line and
  agents connect the same way, so a connection doesn't prove a page is on screen.
- The owner's own agents.

Removing or lowering someone's access takes them out of the answer at once. A
browser that vanishes, or signs out, shows until the relay or share-web's gateway
closes its connection.

See the [page people tests](../../services/sync-relay/src/phonePagePeople.test.ts)
and the [live route tests](../../services/sync-relay/src/namedLiveRoutes.test.ts).

## A phone shares a single file by link

An owner's phone session may create or reuse a single-file `view` or `comment`
share link for one visible, non-hidden current file on `main` via
`POST /sync/:workspaceId/ops/shareFileLink`. The route requires a phone Bearer
session, owner role, `Show on phone`, non-fenced account standing, a non-intake
workspace, and an optional `expectedObjectId` match checked inside the commit
transaction, and answers with `Cache-Control: no-store`. Broader share-link creation remains
refused for phone sessions.

## A phone changes its account's personal agents

`/sync/personal-agents` and `/sync/personal-agents/:agentId/:action` take a cookie-less Bearer
account session from the account's computer or phone (`resolvePhoneCapableAccountSession`). A
cookie, or a Bearer beside one, answers 404. A phone may rename and recolor an agent, change what it
reaches, and sign it out, remove, or restore it, with the same checks as the computer: the agent is
the account's own, a reach names only workspaces the account owns, and a reach change names the roster revision it was chosen from. A phone can already turn
`Show on phone` on for any of its account's workspaces, so the reach rules don't depend on it.
See the [personal agent tests](../../services/sync-relay/src/personalAgents.test.ts).

## A phone sees which of its account's agents are running

A computer reports the agent run it has going with `PUT /sync/workspaces/:workspaceId/runs`. That
takes a desktop Bearer session: a phone, a browser session and a cookie are refused. The relay takes the account from the session, checks that it owns
the workspace now, and keeps the run only for an agent that computer declares there. The phone gets
the agent's name from that declaration, never from the report. A report names the agent, run, thread
and starting message by ID and carries no words, and the relay keeps it in memory for 30 seconds. It
is never written to storage. Anything else a report could be wrong about, such as a run that isn't
going, misleads only the account that sent it.

Only the account's own phone session reads runs, in the wake changes it already holds open, with that
read's checks: the session, ownership and Show on phone again after each wait and before the answer.
A run in a thread on a hidden file, or in a thread the log can't place, is left out of the answer and
its digest. When a computer goes from a shown run to a hidden one, the phone sees only that the
shown run is over. No share recipient, link holder, browser or personal
agent gets any of it.

While a workspace's sync is paused, its computer reports nothing, as it keeps the run's Notice to
itself. A run ends when its `agent-run` Notice is in the account's list, and no report starts that run
again while the list holds the Notice. One whose reports stop lapses, and the relay doesn't say how it went. An
absent run never means an agent is idle: dohc can't see agents it didn't start, and an older
desktop reports none.

The Notice also carries how the run ended, which is `finished` only when the agent replied in the
thread it was asked in, and whether the owner or an automation asked for it. The
owner's own computer says so, only for a Notice to themselves. It is for display and authorizes
nothing.

See the [run report tests](../../services/sync-relay/src/activeRuns.test.ts) and the
[desktop report tests](../../apps/desktop/src/chatWakes/agentRunReports.test.ts).

## A personal agent stays out of a shared Room

A canvas's Room is a Group whose folder is the canvas folder. While anyone else can read it, the
account's personal agent takes no part there. That covers a live grant, link or invite on the
workspace, on the Room, or on a path at, inside or holding the canvas folder. A selector the relay
can't read counts as shared. The relay sends the agent no wake from the Room, its chat read answers not found, a wait
drops a Room message whose share began while it held, and a new post there, in a new thread or a
reply, is refused with `personal_agent_room_shared`. A retry of a post that landed before the share
answers with that post and writes nothing. Once no one else can read the Room, the chat read pages
only messages by the agent's own account, so neither its pages nor their cursors show what other
people posted while the Room was shared.

In a private Room, `dohc_read_channel` can link a question to the human owner's answer. The relay
orders decisions across all writers before checking the winning writer and thread. It withholds a
choice unless the exact reply is still visible in the same thread after the last restore. Match
`resolvedByMessageId` and `resolvedByRelaySeq` to the reply and keep its full conditions.
If the answer is unavailable, don’t act on the label alone. Leave work that depends on a
missing question or answer untouched. A decision grants no access.

Only private Room chat history on personal MCP can also return a reply’s `parentMessageId` and
`parentRelaySeq` together. The relay verifies both messages in the same read transaction. Each
must be unique, live and readable by this account in the same thread since the last restore.
The parent can arrive later in sync. A missing or ambiguous match or a lookup or page limit can
leave both fields out. The reference carries no parent content and grants no access.

The parent records where a reply was stored. Fetch it in the same channel with
`before = parentRelaySeq + 1` and `limit = 1`. Verify the thread, ID and sequence. For a correction,
read from the newest page even after a direct lookup. Match both parent fields to the exact
answer and the question it resolved. Check that answer’s branch for other possible subjects.
Other questions elsewhere in the thread can reuse the same labels.

Pages can omit parent fields. Before ruling out another plausible question without them,
even an open one, reread it alone with `before = its relaySeq + 1` and `limit = 1`. Verify the
same thread, message ID and sequence. A fresh lookup budget can recover a missing link.
A large question can still leave no space for it. Missing fields alone cannot establish a
separate branch.

A direct lookup can skip a caption poll under a layout answer. In that branch, “Actually A”
could refer to either poll. If another question sits under the answer, questions share an
answer, scope remains unclear or needed evidence is missing, deleted or too large, ask which
question the person means and leave affected work untouched. If only one question fits,
apply the correction and its conditions to that draft alone. Preserve each recorded vote and
report the exact correction separately.

The question's optional `currentFiles` lists readable attachments by current Main path and digest.
The relay follows the tracked object, never a saved path hint. It can omit files, including when a
lookup or response reaches its limit. The list says nothing about the contents at decision time.
Read with `dohc_read_file` by `blobSha256`, then reread the same question and verify the path and
digest still match. A copy can keep an old digest readable after the attached file changes.
See the [personal agent tests](../../services/sync-relay/src/personalAgents.test.ts).

## An agent stays out of a shared Room on this computer

While anyone else can read a canvas's Room, or dohc can't confirm who can, an agent that calls
dohc's CLI or MCP tools on this computer takes no part there. That covers agents you connect,
agents that give no name and runs started from another chat. The Room's own run is the exception
and works in its own Room. An agent's watch, inbox, unread requests and threads, mentions of its
handle, notices, forwarding to its thread and reminders leave the Room out. A post, reply or
reaction an agent makes in the Room is refused when the write commits. An agent deletes only
messages it wrote there, and an agent that gives no name deletes none. The refusal says whether
the Room is shared or dohc couldn't check it. Posts in the canvas's Group outside the Room's chat
work as before.

MCP's `dohc_delete_message` is owner-only everywhere. dohc refuses a Room's run, an automation,
and a caller it can't identify while either works or a private question is open.

dohc reads sharing from what this computer last listed. After it pulls changes, or while it can't
tell, a request waits until dohc lists who can read the canvas again. While agents wait, a home
runs one check at a time, each with one listing, and only a listing no pull overlapped wakes them.
While a pull keeps overlapping, the next check starts 2, 5 and then 15 seconds after the last, and
then once a minute. A usable answer starts the gaps over. With no usable answer, a paced listing a
minute later checks again only while an agent waits; an agent that only asks is checked at the
home's regular listing. Checks stop once no agent waits. The checks of every home on one relay
account share one allowance: 10 at once, then one every 4 seconds. A check waits its turn and then
for any pull under way, and gives its turn back once no agent needs it. An agent's write lists
first, at most once every 15 seconds with no usable answer. A message forwarded to an agent's
thread, or a delete, checks the Room again just before it goes. After a share ends, what was asked
while it lasted doesn't arrive as new work. Reads it asks for by id or by thread still answer.

Your own CLI commands work in the Room as before, except while an automation's run works in that
home. dohc can't then tell your commands from the run's, so they get an agent's view and stay out
of a shared Room until the run ends. A command that carries the secret of a run that has ended
counts as an agent's too. Like owner-only commands, the rule sits within this computer's account,
so it doesn't stop another process running as the same OS user from calling the CLI. See the
[CLI server tests](../../apps/desktop/src/cli/cliServer.test.ts) and the
[agent thread tests](../../apps/desktop/src/agentThreads/agentThreads.test.ts).

## Dataset hosts commit authority

A transactional dataset's checkpoint and committed journal are authoritative.
Isolated workers evaluate approved operations and materialize committed events.
The host rechecks access and commits changes, retry receipts, history, file
associations, quotas, and the revision together. Recovery applies committed events
without rerunning authored code.

Collections, apps, forms, imports, and agent tools use that authority.
Document Collections keep record properties in the live document's frontmatter
map and project them to Markdown on settlement, without a second field writer.
Shared datasets have one configured writer; unavailable hosts cannot accept
offline shared writes. Cross-dataset transactions are unsupported.
See the [runtime contract](../../packages/app-backend-runtime/README.md).

A write attaches a file only when its caller may reach it. The Owner with no
App, directly or through their agent, attaches any of the Collection's staged or
attached files. Every other caller, an Owner's App included, attaches only
files it uploaded itself, so an App that edits a record should leave
out attachment fields it does not change. Both hosts apply this one rule
(`attachesOthersFiles` in `dataset-blobs.ts`), which relies on the shared host
refusing App access whose authority names no App. Every file a write can't
attach, whether another's, expired or unknown, gets the same `file_not_attachable`
refusal, so the answer never tells which. Both run the same
[attach cases](../../packages/app-backend-runtime/src/dataset-staging.test-helper.ts).

A published app hears that its Collections changed through a held read:
`/sync/link/app-publications/<id>/backend/events` for a link, and
`/sync/<workspace>/app-publications/<id>/backend/events` for a phone launch.
It returns only each Collection's alias and revision. Callers learn when someone
writes there without seeing what changed. It lists only the Collections where the caller can run one of the
app's read operations: the same check an invoke makes, including pause, block,
narrowing, archive, and withdrawal.
A Collection the caller can only write to is left out, and with none left the
relay refuses. The relay checks access and the caller's sign-in or phone launch
again before every answer. It wakes held reads at least once a second while writes
happen, so a held read whose access ended is refused within about a second.
Held reads are capped at 256 per link grant or per signed-in person in a
workspace, and 1,024 in all. Link reads count against the link read budget, and
signed-in reads against a budget of their own per person.
See the [route tests](../../services/sync-relay/src/datasetRoutes.test.ts).

Persistent Collection workers isolate SQLite memory differently by host runtime.
Desktop Electron utility processes and Node.js builds linked against a shared SQLite
with `SQLITE_DEFAULT_MEMSTATUS=1` (such as Homebrew Node on macOS) enforce
`PRAGMA hard_heap_limit=67108864` (64 MiB) inside SQLite's allocator, returning
`SQLITE_NOMEM`, which the worker surfaces as a `resource_limit` refusal naming the
64 MiB SQLite memory limit without killing the worker. Official standalone Node.js
builds (`services/sync-relay`) bundle `node:sqlite` with `SQLITE_DEFAULT_MEMSTATUS=0`,
which ignores `PRAGMA hard_heap_limit`. When `DEFAULT_MEMSTATUS=0` is detected,
persistent workers enable a 256 MiB peak-RSS ceiling on their budget watch thread
during budgeted steps (app code and dataset checks, polled every 50 ms and rechecked
at step completion). Crossing the ceiling kills and recycles the worker with
`worker_budget` naming the limit, unit, and observed peak usage. Because this
watchdog observes OS RSS after pages fault rather than inside SQLite's allocator, it
bounds sustained and completed allocations without replacing host memory limits.
Snapshot evaluations (`child.ts`) on standalone Node with `DEFAULT_MEMSTATUS=0` rely
on `deadlineMs` and `PRAGMA max_page_count`.

## An action can wait for a person each time

An owner's action with `needsApproval` saves only with a person's yes. The host
that keeps the Collection checks it after the action ran and before anything is
saved, against the rules approved now, whatever rules the caller is bound to. A
saved receipt still answers a retry. Batches, apps, automations and webhooks
have no way to carry a yes, so the host refuses them.

The yes is the `approved` field of one invocation, never part of a request an
app, command or agent sends. The desktop's main process sets it in two cases: a
person ran the action in dohc's window, or they chose **Run** for a call that
waits there. That yes covers one call by one agent, under the rules approved when
dohc asked. Waiting calls live in memory. Only operations of the window can list
and answer them, so an agent can't answer its own. The server takes the field only
from the owner signed in on a desktop, and trusts that desktop to have asked.

While the approved rules have such an action, commands and agents can't approve
other rules for that Collection, delete it, or approve a staged app that changes
them. A window can.

This is a check on what an agent does through dohc, not a sandbox. The owner's
agent keeps the Collection's other owner operations, and a program that runs as
the same user on the computer can reach the files under `.dohc` itself. See the
[host](../../packages/app-backend-runtime/src/dataset-host.ts) and the
[waiting calls](../../apps/desktop/src/workspaces/actionApprovals.ts).

## The Owner approves Collection rules

Only the Owner can create a relay-hosted Collection or approve its rules and
migrations. The dataset host checks that authority separately from the permissions
to run data operations and checks it again in the commit transaction. It refuses
approval requests from agents and phone launches.

Each approved revision records the approver's user ID and role. Recovery preserves
that record. Account deletion removes the ID. Rules a former Admin approved stay
in effect. The Owner can confirm them without running a migration. Confirmation
records the Owner as the approver. See [ADR 0023](adr/0023-share-is-the-only-access-model.md).

## Automation edits do not widen access

An automation can reach only what all its Collection's editors can reach.
The executor checks each target even when it runs on the owner's computer.
Personal steps use one person's access and remain limited to Collections only
that person can edit. Sharing can stop steps that exceed the editors' common access.

Before a personal agent runs, the executor also checks who started the chain.
It follows saved parent claims back to the owner's action or an independent schedule.
A shared press, a collaborator's edit or Group post, a link or form submission,
and a webhook cannot wake the owner's agent through a later automation.
On a connected home, an unattributed change skips the wake. Other allowed steps continue.
The relay marks checked wakes for delivery. Desktop skips older unverified notices,
saved intents and queued agent requests while keeping chat history and separate personal requests.

When unchanged steps become allowed after an editor is removed, a step that was never allowed
before (or whose code files changed while stopped) waits for a current editor to confirm it; a step
that was already allowed at the exact same definition and code files before narrowing resumes
automatically. Removing an editor cannot silently activate their stopped code.

Record-triggered runs originate on the device that journals the triggering change.
Schedules, Group messages, and buttons pressed in a received share run on the
configured automation host. Shared presses require the presser's current named
Edit grant and expire after 30 days if unclaimed. Revoked presses cannot run.
Claims and idempotent workspace writes bound crash retries; they do not provide
exactly-once external effects.
The [reach tests](../../packages/automation-executor/src/automationReach.test.ts)
and [verdict tests](../../packages/automation-executor/src/reachVerdicts.test.ts)
cover the access rules.

## Direct Collection writes stay narrow

Edit on a Collection permits validated changes to its `collection.yaml` and
`automations.yaml`. Named recipients and Edit link holders can also create a
Collection with its first records inside a shared folder.
Named recipients must choose to propose other file changes.
Link holders cannot submit proposals, so unsupported changes are refused.
A named recipient at Edit can also offer the canvas's owner a Personal app.
It uses the same proposal route and grant, and carries only the new files the
app is built from, read again from inside that app's own folder and checked
against the captured hashes. An app folder with data or images must list its
files in `inputs`, so none of the person's own files goes along unnoticed. An
offer runs nothing and grants nothing. Before
the owner accepts, their dohc names the lists the app asks for from their own
approved Collections, never from the offer's words. The relay refuses to
accept an offered app while one of its names is taken. The accepted app then
needs the owner's review like any other build, before it opens on their
computer or goes to their phone.
A dependent named grant needs promotion before it receives this direct lane.
Edit link holders can change the Collection's own files, with their grant and
server-minted link principal recorded as authors.

The relay checks current grant generation, expected file state, and content before
commit. The owner's engine admits only the allowed files and authors from the
relay's origin. Each author kind requires working stop and restore.
See the [Collection write tests](../../services/sync-relay/src/collectionWrites.test.ts).

## Row rules keep each person's records

A generated read, edit, or delete with a `rowFilter` reaches only records whose
field holds the caller's value. A generated create with a `rowStamp` writes that
value. The value comes from the caller the host builds from current credentials:
a named recipient's account, a link visitor's `appUserId`, or the caller's grant. Only the
host sets `appUserId`, from a verified app sign-in. The owner and automations
reach every record and stamp `null`. A caller without the value is refused before
the action reads its input: `sign_in_required` for a link visitor, `forbidden`
otherwise.

The filter is part of each query, and an edit or delete first reads the record
with the filter inside the action's transaction. Another person's record is
`not_found`. Only Owner creates and edits may list a field any rule uses, so
nobody else can stamp, claim, or hand off a record.

Rules run only in generated operation source. Every host refuses a revision
with rules whose operation source is not dohc's generated source. A changed
rule changes the revision's access, so every app using the action needs
approval again, whatever its scope. Descriptions show a rule only to a caller
who can see its field.

Known limits: a unique field or a related record can show that another
person's value exists, and a related record's id is visible. Every visitor of
one share link has the same `caller.grantId`. One app sign-in covers the apps
on one share link.
See the [generated operation tests](../../apps/desktop/src/workspaces/datasetGenerator.test.ts)
and the [contract tests](../../packages/security-contract/src/dataset.test.ts).

## A shared app reads a whole list in long pages

When an app follows a list page after page, the page dohc runs around it sends
`x-dohc-app-page-rows` with the read. For a generated read, the relay then
answers up to 900 rows, 256 KiB in all, instead of the 100 an app can ask for.
It runs its own copy of the approved read, which differs only in how many rows
a page holds, with the same access, revision, and row checks. It runs that copy
too when the rows an app asked for hold over 256 KiB, to answer fewer. Stored
and approved rules stay as they are, and hand-written reads ignore the header. A
long page counts as one call against every limit, as a hand-written read of the
same size does.

The page also keeps a copy of the lists the app reads, up to 8 MiB in all,
and sends `x-dohc-app-changes` when the app reads the list again. It names the
state it holds by revision and token. The token is a hash over the Collection's
history up to that revision, the approved rules, the caller and their access,
so it means nothing to another caller or after a new approval. When it still
fits, the relay checks access as for any read, finds the records changed since
in the Collection's history, and runs its copy of the read for those records
alone. The answer holds the ones the caller may list now, and the ids of
changed records that were there at the named revision. A record added and
removed since is not named. The page puts the rows in place, and serves the
app's next pages from its copy for 5 seconds, or until it hears of a newer
revision. After that each page is checked by the relay again. The app never sees the header, token or ids.

The relay answers an ordinary page instead when a read is hand-written, when an
operation has a row rule (`rowFilter`), when dohc did not generate the tables
(another collation would sort differently), after a new approval or a table
change, and past 900 changed records, 1,000 changes or 1 MiB of history. See the
[list changes test](../../packages/app-backend-runtime/src/list-changes.test.ts),
which compares random lists with whole reads.

The relay tells a link that it called too fast (`429`) only for an operation or
upload it may make now. The answer for a file is the same whether or not the
file exists. Anything else a link asks for while over a limit answers `404`, as
if it did not exist. See the
[Collection host tests](../../packages/app-backend-runtime/src/dataset-host.test.ts)
and the [admission test](../../services/sync-relay/src/datasetLinkRefusal.test.ts).

## A link visitor signs in to its apps on dohc's own page

A share-link visitor signs in to the link's apps with a code emailed to them,
or in one click as their signed-in dohc account (which issues the same
app-scoped session for their verified dohc email address without sending a
code). Only an app whose approved version says `"signIn": true` takes part, and
the owner's Review card says so. A launch of any other app never reads the
sign-in cookie, so opening it leaves the visitor signed in. The relay refuses
sign-in steps for such an app and gives its backend calls no `appUserId`.
The sign-in belongs to the link's share, so it never reaches another share or
workspace. Only the viewer page takes the address, code, or account confirmation.
An app's Sign in and Sign out send the whole tab there, so the app frame never
sees either.

Share-web takes a sign-in step only from the viewer origin, from a browser
holding the link's cookie, and with the visitor's network address. It sends the
step to the relay with the link's capability, profile secret, and share-web's
exchange key. The relay refuses a step without that key and origin, with a
cookie (except on the explicit `step: "account"` route, which forwards only the
browser's dohc account cookie with an exact `expectedUserId` match and verifies
a non-fenced browser session), or for an app the link can't open. It limits
codes by the visitor's network, the email address, and the app's owner, and
limits code verification and account sign-in attempts by the visitor's network.

The session lives in a `__Host-` cookie on the viewer origin, one for each
link. It is HttpOnly and SameSite=Strict. A launch reads it once, asks the
relay whose it is, and binds the answer to that launch alone. The session goes
only with the app's backend calls and its Collection file reads. The app's own
document and outside services never carry it. The app learns only
`{ appUserId, email }`. The code email names no one, so a visitor never learns
the owner's address from it.

The relay resolves the session on every backend call, inside the link's share.
A session from another share resolves to nobody. A malformed session, or one
without share-web's key, is refused. A database failure answers 503, so it
never acts as a sign-out.

Known limits: an app already open in another tab shows its old sign-in until
it opens again. Its backend calls act signed out at once.
See the [relay sign-in tests](../../services/sync-relay/src/datasetRoutes.test.ts)
and the [launch tests](../../services/share-web/src/appLaunch.test.ts).

The owner can preview such an app that uses a Collection's actions as a link's
visitor on their own computer, in their own solo personal workspace (unsynced,
paused-sync, or solo synced with no current or former editors verified against
the relay roster), so no other person's sign-in or records are exposed. Main
runs the app in a visitor-isolated network partition as a link caller with a
fixed test visitor's `appUserId`. The app gets the link's actions, no
owner-only outside calls (and no outside calls at all on synced homes), no
direct internet requests, and none of the owner's tab actions. On synced homes,
preview runs against a disposable local copy seeded strictly from the owner's
verified Collection replica without contacting the relay. Only the owner's View
as choice or the app's own pressed Sign in or Sign out changes the visitor. See
the [preview tests](../../apps/desktop/src/workspaces/localDatasetApps.test.ts)
and [synced preview tests](../../apps/desktop/src/workspaces/serverDatasetApps.test.ts).

## Document Collections in a canvas share

A canvas share can include lists whose records are Markdown files. Their folders aren't paths of the grant. The relay keeps each folder with the share, pinned to the object that was its `collection.yaml` when the owner shared, and checks it on every read, comment, proposal and live edit.

- Only `.md` files directly in the folder take the share's level. `collection.yaml` is read-only at every level. The relay refuses every other file in or beside the folder.
- A record counts by where its object is now. Once it leaves the folder or is deleted, its content, earlier versions, comments and live edits are refused, including by a content hash the person saved. The log then holds a delete with no content for the name they knew. It never gives the new name, and never names a record that left before the share. A record that left and came back before the share is known only from its return, except that all its comments [come with the share](#sharing-a-place-shares-its-comments).
- The relay acts on a move once the owner's computer sends it. dohc refuses to move a record while someone has it open for live editing. If another app moves that file, dohc asks the owner what to do, and the record stays shared until they answer.
- The list ends for good once the pinned object leaves `collection.yaml` or another file replaces it there. Either way, the log then holds a delete with no content for `collection.yaml`. A conflicting file from another computer that doesn't replace it ends nothing, and neither does a move or delete the relay refused. A different list at the same path isn't shared.
- Only named grants without a parent link grant reach a list. Link visitors, and people who signed in through a link, are refused. To give them the list, share the canvas with them by name.
- Records a person changes at Edit can run the list's automations, which act as the owner. The person can't change what those automations do. If one runs code kept in a record, that person counts as its editor, and dohc stops the steps they couldn't take themselves.
- The browser page an invitation opens at Edit lists the canvas's own files, not a list's records.
- The recipient's desktop keeps the folders with its copy and applies the same limits, but the relay decides. Files already delivered stay on the recipient's computer when access ends.

The tests are in [canvasShareCollections.test.ts](../../services/sync-relay/src/canvasShareCollections.test.ts) and [canvasShareRecordEditing.test.ts](../../services/sync-relay/src/canvasShareRecordEditing.test.ts).

## Share canvas moves a file in only for the people it names

A canvas share reaches one folder. A file placed from elsewhere in the home stays outside it, and Share canvas names each one and says the other person won't see it. **Move here** moves that one file into the canvas's folder, and **Move back** returns it. While nobody has the canvas, a move grants nothing: the invitation the owner sends next does. Once people have it, they get the file at their level, so the dialog names them beside it. The click sends the account or invitation behind each name, and main moves the file only if the server still lists exactly these. While a link, a Group or the whole workspace has the canvas, nothing moves, since the dialog can't name who would see it. The file's earlier comments [stay with the owner](#sharing-a-place-shares-its-comments), except threads these people had on the canvas before, which come back with the replies written since.

The window asks and shows the answer. Main decides, with one rule for the buttons and for the click ([canvasFileMoves.ts](../../apps/desktop/src/workspaces/canvasFileMoves.ts)). For the click it asks the server, then takes the workspace's lock and checks this computer again, right before the file moves. It moves only when all of this is true:

- Main is the open version, the canvas still has the widget, and the widget's reference still names a file at the path the dialog showed.
- The file isn't another person's, kept out of sharing, part of a list or app, another canvas's sketch or over 10 MB. Neither is the place it lands on, and nothing is there. An app at the top of the home keeps only the files publishing would build it from.
- No window holds text for it that isn't in the file. Each window first saves its drafts and sends its live page's edits. Text that only reached Recovery counts as unsaved.
- The canvas's folder never held a list, as the server remembers it. A share leaves such a folder's files out, so the other person wouldn't get the file.
- A listing of the home's shares that started after the click shows no link or Group that has the canvas, the same people on it as the dialog named, and nobody else who can open the file or the path it lands on. A share is kept by path and outlives its file, so the check reads the shares themselves and an empty path counts. No listing within the relay's timeout means no move.

A share this computer sends in that home meanwhile waits until the file has moved, and a move waits up to five seconds for one already sent ([shareChangeGate.ts](../../apps/desktop/src/workspaces/shareChangeGate.ts)). Ending someone's access never waits. A share made on another computer after the listing can't be seen, so the listing counts for five seconds from when it was asked. One this computer sent that timed out may still reach the server, and can't be seen either. The relay still decides what each share reaches.

## Canvas layouts in a share

When a share reaches a canvas layout, the relay sends a recipient copy at the same path. It keeps the canvas name, Room binding, arrangement and work references. List widgets keep their type, grouping or date field and sort order. The relay leaves out searches, filters, web widgets and unrecognized widgets, including on lists the owner shared. This applies to named and link reads and to earlier layouts that Edit can read. It changes no list or Room grant.

The copy has its own content hash. A download must still pass the original revision's access checks. A layout stays a layout for people with a share after it is renamed and edited, as long as it still reads as one, valid, broken or cut off. Once it is rewritten as another file, its new contents are shared like any other file's, and its earlier revisions stay a layout's. A file that has been a layout opens for live editing only for its owner, because a live page carries its earlier text. In a recipient's search, a moved layout has no result, and a rewritten one shows only its name. A copy is a separate file with its own history. A recipient’s personal agent gets the same trimmed copy as the recipient. An ordinary file containing identical bytes can independently grant them. Owner files, earlier downloads, and content someone separately included in a Room post or page stay as they were. Older servers can still send complete layouts.

## A canvas background runs apart from the workspace

A canvas folder can hold `canvas.background.html`, a page dohc draws behind the widgets. It runs in the visual preview sandbox: an opaque origin with scripts only, and no web requests, storage, permissions, dohc bridge or workspace files. dohc also keeps sound, the pointer and the keyboard from it. `inert` alone does not stop a frame in another process from focusing itself, so the main window turns on Chromium's `focus-without-user-activation` policy and the frame is denied it. The window also requires a click before a page makes sound, and a background never gets one. Both rules reach any frame the page adds, and refuse every sandboxed frame by default. A new frame that may focus itself or play sound needs `allow="focus-without-user-activation *; autoplay *"`. A background can still use the processor, so dohc runs it only while its canvas is in view.

The page starts by itself in a home the person owns, as their own `.html` files do. Anyone or any agent who can write there can change it, and an owner who accepts a proposed change to this file runs it at once if the canvas is open, or the next time it opens. On a received canvas it waits for **Play background**, and a page that changes, is deleted and written again, or could not be read waits for it again. See the [tests](../../apps/desktop/src/renderer/canvas/CanvasBackground.test.tsx).

## Edit can move widgets on a shared canvas

The relay refuses a recipient's change to a layout file. A person with Edit instead sends `POST /sync/shares/:shareId/canvas-moves`: a canvas ID and, for each widget, its ID, the bounds they last saw and the new bounds. The request has no field for anything else, and the relay applies it to the owner's own layout. It can't add, remove or repoint a widget, change the Room's link, or reach a view, the title or a widget the recipient copy leaves out.

- The relay checks the grant, its level and its generation when the request arrives and again in the transaction that writes. View, Comment and link visitors are refused, and so is a move that waited while access ended.
- A widget must be open to that person: a file or list in the share, an app they can open, or the Room when their Room share is live. A hidden, unshared, missing or changed widget gets one answer, so a refusal doesn't say which it was.
- A move names the bounds it started from. If the owner moved the widget meanwhile, nothing changes.
- The relay records the move under the person's account, whether they or their agent sent it. The owner sees it in History and can restore the layout.

The window and the person's agent send the same request. An agent's revision for a shared widget is its bounds, so it shows nothing about the owner's copy. See the [relay tests](../../services/sync-relay/src/canvasMoves.test.ts).

## Share history needs Edit

A View or Comment grant reads current files only, by link or by name.
The relay serves such a grant a file's content only while it is that file's
current state. No log op, content hash, blob, or live document
session gives it a version replaced earlier. It keeps following later changes.
A file moved into the share arrives as a new file, and one moved out is removed,
at every level. Neither names the path outside the share. A person
shared with by name gets an arrived version only while it is the current file,
even at Edit.
The log keeps a change the relay refused because the file had changed, its new
name was in use, or dohc keeps no file under that name, such as `.env`. It changes nothing for a recipient, as it changes nothing on
Main or in the version it names. The relay records the refusal as it writes the
change, and never works it out later. A change from before the relay kept this
record has none, so recipients are still told of it.
The relay reads the level from the current grant on every request, so a
narrowed grant loses history on its next read. Bytes a device already holds stay there.

An Edit grant reads the share's retained history. A named Edit recipient reads
every version that an op admitted by its selector names, with no epoch floor and
no grant-time cutoff.
A link with Edit reads earlier revisions only while the same file remains
continuously inside its share and the revision remains above the workspace's
epoch floor. Deletion or movement outside the share withdraws that file's
history from the link immediately. Moving it back does not restore earlier
access. A content hash alone grants nothing.

A named person reads and answers the comments on a file only while the share
covers the file's place on Main. That place is where Main's last accepted change
put the file. A change in another version, or one the relay refused, doesn't
move it. A share of a named version carries no comments. The owner reads every
comment. Which threads the person reads is [its own rule](#sharing-a-place-shares-its-comments).

A named person's direct write or proposal names each file's content by its hash. The
relay takes only hashes that person uploaded to the workspace through a share, and asks
for any other as a missing upload, whether or not the workspace stores it. The record of
an upload goes with its blob and with the person's account. Links and agents send
content in the request, and the relay computes the hash.
See [who uploaded each blob](../../services/sync-relay/src/storage/shareUploads.ts).

An overwrite leaves previous content readable to Edit within retention. Removing
sensitive text from an Edit share requires withdrawing the file or revoking the grant.
Every read rechecks current authority and uses bounded history scans.
See [share reads](../../services/sync-relay/src/shareReadQueries.ts) and the
[named recipient tests](../../services/sync-relay/src/namedShareHistory.test.ts).

## Sharing a place shares its comments

Sharing a file, folder, canvas or list with someone by name shares the comments on it, also when the file was renamed, moved or merged there before. Moving a file into a place that is already shared leaves its earlier threads with the owner. dohc asks nothing at either step.

- A thread is read whole or not at all. The file must be in the share now, and must have been in it when the thread started, or when the place was first shared if that is later. The order of the server's log decides, never a client's clock.
- A place stays shared from the first person the owner names until the last one is removed. Everyone invited there by name reads the same threads, whoever came first. Undo of a removal goes on from there. Once nobody is left, sharing the place again brings every comment on it.
- A folder shared inside a shared one, or around one, doesn't bring out a thread that people already named on any of those folders can't read.
- A file that leaves and returns shows the threads its people had, with the replies written meanwhile. A thread started while it was away stays with the owner.
- The server can give a comment before the copy has its file, and gives none while the file is away or before it arrives. The copy keeps nothing of such a comment. It marks where in the log that was, and at the end of the log goes back there once the file is here ([source](../../crates/dohc-engine-sync/src/share_comments.rs)). When comments reached the server before their file, the file says from where, and only for threads its reader may read. A copy from before this rule reads the whole log once.
- Only a move the server accepted on Main counts, whoever made it. A merge from a version is one.
- A link carries no comments, and neither does the copy someone opened from one. Once the owner names that person, the copy reads the threads that start from then on. Replies on an older thread stay out of it too. To give them the earlier threads, the owner removes them and invites them by name.
- A list in a canvas share counts until it ends. Sharing its folder again then brings the comments there.
- A person can't reply to a thread they can't read, and gets no alert or work link for it.
- The server tells the owner's app, phone and agents which threads on a shared file nobody else reads, by asking the filter that serves each share. dohc marks them "Only you", and marks none while the server can't say, a change here is still to be sent, or something changed since its last answer. Nobody else can ask, and what a recipient gets doesn't mention these threads.

The app sends its recorded changes before it shares files or names a link's person, and waits at most 10 seconds. If they arrive later, a file moved in just before counts as moved into a shared place.

Limits:

- A link's copy may miss a thread that starts between the removal of its person's name and Undo.
- When a home gets a new stream after a restore, no file counts as anywhere until the server has it again.
- A thread that reaches the server before its file counts where the file first arrived on Main and where the thread says it was. Both must be in the share.
- A list in a canvas share gives up a record by its path alone. A copy that starts while the record is away can't tell which file that was, so it may miss the replies from before the record returned.
- People named before the server had this rule start at its update and keep the comments they showed. Comments already on a person's computer stay there.

See the [rule](../../services/sync-relay/src/storage/sharedComments.ts) and its [tests](../../services/sync-relay/src/sharedFileComments.test.ts).

## Protected `.env` files

`.env`, `.env.local`, `.env.production` and every other `.env.*` name, any `*.env` file,
and everything under a `.env/` folder are protected files. The engine stores them only
encrypted with `.dohc/engine/secret.key`, and they never reach shares, app publication,
or agents through dohc. Search never indexes them. The desktop text search can read some
of them in the main process, but it drops their matches before results reach the window.
The templates `.env.example`, `.env.template` and `.env.sample` are ordinary files, so a
project can share its settings without values. The Rust floor
(`crates/dohc-engine-files/src/policy.rs`) and the TypeScript floor
(`packages/security-contract/src/enginePathFloor.ts`) decide this the same way, which the
shared fixtures test. Older builds kept templates as protected files. An engine migration
deletes those encrypted rows once and leaves the file on disk and its ordinary history
alone. Sync still skips template operations that older peers send.

A computer that receives protected files without the key keeps syncing everything else
and leaves them locked. The key leaves a computer only wrapped by the owner's passphrase
(scrypt and AES-GCM) with a key check, and Unlock in Settings › Sync installs it and
restores the protected files missing on disk. The relay replaces a wrapped key only with
one that wraps the same key, and keeps no history copy of it.

The protected copies dohc keeps in `.dohc/local` are plain text, because the key sits
beside them. On Windows that folder and every staged file are private to the user
(`crates/dohc-windows-files/src/private_dir.rs`,
`crates/dohc-engine-files/src/materialize/staged_dacl.rs`). Deleting a protected file in
the Explorer removes it outright when History holds its exact bytes, so it never reaches
the system trash in plain text; restore it from History. A file History can't hold, or
one dohc can't move aside first, goes to the trash as before.

## Workspace secrets and outbound HTTPS

Workspace automation secrets are separate from `.env` secret files. They stay write-only
and outside the workspace directory, so copying a workspace or running a file-based agent
inside it never exposes secret values.

Each secret belongs to one workspace and has one fixed purpose:

- `http-header`: an opaque credential (printable ASCII without tabs or line breaks, up to
  4 KiB) pinned to 1–10 exact lowercase public hostnames. It can be attached only to
  requests whose canonical host matches that list.
- `http-url`: a complete public HTTPS URL (port 443, no credentials, no fragment, no IP
  literals or local hosts, up to 2 KiB), reserved for outbound destination URLs and never
  returned by any list or metadata API.

Creating, rotating, and deleting workspace secrets happen only through the desktop
Settings UI. Add uses create-only semantics and Replace updates an existing name, so a
stale list cannot silently overwrite a secret. CLI and MCP doors expose no secret
mutation operations, preventing local or connected agents from overwriting a secret URL
or credential. Saved secret values never return to the renderer; while the owner types a
new value in the desktop Settings dialog, the unsaved input lives transiently in the
trusted desktop renderer until saved, cancelled, or unmounted, isolated from sandboxed
apps and previews.

Storage follows the workspace's sync mode:

- **Local-only workspaces** seal secrets in the desktop profile's `workspace-secrets/`
  folder (`0700` directory, `0600` file) with Electron `safeStorage`. On Linux, dohc
  checks that `safeStorage.getSelectedStorageBackend()` is neither `basic_text` nor
  `unknown` and refuses to store secrets when no OS keyring is active. Each vault file
  seals its whole record (values, usages, allowed hosts, generations, and dates) with
  AES-256-GCM under a random data key that `safeStorage` wraps, with the workspace ID as
  additional data. An edited, swapped, or copied vault, or one an older dohc wrote, fails
  closed instead of appearing empty, so existing ciphertext cannot be overwritten; the
  owner can delete it in Settings and add the secrets again. The local HTTP step approval
  file is sealed the same way, and an edited or unreadable one reads as no approvals.
  `safeStorage` on macOS and Linux encrypts without a MAC, and Windows DPAPI does not stop
  other code running as the same user, so the GCM seal is what detects edits. OS keychain
  storage keeps values out of workspace files and API responses; it does not defend
  against arbitrary code running as the same OS user, and it does not detect a rollback to
  an older copy of a vault or approval file. Turning on sync later does not automatically
  copy local secrets to the server; Settings offers an explicit owner-confirmed copy to the
  destination server (disclosing that the server operator can unseal server secrets,
  skipping existing server names, and keeping the local copies until the owner separately
  deletes them). Removing or forgetting a workspace deletes its vault and approval file
  after the owner confirms and the workspace leaves the list; a failed delete is logged and
  leaves only an unused file. Pausing sync on a synced workspace keeps its server binding
  (never falling back to local keychain storage) so the owner can still inspect or update
  server secrets while sync is paused, while webhook dispatches and new HTTP step approvals
  remain paused until sync resumes.
- **Synced workspaces** seal secrets on `sync-relay` in `sync_relay_workspace_secrets`
  using AES-256-GCM (12-byte random nonce, key derived via HKDF-SHA256 with info
  `dohc-workspace-secret-seal-v1`, recorded `key_id`, and AAD binding workspace, owner,
  secret name, usage, allowed hosts, generation, and key ID). Updating an `http-header`
  secret's `allowedHosts` (`mode: "update-hosts"`) unseals and reseals the existing value
  under the new AAD atomically without requiring the owner to re-enter the key, preserving
  `createdAtMs` and incrementing `generation`. The keyring comes from
  `DOHC_RELAY_SECRET_KEYS` (`id:key,id:key`, each key at least 32 bytes): its first key
  seals, and every listed key opens. `DOHC_RELAY_LINK_KEY` always opens rows sealed under
  `relay-link-v1`, and seals only when `DOHC_RELAY_SECRET_KEYS` is unset. At startup with
  `DOHC_RELAY_SECRET_KEYS` set, the relay reseals every readable row, and every incoming
  webhook signing secret, under the active key with a guarded update and logs how many
  rows it resealed, found current, could not open, or found changed. The relay
  accepts only cookie-less desktop owner Bearer sessions (`resolveAccountSession` with
  `clientKind === "desktop"`), refusing browser sessions (cookie or Bearer), phone
  sessions, personal agents, share links, and non-owners, and rechecks session authority,
  account fencing, and workspace ownership at commit time. Because the server holds the
  sealing key in its environment, the server operator (dohc Drive or a self-hoster) has
  technical capability to unseal stored secrets at runtime. Removing a key from the
  keyring before its rows are resealed leaves those secrets unreadable until re-entered.
  Account deletion purges all workspace secret rows automatically.

An owner's approval of an HTTP step binds the step's destination, method, response-reading
mode (`as !== null`), and secret references. For a step that names secrets, the approval digest
includes each named secret's usage and creation time. Rotating a header secret's value or allowed
websites, or replacing a webhook link in Desktop Settings (which lists every automation using it),
keeps the approval while deleting and recreating a secret holds the step until the owner allows it
again. Execution still checks each secret's usage and allowed hosts right before sending. Each run
reads approvals and secrets together before it sends. Just before sending, the relay rereads every
secret it loaded and refuses the request if one changed, and the desktop executor compares each
secret's generation and allowed hosts with the snapshot the approval saw, checking a webhook link
again after it looks up the link's address.

An HTTP step runs only while nobody but the owner can edit its Collection, its
automations file, or code it runs. Nobody can edit through an unclaimed invite.
Claiming an Edit invite stops the step before its next
send. Someone a canvas share gives a Document Collection at Edit changes its records only, so
they hold the step only when it runs code kept in one of those records. Records they change can
still start the owner's automations, HTTP steps included. See the
[outbound webhook route tests](../../services/sync-relay/src/outboundWebhookRoutes.test.ts).

Shared outbound HTTPS transport (`packages/service-http/src/safeOutboundHttps.ts`)
enforces HTTPS on port 443 only, rejects credentials, fragments (including empty `#`),
raw IPv4/IPv6 literals, trailing dots, single-label hosts, and reserved local suffixes
(`.local`, `.internal`, `.localhost`, `.home.arpa`), resolves cancellable DNS A and AAAA
records via `node:dns/promises` `Resolver` with a 2-second timeout, refuses any answer
containing a private, loopback, link-local, carrier-grade NAT, multicast, mapped,
translated, or non-global IP, brands the resolved destination internally so forged or
mutated destinations are rejected, pins the validated address through `node:https`
connect with TLS certificate verification (`servername` set to the canonical host,
`rejectUnauthorized: true`, `autoSelectFamily: false`, `agent: false`, no proxy env
variables), enforces a finite request timeout (default 10 s, capped at 30 s), disables
response compression (`Accept-Encoding: identity`), refuses redirects by default, bounds
header and response sizes, and scrubs transport errors.
Hosted relays still require host or network egress isolation: IP classification alone
cannot tell whether a public-looking IP routes to an internal network service.
See the [outbound HTTPS tests](../../packages/service-http/src/safeOutboundHttps.test.ts),
[relay secret route tests](../../services/sync-relay/src/workspaceSecretRoutes.test.ts),
and [local secret store tests](../../apps/desktop/src/workspaces/localWorkspaceSecretStore.test.ts).

### Automation `http` steps

An automation's `http` step sends `POST` (the default) or `GET` to a static HTTPS URL or an
`http-url` secret, with optional `http-header` secrets. It runs only while no one else can
edit the Collection, except [people a canvas share gives its records](#document-collections-in-a-canvas-share). The owner must Allow it in Desktop (directly from Notice Center or the
Automations panel). That approval is a digest of the Collection, automation, URL target,
method, response-reading mode (`as !== null`), secret header names/secrets/prefixes, and each
named secret's usage and creation time. Unrelated edits (renaming, step reordering, body/formula
tweaks, or helper script fixes) preserve the approval; changing destination, method,
response-reading mode, or secret bindings requires a new approval. Existing v1/v2 digests remain
accepted on read for upgrade compatibility. A synced workspace sends through the relay. The relay
reads the method and the destination from the committed definition, never from the request, and
checks the committed definition, the approval, and that no one else can edit the Collection again
right before it sends.

Without `as`, the step reads only the status, and the response cap is 64 KiB. With
`as: name`, the step fetches data: it reads up to 192 KiB of uncompressed, strict UTF-8
JSON (`application/json` or `application/*+json`, charset absent or `utf-8`, at most 64
levels deep) from a 2xx response. Later steps read the answer in formulas and code, so it
reaches records only through the normal write path, with its permissions, undo, and write
caps. Before the answer reaches the run, every string in it is scrubbed of the attached
secret header values (also trimmed), a secret URL, and that URL's path parts and query
values of 8 or more characters (also decoded). A number equal to a secret becomes
`[redacted]`. An answer over 192 KiB once scrubbed is refused, and so is one with a secret
in a field name, unless that secret is a plain lowercase word such as a REST path part. The answer lives in the run's private state until
the run is done or replaced. A failed run keeps it, so Try again resumes without fetching
again, until run retention removes the run. If a code file changed since the fetch, the run
continues only once the owner has allowed the step with the current code. Run history, the
CLI, and the renderer see only the target, method, and status.

A `POST` is sent at most once per claim: the relay reserves its delivery id, and a run
that stopped while sending fails instead of sending again. A `GET` skips that reservation,
so a run that stopped mid-request fetches again when it resumes. A `GET` with a body is
refused when the file is read. See the [executor fetch tests](../../packages/automation-executor/src/automationHttpStep.test.ts),
[local executor tests](../../apps/desktop/src/workspaces/localOutboundWebhookExecutor.test.ts),
and [relay route tests](../../services/sync-relay/src/outboundWebhookRoutes.test.ts).

## Apps call outside services only as declared

An app can send a request that carries a workspace secret only as an operation in its
`app.publish.json` `external` map. The owner's approval binds each operation's method
(GET, POST, PUT, PATCH, or DELETE), HTTPS host, path, query, headers, JSON or form body
template, typed inputs, secret name and header, response limit, and access. The app sends
only an operation name and typed inputs. Inputs fill whole path segments, query values,
header values, or body values, never the host, `Authorization`, or `Content-Type`. A path
input can't hold `/`, `.`, or `..`. An input inside a longer text, such as
`checkout-{{order}}`, renders only letters, digits, and `_ . ~ -`, and the parser refuses
it before the `/` that ends any web address host in that text, as written or decoded
once. It also refuses an input right after `%` and a control character in that text. An optional input left out
drops its query value, header, or body field, so it can't fill a path segment, a whole
body, or part of a text. Changing any
declared field changes the candidate digest, so it needs a new approval. Until then, the
app keeps the approved operations.

The host runs the operation. The secret never enters the bundle, the app frame, or the
renderer. The host reads the secret right before it sends, after the address passes the
outbound HTTPS checks above. The secret must be an `http-header` secret whose allowed
hosts include the operation's host. The host refuses an answer that repeats the secret
in raw, JSON-escaped, URL-encoded, or decoded form. It also refuses an answer that is not
uncompressed UTF-8 JSON or is over the operation's limit (at most 192 KiB). Each call has a 10-second
timeout. The app gets `{ status, data }` and can send that data elsewhere. Approval says
so.

Only the owner approves outside calls, and only in the desktop window. The CLI and MCP
doors and Personal apps refuse them, because an agent could otherwise approve an app that
spends a secret; an agent may still stage an `external` app for review in the desktop
window, where only the owner approves it and staged previews run without external network
or workspace secrets. Member apps refuse them too. The desktop runs
approved operations for local-only workspaces, at most 8 at a time per workspace. In a
synced workspace it sends them to the relay, which runs them for the owner alone, as the
app the owner approved on their computer, under the relay's limits. Those approvals don't
record the secret's identity, because only the owner can start them. The relay accepts
such an approval only from the owner's desktop session. The desktop refuses them while
sync is paused.

The relay runs a published app's operations with its own sealed secret vault. Publishing
never copies a local secret to the server. The relay accepts publishing or reactivating such
an app only from the owner's desktop session. When the owner publishes, the relay records each
secret's identity (usage and creation time) with the approval, and refuses
to publish if the secret is missing or doesn't fit. Before each send it checks that the
secret still has that identity and still allows the operation's host, so rotating a value or
widening a secret's allowed hosts keeps working without unsharing and resharing, while a deleted
and recreated secret or narrowed host list stops it. The secret's AAD binds it to the workspace and its
owner. An `owner` operation runs only for the owner. A `viewers` operation runs for any
caller the publication serves, so a share-link visitor spends the owner's secret. The
relay limits that: per workspace 120 calls in a row then 1/s, per link grant 30 then
1 every 2 s, and 8 in flight per workspace with 2 kept for the owner. It runs these calls
outside Collection admission, and rechecks the caller and the authority revision right
before sending. Visitors get a fixed "isn't available" text; only the owner sees setup
detail. A hosted relay sends these requests from its own network, so the outbound HTTPS
checks above are the only egress boundary.

See the [declaration tests](../../packages/security-contract/src/appExternal.test.ts),
[declared HTTPS tests](../../packages/service-http/src/declaredHttps.test.ts),
[desktop executor tests](../../apps/desktop/src/workspaces/localAppExternal.test.ts), and
[relay executor tests](../../services/sync-relay/src/appExternalCalls.test.ts).

## An app sees a daily work summary once the owner approves it

An app whose `app.publish.json` says `"workSummary": true` can ask the desktop how much its
owner worked each day. The answer names only the kind of work (`page` or `app`) and who did
it (`person` or `agent`). It never names a page, an app, or what changed. Adding the key
changes the candidate, so it needs a new approval.

Only the owner approves such an app, and only in the desktop window. Only the window's own
IPC registration marks a request as coming from the window. Every other caller, the CLI and
MCP included, is refused `prepareLocal`, `approve`, `reviewReactivation`, and `approveStaged`
for it, the last before any Collection step runs. Approving the app on Main turns the switch
on automatically, and the owner can turn it off or back on anytime in the desktop window
through its own IPC operation that no CLI or MCP route reaches. Remove approval, a new
approval without the key, or any other change of the app root's active approval ends it. From
then on its waiting arrivals can't be read, and the desktop deletes them the next time it
checks the switch. A new approval of a changed source that keeps the key carries the current
switch state (whether on or explicitly turned off).

The summary stays on the owner's computer. Personal apps, member apps, remote publishing,
and the relay's owner publish and reactivate routes refuse the app. Sending to the phone
sends it without the key, so the phone's copy is approved on the phone as one that can't
read the summary. Only an app open on Main on a canvas can read it. A
version preview, a side panel, the external browser, and share-web answer that it's off.

Work starts counting when the owner approves the app on Main (or turns the switch back on). The first day includes only page
growth and approvals recorded after that time. History records a page edit when the page
saves, usually within two seconds, so an edit still saving at the switch counts with that
save. The desktop counts finished local days when
a window gains focus, a workspace opens, or the computer wakes or unlocks. When an app's
switch is on, its read also counts them, or joins the count already running in its workspace,
so a window left open across midnight still hears of the finished day. A workspace runs one
count at a time, and a read waiting on it counts toward the tab's limit on requests in flight.

A page counts when it is Markdown at the day's end, grew by at least 280 bytes on Main
through moments made on this computer, sits outside Collection folders and the asking app's
own folder, and every counted moment's authors are this person or this person's agent alone.
A page that another device or a collaborator changed through sync during the counted period
doesn't count. The relay's copy of this computer's own save doesn't stop it. This person is the
computer's local person id plus the accounts this person reaches the workspace with. An
unattributed edit counts only outside a share view.
Automation, link, public, and corrupt authors never count. An app counts when the owner
approved another app on Main that day. An app's own approvals don't count toward its summary. A day gives at most two arrivals plus one pair seen for the
first time, and at most three wait. Ids keep rising across revocations.

See the [counting tests](../../apps/desktop/src/workspaces/workSummary.test.ts), the
[day pages engine test](../../crates/dohc-workspace-engine/tests/history_day_pages.rs), and
the [day pages store test](../../crates/dohc-engine-domain/tests/versioning.rs) for renames
and synced work.

## An app messages its owner's agent only on a press

An app whose `app.publish.json` says `"agent": true` can post text it writes into its
owner's private chat with the canvas Room's selected local agent (if open on a canvas with a
private Room agent selected, opening setup if that agent is turned off) or otherwise their
first agent that is on. Approval follows the work summary's rules:
only the window approves it, and Personal apps, member apps, sharing, and the relay's owner
publish and reactivate routes refuse it. Sending to the phone sends it without the key, and
the phone's app web view offers no agent, so the phone's copy can't message one.

Main offers the call only to an app open on Main on a canvas, and admits it only on a
pointer press or an Enter or Space key in the focused app within five seconds. Arrow keys
and other keys don't count. One press allows one call. Each tab or canvas placement sends one message at a time
and one per 10 seconds. The text is at most 2,000 characters with no control characters
other than line breaks.

The message is written as a person's message under the app's name with origin `app`. It
wakes only that agent, in the same local write, whatever names its text holds. An agent that
reads its own requests, such as one connected from a terminal or a forwarded agent thread,
never counts an app's message. The relay's wakes and its personal agent routes refuse any
message with an origin, so an app's message reaches no other agent, on this computer or
another.

`openFile` opens a file inside the app's folder beside the app, after a press in the focused
app as `openCollection` needs: a click or any key but a modifier or Escape.
Main refuses `..`, absolute paths, and any path whose resolved location leaves the folder.

## Incoming webhooks

Incoming webhooks accept unauthenticated HTTPS `POST` deliveries at `/sync/hooks/:token`.
A document webhook turns each delivery into a quarantined Markdown record inside a private
Collection (defaulting to `Incoming`) owned by the workspace owner. A Collection action webhook
runs one action of a Collection the server hosts, with the JSON body as its input.

- **Routing and log redaction.** `/sync/hooks/:token` is matched before `/sync/:workspaceId`
  and `hooks` is a reserved workspace ID. Request logs collapse the route to
  `/sync/hooks/:token` so raw webhook tokens never enter relay logs. Self-hosters enabling
  reverse-proxy access logs must redact `/sync/hooks/*` paths as documented in
  `tools/self-host/Caddyfile`.
- **Owner management authority.** Creating, listing, renaming, pausing, resuming, rotating,
  and deleting incoming webhooks under `/sync/:workspaceId/webhooks*` accept only cookie-less
  desktop owner Bearer sessions (`clientKind === "desktop"`), rechecking session authority,
  account fencing, and workspace ownership before every mutation. Each workspace is capped at
  20 incoming webhooks. Raw tokens are shown once at creation or rotation and stored only as
  keyed `HMAC-SHA256(DOHC_RELAY_LINK_KEY, ...)` digests compared in constant time.
- **Agent setup doors.** You and the agents you run can read the automation host, move it to the
  server, and list, create, rename, pause, resume, rotate, and delete incoming webhooks through the
  CLI and MCP. Creating, renaming, pausing, resuming, rotating, and deleting a webhook are
  owner-only commands, so the socket refuses a Room's agent and an automation in any home. An
  automation's run can't move the host. An agent you run proves who it is with its own secret from
  Settings › Agents, and while a Room run or an automation works on this computer, or your agent
  answers a private question, a caller of an owner-only command must prove it is none of them. The
  MCP tools are owner-level only, and the socket refuses a received share. The desktop handler then
  refuses a shared view and a workspace the caller doesn't own. The relay checks stay the same:
  these doors use the desktop owner session.
  Moving the host checks the generation the agent read and never takes over from a computer
  that hasn't handed over. A created or rotated address enters the agent's transcript, and the
  tool text tells the agent it is a secret. Records a webhook adds are written by whoever posts,
  so the resume, rotate, and delete tool text tells the agent to act only when the person it
  works for asks. That is guidance, not a check. The run refusal reads dohc's own run state, so it
  doesn't stop another process running as the same OS user from calling the CLI (including a runner
  still exiting after its slot clears, a process a run left behind, or a workspace being forgotten).
- **A received copy's account.** A received share's copy records the account that opened it. While a
  different account is signed in, the copy is read-only and its banner says so. The main process
  decides from its own saved sign-in and that record, and asks again when a change commits. The rule
  covers files, live pages, list records and operations, Room posts, widget moves, sent changes,
  offered apps, agents, the CLI and MCP. Unsent changes stay on the computer and go out only as the
  recorded account. Signed out or offline, that person's changes to files stay on the computer until
  they are back. At startup dohc reads the saved sign-in from disk before it takes a file change,
  which needs no network. A copy left from an ended membership only reads, whoever is signed in.
- **Ended copies.** A person, or an agent they run, can move a received copy to the trash or keep its
  files once its share or membership ended. The registry's `ended` flag is not proof. dohc asks the
  server with the account that opened the copy, and only its answer now that the grant was removed
  counts. An end recorded earlier, a server that can't be reached, a signed-out account and any other
  error refuse. Each action needs a token from a preview, works once, and stops if the
  copy holds anything the preview didn't show. dohc moves only the real folder at the listed path
  whose manifest names that copy. It refuses a link, a replaced folder, the home folder, a disk and a
  folder that holds another workspace. Files go to the system trash and are never deleted. Another
  program running as the same user can still swap the folder between the last check and the move.
  Keeping the files moves the copy's `.dohc` to the trash and drops its saved share record, so the
  folder has no identity in the share. Before any file moves, dohc settles that record: saved for the
  trash, dropped for kept files. Then it marks the row, so the share never resumes on it. If dohc stops
  or cleanup fails after that, Remove from list finishes and leaves the record alone. At startup a copy
  marked for the trash but still whole loses its mark. Kept files never do. When the folder of an
  unmarked copy is missing, Remove from list asks the server the same way. The socket refuses Room
  agents and automations, and there is no MCP tool.
- **Update doors.** The owner's local agents (including Room agents and external agents in owned
  workspaces) can check for and download a dohc update through the CLI and MCP, and restart when no
  agent run is active, by the same functions as the title bar's update button. The device owns the
  update, so no workspace opens. The MCP tools are owner-level only. The socket refuses a received
  share's folder, a shared view's folder, and automation-chained agent runs (`depth > 0`) for check
  and download. Restart additionally refuses a request that carries a run secret and any request
  while a dohc agent run holds any workspace's slot so quitting does not terminate an active run
  mid-turn. Restart is refused unless an update is ready, then goes through the same exit round as
  the button: every window answers, and a window with unsaved work asks its person, who can go back.
  Apps and share links have no door to these operations. As for agent setup, the boundary is the OS
  account: the run refusal reads dohc's own run state and doesn't stop another process running as
  the same OS user.
- **Direct message cache left by older versions.** The desktop no longer reads, sends, or shows
  account-scoped Direct messages, and the CLI and MCP have no door to them. Older versions kept a
  plaintext copy in `<userData>/direct-cache/<scope-hash>.json`. Nothing reads it now. It is still
  removed when it was before: sign-out, account deletion, and session invalidation remove every
  file, and an account switch or startup removes every file but the signed-in account's.
  Removal never follows a link: it removes only files with the cache's own names, leaves anything
  else in the folder, and refuses a cache folder that is itself a link.
- **Public ingress defenses.** `POST /sync/hooks/:token` rejects non-`POST` methods with
  `405` and self-loop headers (`X-Dohc-Chain-Depth >= 4`) with `422`. Token lookup runs
  before rate limiting: unknown, malformed, paused, deleted, or fenced endpoints return an
  opaque `404 { ok: false, error: "not found" }`, and unknown-token probing uses a separate
  global probe bucket so scanners cannot starve valid endpoints. Active endpoints enforce a
  per-endpoint token bucket (30 burst, 0.5/s refill), a 500 deliveries/day cap (recording at
  most one daily Notice naming the limit), a 100 pending deliveries / 4 MiB pending bytes
  budget, an allowlist of `Content-Type` (`application/json`, `text/plain`,
  `application/x-www-form-urlencoded`), a streaming 256 KiB body cap with a 10 s read timeout,
  header allowlisting (`Content-Type`, `Idempotency-Key`, `X-Webhook-Delivery`,
  `X-Event-Type`, `X-GitHub-Event`, `User-Agent`), and 7-day idempotency (`202` deduplicated
  on matching SHA-256 body hash, `409` on mismatch). Every answer from the ingress handler
  sends `Access-Control-Allow-Origin: *`, so a form's script on another website can read whether
  its delivery was accepted. A script that knows the address can read what any HTTP client
  already gets: the status, which tells an unknown token from an unavailable automation host or a full queue,
  the error text, and the delivery ID. Ingress reads no cookies or credentials. Answers the relay makes
  outside that handler, such as `503` while relay storage is unavailable, carry no CORS
  header, and the browser reports a network failure. There is no `OPTIONS` handler, so only
  CORS simple requests (a form-encoded or plain-text body without custom headers) work from
  a browser. Owner management routes send no CORS headers.
- **Website form addresses.** A webhook created with `form.fields` is meant to sit in a public
  page. Its ingress keys a token bucket (5 burst, refilled so a sender gets at most 20 in any 24 hours) on the webhook and the sender's
  address, with IPv6 senders grouped by /64, and checks it before the endpoint bucket so a
  refused sender spends none of the endpoint's share. The relay takes the sender from
  `X-Forwarded-For` only on `/sync/hooks/*` and only when the peer is listed in
  `DOHC_RELAY_TRUSTED_PROXIES`. Every other route keeps the peer address, so a forged header
  can't move another limiter's bucket. The bucket lives in memory, so a relay restart or an
  eviction under many new addresses gives a sender a fresh share. The daily cap still holds.
  The address takes only `application/x-www-form-urlencoded` bodies up to 8 KiB. Before hashing
  and queueing, the relay keeps only the listed fields, stores no request headers for the record, and refuses a post with none of them,
  a repeated listed field, a value over 500 characters, or an `email` that is not an email address.
  A form webhook holds at most 20 pending deliveries, checked before the workspace budget.
  Nothing proves a person sent the post: a sender who rotates networks still reaches the
  daily cap with records shaped like the form.
- **Queue-only ingress, server-host requirement, and fenced drain.** Incoming webhooks require
  server-hosted automations and the sync server as the workspace's active automation host;
  creating or resuming a webhook on a computer-hosted workspace fails with `409`, and servers
  without server-hosted automations refuse management/delivery with `503` instead of accepting
  undrained `202` deliveries. Ingress only enqueues deliveries (`202 Accepted`), re-verifying the
  keyed token digest and active server host inside the SQLite enqueue transaction after streaming
  the body so a token rotated mid-upload cannot enqueue; it never opens `ServerCopy` or runs user
  code. The fenced automation host drains pending deliveries under its host generation and per-open
  lease fences (recovering `accepted` rows across same-generation restarts), preserves the validated
  `X-Dohc-Chain-Depth` (`0..3`) on the record's author
  `{ kind: "automation", automationId: "webhook:" + webhookId, onBehalfOf: owner, depth }`,
  writes each record deterministically (`derivedRecordId("webhook:" + deliveryId)`), quarantines
  the full accepted payload inside an escaped fenced code block without truncating payload bytes,
  applies exponential retry backoff with a 5-attempt cap settling persistently failing deliveries
  as `failed`, and immediately nulls `payload_blob` and zeroes `storage_bytes` upon settlement or
  terminal failure (updating `sync_relay_workspace_usage` via SQLite triggers). If the target
  Collection is gone, is no longer the one the webhook was bound to, or is a folder named
  `Incoming` that isn't a Collection, the drain pauses the webhook, frees every waiting body, and
  posts one owner Notice after the pause commits. Hourly relay
  maintenance prunes expired settled/failed/paused delivery metadata after the 7-day idempotency
  window.
- **Collection action webhooks.** A webhook created with `action` targets the Collection whose
  `<folder>/dataset.json` names it, and only an action whose `access` is `webhook`. Such an action
  is never part of an app binding, a grant, a folder default, a shared automation, or a link,
  member, or named caller's operations. The webhook stores the action's operation ID and the
  Collection rules it was created under. Ingress takes only `application/json` up to 64 KiB, and
  its `413` names the limit and the bytes sent. The drain runs the action as a sealed caller: an
  object frozen and held in a `WeakMap` for that one delivery, so a copy of its fields is an
  ordinary named caller with no grant, which the relay refuses. Its authority is
  `{ kind: "webhook", webhookId }` with an operation ceiling of that one operation ID, and it
  reaches only its own workspace, Collection, and data access. History names the webhook.
  Authority is checked when the call is admitted and again inside the commit, so a pause, delete,
  account fence, host change, or lost lease that lands mid-run rolls the change back. The same
  commit settles the delivery and frees its body before it counts the change's bytes, so storage
  never counts both, and a restart after the commit finds the delivery settled. The idempotency
  key `whd:` plus the delivery ID makes a replayed run return the first result and settles the
  delivery. A pause or fence that lands while the action runs keeps its own reason, and the drain
  posts a Notice only when it settles the delivery itself. An action that refuses the body, or a
  body that isn't JSON or breaks a limit, fails at once; those failures share at most one owner
  Notice per webhook per UTC day, since anyone with the address can send them. Other errors take
  the 5-attempt retry. The webhook pauses with one owner Notice and frees every waiting body if
  its Collection is archived, deleted, or missing its `dataset.json`, if the action is gone or no
  longer `webhook`, or if the rules changed so the stored operation no longer fits. Ingress checks
  this after the per-webhook rate limit and before it takes an event, and answers `404`, so the
  sender keeps retrying; the drain checks again before and after each run. Resuming answers `409`
  with the reason until the target is fixed. A rules change that keeps the action compatible keeps
  the webhook running. Like a document webhook, it needs the server to host the workspace's
  automations. The action sees the sender's `X-Dohc-Chain-Depth` as its chain depth; a signature
  doesn't cover that header, so it stops loops, not senders. Anyone with the address runs the
  action; the CLI and MCP text says so.
- **Private-Collection boundary.** Document webhooks deliver only to private solo Collections
  in v1. A Collection action webhook doesn't pause when its Collection is shared, since the
  Collection's rules, not its sharing, decide what the action may do. Creating, retuning, claiming,
  or undoing the removal of any active share grant (View, Comment, or Edit, including whole-version
  `paths: []` shares) — or a verified-email change — that exposes a document webhook's Collection
  or an ancestor folder to a non-owner atomically pauses the webhook and clears queued payload
  bytes; resuming is refused with `409` while that reach remains active. An unclaimed email invite
  does not pause it until an active non-owner gains reach. Both the drain and `appendLogBatchInTransaction` (under SQLite
  `BEGIN IMMEDIATE`) enforce Collection privacy: any in-flight replica write from a webhook whose
  Collection was shared before replication commits is atomically marked
  `relay_admission = 'departed'` so zero rows enter `sync_relay_current_files` or
  `sync_relay_object_moments` and zero log ops or blob bytes ever reach a share recipient, while
  keeping the coordinate's `op_kind` intact so the pushing replica's pull advances without
  `OriginDiverged` and the drain confirms publication before settling. Account deletion
  purges all webhook definitions and deliveries via `ON DELETE CASCADE`.
  See the [incoming webhook route and drain tests](../../services/sync-relay/src/incomingWebhookRoutes.test.ts)
  and the [Collection action webhook tests](../../services/sync-relay/src/datasetWebhooks.test.ts).

## Direct messages were removed

Account Direct messages, the one-to-one conversations between two accounts on one server, were
removed. Chats with people inside a workspace are unaffected. Every old `/sync/direct/*` path, for
every method, answers `404 not_found` like an unknown route, signed in or not. `direct` stays a
reserved workspace id, so no workspace can take those paths. No relay code reads or writes the old
tables, and no Direct message alert is sent, including ones queued before the upgrade.

The first time the upgraded relay opens the database for writing, it permanently
deletes stored Direct messages and attachments. Releases from before the removal
refuse to start with the upgraded database.
[Self-hosting](../how-to/self-host.md#stored-direct-messages-are-deleted-on-upgrade) tells
operators what the upgrade deletes. See the
[stored data tests](../../services/sync-relay/src/directMessageRemoval.test.ts) and the
[removed route tests](../../services/sync-relay/src/phoneSessions.test.ts).

## Local form links stay bounded across updates and sync

A local workspace can publish a generated single-list form without syncing the home. The relay
allocates an isolated intake workspace (`sync_relay_intake_scopes`) whose `workspace_id` and
`dataset_id` stay immutable for life. An intake scope permits only a generated single-table
Collection with scalar and choice fields (`text`, `number`, `checkbox`, `date`, `url`, `select`,
`multi-select`, with optional defaults; never `attachment`, `relation`, `vector`, or custom rules),
one `link`-accessible `create` operation without row rules, and owner-only `read`/`delete`
operations.

- **In-place updates on the same URL.** The owner can update a live form's frontend or collected
  fields in place while keeping the original `?app=<linkPublicationId>` URL (the relay forwards
  earlier publication IDs via `successor_publication_id` and allows owner `reactivate` only when
  the candidate matches the current intake pin). When collected fields change, the owner drains
  pending rows, clears stale uncommitted visitor attempts, and runs an owner-only dataset migration
  guarded by an atomic `count(*) = 0` check before recreating the table; `sync_relay_intake_scopes.revision_sha256`
  advances atomically inside the migration commit transaction. Every other workspace, sync, member,
  and dataset route continues answering `404`.
- **Non-breaking local edits and enabling sync.** Local list migrations that preserve delivery for
  already-accepted submissions (adding optional or defaulted fields, renaming fields or tables,
  adding choice options, or relaxing required fields) atomically advance the saved intake binding
  inside the local migration transaction; breaking edits (deleting a collected field, removing an
  accepted option, changing a collected field's type, requiring a field without a default, or
  permanent deletion) remain refused until the link ends and drains. Enabling sync on a local home
  drains pending same-account form submissions locally before Collections move to the server, then
  continues delivering and ending pre-sync form links through the synced server without blocking
  sync setup. See the [intake scope tests](../../services/sync-relay/src/intakeScope.test.ts) and
  [local intake tests](../../apps/desktop/src/workspaces/localIntakes.test.ts).

## Decision numbers in existing code

Existing comments cite the former ADR numbers. Their current boundaries are here:

| Former decisions | Current reference |
| --- | --- |
| ADR 0005 | [Grant authority](#grants-authorize-each-action) and [grant transitions](share-grants.md) |
| ADR 0011 | [Dataset and document authority](#dataset-hosts-commit-authority) |
| ADR 0008, ADR 0012 | [Automation access](#automation-edits-do-not-widen-access) |
| ADR 0013 | [Direct Collection writes](#direct-collection-writes-stay-narrow) |
