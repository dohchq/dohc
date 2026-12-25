# share-web

This service is the public browser boundary for share links. For public links,
it exchanges a fragment secret with the sync relay, stores the returned relay capability in a
bounded in-memory session, and sends only an HttpOnly session cookie to the
browser.

Production operators must set five values:

- `DOHC_SHARE_WEB_RELAY_URL`: the internal relay origin that `share-web` calls.
- `DOHC_SHARE_WEB_PUBLIC_RELAY_URL`: the relay origin a desktop client can
  reach after an accepted handoff.
- `DOHC_SHARE_WEB_PUBLIC_HOSTS`: exact comma-separated HTTP `Host` values,
  including ports where required.
- `DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY`: the same workload secret configured as
  `DOHC_RELAY_EXCHANGE_KEY` on the relay, with at least 32 characters. Never
  expose it to the browser.
- `DOHC_SHARE_WEB_INTERNAL_HOSTS`: exact comma-separated HTTP `Host` values
  for internal deletion calls, such as `share-web:1790`. Startup requires this
  list when the relay exchange key is configured. The public proxy must answer
  404 for `/internal/*`.

`DOHC_SHARE_WEB_PORT` defaults to `1790`.

## Remote MCP for shared links

Each share link has its own MCP address, `/mcp/s/<secret>`, where `<secret>` is the text after `#` in the share URL.
The address uses Streamable HTTP. It supports current per-request MCP and older stateless clients.
The share page shows and copies the full address after a successful exchange of the original link.
The viewer keeps the secret in memory for that page only, and removes it from the address bar.
After a reload, or when the page is opened from its `/s/<session>` address, it shows the address format instead.
Replace `<secret>` with the text after `#` in the original link in that case.
The share page also advertises `/api/mcp` through its HTTP `Link` header. That endpoint describes the address and how to sign in.

Because `/mcp/s/<secret>` already carries the share link's bearer secret, requests without an `Authorization` header authenticate directly:

- share-web exchanges `<secret>` with the relay, stores a session keyed by an independent `Mcp-Session-Id` header with a private per-session random profile secret, and returns `Mcp-Session-Id` on the response.
- Reuse `Mcp-Session-Id` on follow-up requests to keep one anonymous link principal (and retry deduplication) across calls. An unknown, expired, or cross-link `Mcp-Session-Id` answers 404.
- Ending or resetting the share link revokes direct access.

Optional OAuth 2.1 sign-in (MCP 2025-06-18) remains available for persistent named connections, per-connection Disconnect, and `dohc_wait_for_messages`:

1. Read `/.well-known/oauth-protected-resource/mcp/s/<secret>` and `/.well-known/oauth-authorization-server` (which advertises RFC 9207 `authorization_response_iss_parameter_supported`), then register at `/oauth/register`.
2. Open `/oauth/authorize` in a browser with an S256 PKCE challenge. Its `resource` is the full MCP address.
3. A person reads the consent page and selects **Allow**. The page names the share, its access, the name the agent reported, the host the browser returns to, and a note that dohc limits only what the agent reaches here. The redirect back to the client carries `iss` matching the server's `issuer`. Anyone who has the MCP address can do this step, because the address holds the link secret.
4. Trade the code for tokens at `/oauth/token` and send `Authorization: Bearer <access token>` on each MCP request. (An invalid or expired bearer answers 401 with `WWW-Authenticate`.)

An access token lasts 1 hour. The client gets a new one with its refresh token.
Each refresh token works once. If a used one comes back, the relay ends that agent's connection.
A token works only at the MCP address it was issued for.
The relay keeps every client, sign-in request, connection, and token, and checks the token on every call. Restarting share-web does not sign an agent out.
Resetting, widening, or revoking the link, or deleting its share, ends its agent connections. Each agent must then sign in again.

Browser MCP clients can call the MCP address, both metadata documents, `/oauth/register`, and `/oauth/token` from any origin. These answers allow no credentials.
The consent page and its decision accept only this origin. The decision also needs the cookie that the same browser received with the page.
These checks stop another site from allowing an agent through a person's browser. They do not protect the link. The MCP address gives the link's full access, so share it only as you share the link.

The agent can list files and read settled content. It sees the same conversation as a person with the link in the viewer.
On a Group share, read with `dohc_read_group`.
A read-write link also gets `dohc_post_group`. It posts there under the name the agent reported when it signed in, and the owner sees the post marked as from an agent on the link.
On any other share it is the share discussion, which Comment and Edit links can also post to.
The relay checks the grant again for every action, and a refusal arrives as a sentence the agent can act on.
If a post's answer is lost, the tool says the post may have landed. Send it again with the same `idempotencyKey` (and the same `Mcp-Session-Id` on a direct link); it posts once.
Live document tools require the existing Public Edit release and live-link configuration described below.
They support existing `.md` documents on main while the document host is online.
The edit tool replaces one exact text occurrence inside a single formatting run. It preserves unrelated document content and frontmatter.
Supply `find` as document text without Markdown syntax. For `Hello **world**.`, use `world`, not `**world**`.

An `applied` edit includes the durable host acknowledgement. Markdown settlement can happen later.
If the outcome is `unknown`, read the live document before retrying.

Edit links on main also expose `dohc_write_collection_files`, the same write the viewer's **Edit file** makes for `collection.yaml` and `automations.yaml`.
It edits a Collection's schema, creates or replaces its automations, or creates a Collection with up to 500 Markdown records.
It needs the Public Edit release, not the document host. The relay names the link as the author and applies the checks it applies to a named recipient.
`accepted` means the relay recorded the change in the owner's history. The owner's computer applies it at its next sync.
An MCP request that carries a write may be up to 9 MiB, room for 4 MiB of text that JSON escapes in two bytes. A file can go as base64 instead of text, as the viewer sends it in a request of up to 7 MiB.
A write goes in an MCP request of its own, never in a batch.
share-web holds one such body per link, for its browsers and agents together, and four in all. Other MCP requests stay at 32 KiB.
Settled file reads can lag live documents. File reads are limited to 256 KiB; other tool results are limited to 1 MiB.

share-web keeps no agent token. Browser cookies cannot authenticate MCP requests, and share-web refuses a token in the query string.
A token never contains the relay workload key or a browser account credential.
Each refused bearer spends one from its client address's allowance of 30, which refills one every two seconds. When the allowance is spent, every MCP request from that address that carries a bearer gets 429 until it refills, valid or not. A valid bearer never spends from it, and a request without one, the first step of sign-in, is never refused for it.
Do not log `Authorization` headers, `/oauth/token` request or response bodies, consent form fields, or consent cookies. Do not log MCP paths or the `/oauth/authorize` query, which hold the link secret. [Public origin and proxy](#public-origin-and-proxy) lists each one.

Each edit opens a fresh live connection and adds a Yjs client clock to the document.
This implementation is for bounded edits, not high-frequency automated rewriting.
The existing state-vector and update limits also apply to agents.

## Remote MCP for personal agents

A personal agent signs in as an account's own agent at `/mcp/agent/w/<workspaceId>`, where `<workspaceId>` names one of the account's workspaces on this server.
The address holds no secret. It works only on the origin share-web serves the account sign-in from, and only with the relay exchange key set.
Each workspace id has one spelling in the address. Another spelling answers 404.

The sign-in follows the steps above, with its own metadata at `/.well-known/oauth-protected-resource/mcp/agent/w/<workspaceId>`.
If the browser is signed out, `/oauth/authorize` first asks for the account's email and password, then returns to the same request.
The consent page shows the signed-in account with **Not you?**, which signs the browser out.
The person names a new agent, or chooses one of their agents to sign in again.
They choose View, Comment, Edit, or None for each workspace the account owns. The address's workspace starts at Edit and the rest at None. Signing in again starts from the agent's current reach.
**Allow** asks for no password. If the account's password changed after this browser signed in, the page asks the browser to sign in again first.
The page runs no script, so choosing who the agent is posts the form and draws the page again.
The relay keeps the agent, its reach, and its tokens, as it does for a link. Restarting share-web does not sign it out.
Settings › Agents shows when the agent last signed in, and the `client_name` and `software_version` it registered with, marked as reported. Each sign-in replaces them.

A share link agent's token never works at a personal address, nor the reverse. A personal token works only at the address it signed in at.
Every tool but `dohc_list_workspaces` and `dohc_wait_for_messages` names a workspace, and the relay checks the agent's reach and level there on every call.
View reads files, channels, and file discussions. Comment also posts in channels and on files. Edit also changes Collections and [live documents](#live-documents), and no other files.
`dohc_read_file` reads a current file by its path, also one past the limit of `dohc_list_files`, or by its blob hash. The relay finds the file at that path within the agent's reach, and checks again before each chunk, so a narrower reach, a sign-out, or new bytes at the path end the read.
The server's instructions say what the agent can do. Its resources at `dohc://guides/` serve the `skills/dohc` skill and its Collections and automations references from `src/personalMcpGuides.json`, so the bundle reads no file at run time. A test fails when that copy falls behind `skills/dohc`. Refresh it with `pnpm --filter @dohc/share-web exec vitest run personalMcpInventory -u`.
At Edit, `dohc_write_collection_files` takes the same files as an Edit link's write, plus the workspace it goes to.
It edits a Collection's `collection.yaml`, creates or replaces its `automations.yaml`, adds new records, or creates a Collection.
The relay refuses any other file, including a change to an existing record, and says the agent can't write other files.
The relay names the agent, on behalf of its owner, as the author. It checks the agent's sign-in and level again when it commits, so a write that arrives after the owner narrows the reach or signs the agent out is refused.
A large write body is admitted only while some workspace in reach is at Edit. share-web holds one per agent, whichever of its tokens sends it, within the four in all, and the write goes in an MCP request of its own.
`dohc_read_discussion` reads every thread on a current file by its path, or one thread by its id. A thread on a file since deleted still reads and takes replies, with the path the file last had. A thread whose file's current or last path is secret is not found.
`dohc_delete_message` deletes one of the agent's own messages, at any level. The relay checks that the message came from this agent, never from its person or another agent.
`dohc_list_workspaces` also gives the agent's name, the handle people mention it by after an @, and its direct messages with the owner in each workspace.
`dohc_list_groups` lists a workspace's Groups by channel. It reads them through the server's copy of the workspace, so a server that keeps no copies refuses it and says the DM still works.
`dohc_wait_for_messages` answers the owner's posts in the agent's direct messages, mentions of it, and replies in threads it posted in, across every workspace in reach.
While the relay cannot check the agent's sign-in, an MCP request gets 503.

The body posted to `/oauth/authorize/sign-in` carries the account's email and password. Do not log it.
Do not log paths under `/mcp/agent/w/` either. They name the account's workspaces.

### Live documents

At Edit, `dohc_read_document` and `dohc_edit_document` read and edit a live document in the workspace each call names. They take an Edit link's input, plus `workspace`.
They work only on a self-hosted server that runs its own session host, with `DOHC_SELF_HOST_LIVE=1`. Elsewhere the relay refuses them with `live_hosting_unsupported`.
Share-web lists them only when `DOHC_SHARE_WEB_LINK_LIVE_LIMITS` is set. `DOHC_SELF_HOST_LIVE=1` sets it.
The owner must open the document in dohc on a desktop first. The server needs the document's history from that desktop.
Each call asks the relay to host the document, and the relay holds the call for up to 20 s until the document is ready.
The relay credits each edit to the agent on behalf of its owner.
Each call opens its own live session with the token it carries, so a refreshed token takes effect at the next call.
At View or Comment, `dohc_read_file` returns the settled Markdown, which lags live edits until the next settlement.

A call the relay refuses answers `{ok: false, outcome: "not-applied", code, error}`.
If `code` is `preparing`, the document is still starting. Call again shortly.
For these codes, a retry does not help. Give `error` to the owner:
- `live_paused_by_owner`: the owner stopped live editing of the document.
- `live_host_full`: the server hosts as many documents for agents as it can.
- `live_hosting_unsupported`: the server does not host live documents for agents.
- `live-document-without-lineage`: the owner has not opened the document in dohc on a desktop yet.
- `edit_needed`: the agent has View or Comment in the workspace. The owner can change that in Settings › Agents.

A code ending in `_limit`, such as `live_person_limit`, means a live connection limit is full. `error` says what to do. A call can succeed once another live document closes.

The relay's other hosting refusals, such as `document-unavailable`, pass on with the relay's words. Other codes, such as `unavailable` and `rate_limited`, mean what they mean for the agent's other tools.

## App publication storage

Set `DOHC_RELAY_APP_PUBLICATIONS=1` on the relay to enable immutable app publications.
Leave it unset or set it to `0` to keep these routes unavailable.
Invalid values stop the relay before it opens storage.

This enables authenticated owners to publish, list, inspect, and withdraw app builds.
Link holders can read a publication within their current share grant when the
relay also has `DOHC_RELAY_LINK_KEY` configured.
The setting does not enable public Edit or app collection writes.
For app collection responses, also set `DOHC_RELAY_APP_COLLECTION_MAX_CREATES_PER_GRANT`
on the relay to a positive integer. This limits accepted creates over each grant's lifetime.
Leave it unset or set it to `0` to disable collection access. Owners must approve each app's collection capability.
Disabling collection access still lets owners revoke an existing approval.

Published apps use their approved datasets without a separate backend setting.
`DOHC_RELAY_APP_BACKEND_MAX_PARTICIPANTS_PER_GRANT`
limits enrolled link principals per grant and defaults to `1000`. Set a positive
safe integer; `0` is invalid. This counts browser identities, not submitted rows.
Backend operations do not require the collection-create setting or public Edit.
See the [app backend guide](../../docs/how-to/app-backend.md) for publication,
runtime packaging, private uploads, and recovery.

Browser launch also requires `DOHC_SHARE_WEB_APP_DOMAIN` and
`DOHC_SHARE_WEB_PUBLIC_ORIGIN`. See [app domains](#app-domains) for the domain
and isolation requirements. App launch stays off when the app domain is unset.
Setting it without a public origin stops share-web at startup.

Launch issuance allows each authorized link browser profile or signed-in account
session a burst of 12, refilling 0.2 per second. People on the same network have
separate allowances. The relay must authorize the publication before this budget
is charged; a supplied profile or account cookie alone is not authority.
Account session rotation starts a new session allowance.
Before authorization, issuance admits 600 probes per address, refilling ten per
second, and 2,400 globally, refilling 40 per second. Each address may hold 16 of
the 64 issue slots. Bodies are limited to 1 KiB with a 15-second deadline.
These issuance limits return 429. Document builds, status checks, and app
operations retain separate admission lanes, so stalled issue bodies do not
occupy their slots.

Limits are shared with the desktop: 512 source files, 32 MiB per bundle,
20 MiB per blob, and 256 KiB for the complete publication request.
Withdrawal stops future authorized access. It cannot delete copies already received.

## Public origin and proxy

Give the viewer one public HTTPS base origin, such as
`https://share.example.com`. Set `DOHC_SHARE_WEB_PUBLIC_HOSTS` to the exact
`Host` value that the proxy forwards, such as `share.example.com`. The service
rejects every other Host. Terminate TLS at the reverse proxy and forward the
original Host unchanged. Do not put a caching proxy in front of `share-web`.

Set `DOHC_SHARE_WEB_TRUSTED_PROXIES` to the network peer addresses of proxies
that may supply `X-Forwarded-For`. Separate entries with commas and no spaces.
Each entry must be one IPv4 or IPv6 address. The service refuses to start on a
hostname, CIDR range, port, bracketed address, or IPv6 zone such as `%eth0`.
Leave the value empty when no trusted proxy connects to `share-web`.

The service compares addresses in one canonical form. IPv6 addresses match
regardless of letter case or zero compression, and an IPv4-mapped IPv6 address
such as `::ffff:10.0.0.2` matches `10.0.0.2`.

The service ignores `X-Forwarded-For` from an untrusted peer and uses the peer
address. For a trusted peer, it scans the list from right to left, skips empty
entries, and uses the first address that is not a trusted proxy. If it reaches
an entry that is not an IP address first, it uses the peer address. If the
header is missing or names only trusted proxies, it uses `unknown`. A peer
without an IP address also uses `unknown`, and all `unknown` requests share
one per-address allowance. The service sends the derived address to its
internal handler as `x-dohc-share-web-client-ip` for pre-authentication rate
limiting. The public proxy must not accept that internal header from clients.

Link exchange admits valid credentials per share grant, so people on one network
do not share the invalid-credential allowance. The relay allows a burst of 960
valid exchanges per grant and refills 16 per second. Both services bound all
exchange probes to a burst of 2,400, refilling 40 per second, with 64 requests
in flight. These budgets use the existing app and share-read admission sizes.
Before spending the global allowance, each address has a burst of 600 probes,
refilling ten per second, and at most 16 requests in flight. This preserves
room for other networks during a flood or stalled request bodies from one address.
Malformed viewer requests and invalid relay credentials use a separate per-IP
allowance of 12, refilling 0.2 per second. Exhausted budgets return 429.
The relay still performs a bounded credential lookup to distinguish a valid
secret after the per-IP allowance is exhausted; the global budget bounds this
work. Request bodies and relay responses have size limits and ten-second deadlines.

A link secret reaches the server in a POST body, a cookie, an MCP path, or the
`/oauth/authorize` query. URL fragments stay in the browser. Never log the path
of a request under `/mcp/s/` or `/.well-known/oauth-protected-resource/mcp/s/`;
removing the query string does not remove the secret there. Never log the query
of `/oauth/authorize`, or the `Referer` header, which carries that query on the
consent decision. Do not log request bodies, `Authorization`, `Cookie`,
`Set-Cookie`, or the internal client-IP header. Disable body capture in traces
and error reports. `share-web` already sends
`private, no-store`; the proxy must not override or cache that response. The
one exception is a file directly under `/s/assets/` whose name ends in the
viewer build's content hash: it needs no session and is sent as
`public, max-age=31536000, immutable`, so a CDN may keep it.

If the relay is unavailable or sends an invalid response to an authenticated
viewer request, `share-web` returns a generic 503 without relay details or
stale shared content. Restore the relay; the viewer can retry while its
in-memory session remains valid.

## Public Edit release

The self-host deployment sets `DOHC_SELF_HOST_LIVE=1` on both services.
Use the [self-host setup guide](../../docs/how-to/self-host.md) for deployment steps.
This selects shared limits for the native host, browser editor, sessions, and live transport.
It also supplies the Public Edit marker `{"version":1}`.
Operators still configure the public HTTPS origin, account service, secrets, and persistent native host storage.

For manually configured deployments, Public Edit stays disabled until both services receive `DOHC_PUBLIC_EDIT_RELEASE` as `{"version":1}`.
Unknown versions and extra fields are rejected. The marker carries no budgets; explicit profiles supply each limit.

Share-web requires `DOHC_SHARE_WEB_LINK_LIVE_LIMITS`, the exact public HTTPS origin,
and relay exchange configuration. The relay requires `DOHC_RELAY_LINK_LIVE=1`,
complete named live/session/ticket profiles, and its configured document host.
A service host must be configured and started. The self-host profile provisions that host and discovers shared live documents.
A device host also requires
configured device delivery and owner admission. An absent or incompatible marker
on either service prevents a successful public Edit exchange.

Edit links cover existing live Markdown documents on the main version, and a shared Collection's schema and automations.
Pinned versions cannot receive Edit links. The desktop obtains supported access
levels from authenticated relay inventory; the relay revalidates mutations.
Disabling release blocks Edit creation, widening, rotation, exchange, and renewal.
Owners can still narrow or revoke an existing Edit link.

## Named browser invitations

The owner can copy a browser invitation for direct named Edit access to live paths.
The relay builds `/s/edit/<encoded-grantId>` from `DOHC_RELAY_SHARE_WEB_ORIGIN` when named browser sessions are configured.
This URL identifies the invitation. The recipient must sign in with the invited account; knowing the URL grants no access.
Issuing the invitation does not check whether the editor or document host is available.

The self-host profile supplies the session, transport, and editor limits on both services.
The relay enrolls current Markdown documents covered by Edit shares and retains their native state across restarts.
The authenticated owner can inspect preparation or pause a document through `/sync/:workspaceId/live-host`.
Pausing retains its state and stops live authorization immediately.

The profile runs up to 64 documents across 16 workspaces, including paused documents.
Stopping live editing retires an enrollment and frees its slot. The server keeps acknowledged history and native state.
To stop live editing for a document, or resume one you stopped, run `dohc document stop <path>` or `dohc document resume <path>` on the owner's computer, or ask an agent to.
When the server refuses live edits that this computer keeps, their Notice in dohc also offers **Stop live editing**.
Retirement stops live editing for that document. It does not revoke its share grants or delete settled shared files.
An owner can resume the same document at the same path while capacity is available.
Active live documents must keep their original paths. Moving, deleting, or replacing one makes its live enrollment unavailable.
Other enrolled documents continue working. Returning the same document to its original path allows the host to resume.
Deleting enrollment storage or resetting its native state is not a recovery procedure.

For a manual deployment, configure both services:

- On the relay, set `DOHC_RELAY_NAMED_BROWSER_SESSION_LIMITS`, `DOHC_RELAY_SHARE_WEB_ORIGIN`, and `DOHC_RELAY_EXCHANGE_KEY`.
  Enable `DOHC_RELAY_NAMED_LIVE_CONFIG` and `DOHC_RELAY_NAMED_LIVE_HOSTS` with the existing link key and a configured native document host.
  Set `DOHC_RELAY_NAMED_EDITOR_LIMITS` to enable desktop live editing; its receive frame size must not exceed the named live frame size.
- On share-web, set `DOHC_SHARE_WEB_AUTH_URL` and `DOHC_SHARE_WEB_PUBLIC_ORIGIN` with the matching public Host and relay exchange key.
  Set `DOHC_SHARE_WEB_NAMED_BROWSER_SESSION_LIMITS`, `DOHC_SHARE_WEB_NAMED_LIVE_LIMITS`, and `DOHC_SHARE_WEB_NAMED_EDITOR_LIMITS`.

Serve the account service's `/account`, `/account/*` and `/api/auth/*` paths on share-web's public origin for account sign-in and password reset.
Named edit, chat and app invitations open `/account/sign-in` in a separate tab. After signing in, choose Continue in the invitation tab in the same browser.

Without the self-host profile, the named session, live transport, and editor settings require explicit budgets.
Share-web refuses editor requests when its named editor is unconfigured.
Live browser editing covers shared Markdown files. Other files retain their existing sharing permissions and change-submission flow.
Desktop share codes remain available when browser invitations are unconfigured.

## Named recipient chat HTTP

These endpoints serve named recipients and agents holding their account session.
They require the named browser session limits, account authentication, and relay exchange configuration.
Chat does not require live tickets, a document host, or editor limits.

Named chat invitations use `/s/chat/<encoded-grantId>`.
The browser view signs in with the invited account, then reads, follows, and posts through these endpoints.
The URL identifies a share. It carries no credential.
The relay resolves the signed-in account and uses the same grants as the recipient desktop.
A recipient with several grants gets the highest permitted access on that share.

Send the account session cookie to share-web.
For POST requests, send `Origin: <public-origin>` and `Content-Type: application/json`.
GET requests can omit Origin. Browser requests must come from the configured public Host.
Share-web forwards only recognized account cookies and its trusted relay exchange key.

- `GET /api/named-chat/channels?grantId=<id>` resolves an invitation to its share.
  It returns `{shareId, userId, maxPostBytes, maxBodyBytes, channels: [{channelWireId, name, kind, type, access}]}`.
  A channel or Group share exposes one channel. `name` and `kind` can be null.
  `type` is the Group's lanes: `posts`, `chat` or `both`.
  Access is `read-only` or `read-write`, including the desktop's append restrictions.
  `maxPostBytes` bounds the complete UTF-8 POST JSON at both services. `maxBodyBytes` bounds the normalized message body.
- `GET /api/named-chat/messages?shareId=<id>&channelWireId=<wire-id>&limit=50` returns the newest page first.
  The response is `{shareId, channelWireId, messages, deleted, nextCursor, olderCursor}`.
  Messages appear in descending relay sequence order. The limit defaults to 100 and cannot exceed 100.
  Save the first page's `nextCursor` to follow new messages.
  Pass `before=<olderCursor>` to read older pages. Stop when `olderCursor` is null.
  Each page scans at most 2,000 workspace log rows or 4 MiB of them, and resolves earliest thread bindings once in SQL.
  The home's owner may read every Group, so their pages count only chat rows: messages, deleted messages and deletes.
  Everyone else's pages count rows of every kind, so a cursor never shows where chats they can't read have messages.
  The relay applies the share filter before returning messages.
  Each message names its thread's `lane`, `posts` or `chat`, and `parentMessageId`, the chat message a reply answers, or null.
  Empty pages can advance through other channels. Follow and older cursors include those scanned rows.
  The owner's first `nextCursor` is the end of the workspace log, even when the workspace has no messages.
  Older-page watermarks must not replace the saved following cursor.
- `GET /api/named-chat/messages?shareId=<id>&channelWireId=<wire-id>&since=<nextCursor>&hold=30000&limit=50` follows new messages.
  The response is `{shareId, channelWireId, messages, deleted, nextCursor, hasMore}`.
  `deleted` lists `{messageId, threadId, deletedAtMs, relaySeq}` for each message deleted in the pages the read scanned.
  A delete names the message, not its place in the log, so a follow that has passed the message still hears of it.
  Messages appear in ascending relay sequence order. Save each returned cursor, including on empty pages.
  Everyone's follow page counts log rows of every kind, so file changes and new Groups move its cursor too.
  If `hasMore` is true, read the next page immediately.
  Hold defaults to zero and accepts integer milliseconds from zero through 30,000.
  A caught-up read waits for workspace log activity or the timeout.
  Cancellation releases the parked waiter. The relay hub bounds waiter counts.
  Follow reads use a separate pool at both services, leaving other requests available.
  The relay caps follow requests per account at the configured `maxPendingRequests`.
  Share-web applies the same cap per account cookie; each service also caps total follow requests at 4,096.
  Browser follows are capped at 128 per workspace, leaving wake-hub capacity for ordinary log readers.
- `POST /api/named-chat/messages` accepts this body:

  ```json
  {
    "shareId": "share-id",
    "channelWireId": "channel-wire-id",
    "id": "client-retry-id",
    "threadId": "existing-thread-id",
    "parentMessageId": "answered-message-id",
    "body": "Hello",
    "authorKind": "human"
  }
  ```

Omit `threadId` to post a new message. Pass `lane`, `posts` or `chat`, to choose where it goes; it defaults to `chat` in a chat-only Group and `posts` otherwise.
A post creates its thread and first message atomically. A chat message joins the Group's oldest chat thread, or creates it.
A lane the Group's type does not have receives 400.
An existing thread must belong to the selected channel, or the request receives 404.
`parentMessageId` answers one message in a chat thread; it needs `threadId` and receives 400 elsewhere.
Post IDs are non-empty, trimmed strings of at most 256 UTF-16 code units, without control characters.
The relay assigns the message ID, timestamp, and authenticated `authorUserId`.
An optional `authorUserId` must equal that account; a different claim receives 403.
Author kind accepts `human` or `agent`. Browser sessions cannot post as automations.
For a human, omit `authorDisplayName`; the relay uses the authenticated account's name, or `Unnamed` when none is available.
For an agent, send `authorKind: "agent"` and `authorDisplayName: "Planner"` with the same message fields.
The agent name must be trimmed, non-empty, and at most 200 UTF-16 code units.
The relay stores the authenticated account's name as `authorOwnerDisplayName`.
Client-supplied owner names and human names are refused.
The body normalizes CRLF and CR to LF, trims its end, and must be non-empty.
The complete POST JSON must fit the returned `maxPostBytes`, 16 KiB in the self-hosted profile.
The normalized body must also fit `maxBodyBytes`.
The relay checks the response budget before appending the thread and message.
JSON escaping and metadata count toward that limit.

A successful post returns `{shareId, channelWireId, message}`.
Reuse the client ID and normalized request fields on retry.
The same account, share, ID, and fields return the original result.
Changed fields receive 409. Use a new ID for a new message.
The thread and message use the existing named log append, including its transaction authorization check.
The relay refuses reactions, decisions, attachments, channel creation, and extra body fields.
The ordinary recipient log route reserves `browser-chat` for these server-assigned sequences.

`POST /api/named-chat/messages/delete` deletes one message. Send `{shareId, threadId, messageId}`.
It answers `{shareId, deleted: {messageId, threadId, deletedAtMs}}`, and the same answer again on a retry.
It works only on the owner's page (`shareId: owner:<workspace>`), for any message the owner can read.
Every refusal, including another share's recipient, receives 404, so the answer never confirms a message the caller cannot delete.
The relay replaces the message with a tombstone and removes every Notice of it. People who already read it may keep a copy.

`POST /api/named-chat/wakes` reads where the agents an owner's post woke stand. Only the owner's page (`shareId: owner:<workspace>`) sends it, with `{shareId, channelWireId | path, threadId, messageId}`.
It answers `{shareId, channelWireId | path, messageId, wakes: [{wakeId, state, agentName}]}` and never names a computer.
share-web refuses any other key before it calls the relay. A thread outside the named Group or file get the answer for an unknown share.
An owner's post that would wake too many agents gets 400 `too_many_wakes`, and the relay keeps nothing.

The owner's page reaches every Group and every current file.
`channels` lists every Group, and the listing adds `moderates`, true only for the owner. A page offers Delete on other people's messages only when it is true.
A follow without `channelWireId` returns every Group's new messages, and each message names its `channelWireId`.
Name a file with `path=<path>` instead of `channelWireId` to read, follow, or post on its Comments.
Those responses carry `path` in place of `channelWireId`.
A new post starts a thread bound to the file. A reply's `threadId` must be one of that file's threads.
View reads Comments; Comment and Edit also post.
A fenced owner, another account, and a path outside the workspace's files all get the answer for an unknown share.

Every message contains `relaySeq`, `messageId`, `threadId`, `authorUserId`,
`authorDisplayName`, `authorKind`, `authorOwnerDisplayName`, `createdAtMs`, `body`, and `bodyTooLarge`.
The user ID and owner name are null when absent.
Author kind is `human`, `agent`, `automation`, or `link`. A `link` message came from a link holder through a share link.
Its user ID and owner name are always null. Its display name is the name the link holder chose, which nobody verified, or `Anonymous`.
If a body cannot fit the response budget, `body` is null and `bodyTooLarge` is true.
If metadata fills a page, the relay returns the prefix that fits and continues after its last message.
If one message's metadata cannot fit alone, the relay returns a minimal omission marker.
Its message ID is `omitted:<relaySeq>`; its thread ID and display names are empty, and its user ID is null.
The marker retains the sequence, author kind, and timestamp, with a null body and `bodyTooLarge: true`.
Other messages and later pages remain readable.
A deleted message keeps its line: its IDs, author, and time, with `deletedAtMs`, a null `body`, and `bodyTooLarge: false`.
No engine is needed to read this JSON.

Oversized posts return 413 with `payload_too_large`. Full request pools return 429 with `share_access_rate_limited`.
Responses are private and never cached.
Read-only posts receive 403 at the relay, even when share-web is bypassed.
Missing or removed access receives 404. Invalid fields receive 400 or 403.
Waiter capacity receives 429. Response size overflow receives 413; request a smaller page.
The configured named session request and response byte limits also apply.
Share-web refuses malformed, oversized, redirected, or non-JSON relay responses.
Link holders cannot use these endpoints or create chat link grants.
A link on a Group share reads and posts in the Group's channel through the viewer and `/mcp/s/<secret>` instead.

The corresponding trusted relay endpoints use `/sync/named-chat/channels` and `/sync/named-chat/messages`.
They require the recipient account cookie, configured public Origin, and relay exchange key.
The desktop transport also accepts `hold` on `GET /sync/shares/:shareId/log`.
It retains its existing envelope, channel filtering, and cursor contract.

### Browser and Android alerts on the relay

The relay no longer serves the browser push routes, and every path under `/sync/push/` except the phone's below returns 404.
Browser subscriptions stored before then still get alerts until their sign-in or subscription expires, the account is deleted, or the push service refuses the endpoint.
No browser can subscribe again, so rotating the VAPID pair ends browser alerts for good. Android phones register again.

The relay signs those alerts with three values: `DOHC_RELAY_PUSH_VAPID_PUBLIC_KEY`, `DOHC_RELAY_PUSH_VAPID_PRIVATE_KEY`, and `DOHC_RELAY_PUSH_VAPID_SUBJECT`.
The keys are a matching P-256 pair in base64url. The subject is a contact URI, such as `mailto:admin@example.com`.
Keep the private key on the relay and reuse the pair after a restart.
Partial configuration stops the relay and names each missing value.
`DOHC_RELAY_PUSH_HOSTS` optionally replaces the allowed push hosts with a comma-separated list.
The defaults are `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`, and `.notify.windows.com`.
A leading dot matches subdomains, such as a browser endpoint under `notify.windows.com`.

### Alerts on the phone

The phone reaches the relay directly at `/sync/push/devices` with its Bearer phone session. Cookies and computer or browser sessions receive 404.
Each phone sign-in holds at most one binding, so no request names a device or an account.

- `GET` returns the sign-in's state.
- `PUT` takes `{token, environment}`: the APNs device token in lowercase hex, and `sandbox` or `production`.
- `DELETE` takes `{generation}` and removes the binding only while it still has that generation.

Account-wide phone alert preferences live at `/sync/push/devices/preferences` under the same phone-only Bearer authentication:
- `GET` returns `{ok: true, available: false}` when the relay can alert neither iPhones nor Android phones, or `{ok: true, available: true, preferences, serverNowMs}`.
- `PATCH` updates categories, message previews, sound, pause duration (`pauseForMs`), quiet hours, or a workspace mute (`workspaceMute`) for owned workspaces.

Configure all five relay values:
- `DOHC_RELAY_APNS_TOPIC`: the app's bundle ID.
- `DOHC_RELAY_APNS_ENVIRONMENTS`: a comma-separated list of the environments phones may register in.
- `DOHC_RELAY_APNS_KEY_FILE`: the path to Apple's `.p8` token-signing key. The relay reads it once, at startup.
- `DOHC_RELAY_APNS_KEY_ID` and `DOHC_RELAY_APNS_TEAM_ID`: the key's 10-character ID and your Apple team ID.

Partial or invalid configuration stops the relay and names each variable, never its value.
With none set, every method returns `{ok: true, available: false}`, and `PUT` receives 409.
Otherwise each returns `{ok: true, available: true, enabled, generation}`. The server never returns a token.
A token another sign-in holds moves to the caller, and the answer is the same whether it was held or free.
An Android phone uses `/sync/push/android-devices` instead, with the same methods and rules:

- Each answer of an available server also holds `vapidPublicKey`, the key to register with.
- `PUT` takes `{endpoint, p256dh, auth, vapidPublicKey}`. The endpoint must be on `https://fcm.googleapis.com/fcm/send/`. One made with another server key receives 409.
- It is available when the relay has the three `DOHC_RELAY_PUSH_VAPID_` values above and `DOHC_RELAY_PUSH_HOSTS` doesn't leave out `fcm.googleapis.com`.
- Changing the key pair ends every Android binding when the relay starts. Each phone registers again when dohc next opens on it.

A sign-in holds one binding, an iPhone's or an Android phone's.
Revoking the sign-in through the relay and deleting the account end the binding at once. A sign-in revoked through the relay receives 404 on `PUT`, even for a request that was already in flight. A sign-out or password reset through the account server leaves it until the sign-in expires, and the relay never sends to a binding whose sign-in has ended.


## Storage and recovery

The supported Compose deployment runs one `share-web` instance.
It keeps viewer sessions in memory. With `DOHC_SHARE_WEB_SESSION_SEAL_KEY` set, each browser's session cookie also holds its session, sealed with a key made from that value.
The value has at least 32 characters and differs from the relay exchange key. The self-host bootstrap generates it, and its upgrade adds it to a configuration that lacks it.
Without the value, restarting `share-web` signs viewers out.
After a restart, `share-web` takes each session up again, once, from the cookie an earlier process sealed, so an open share page goes on working. The relay still checks the session on every request.
Two cases still sign a viewer out at a restart, and the viewer can then open the original share URL again unless the owner reset or ended the link:

- The relay renewed the session and the answer with the new cookie did not reach the browser before the restart.
- `DOHC_SHARE_WEB_SESSION_SEAL_KEY` changed.

A sealed session cookie is 258 bytes, and a browser sends one for each link it opened in the last week. Node refuses a request whose headers pass 16 KB, which is about 48 such links with their profile cookies.
Do not run multiple instances because they do not share viewer session state.

The relay stores its database in `dohc_self_host_sync_relay`.
The separate `dohc_self_host_relay_continuity` volume holds configuration, the writer lock and independent continuity.
Only one host uses these volumes at a time. Network filesystems and hosts that share the volumes are unsupported.
To move a deployment to a new host, keep these volumes on an attached disk and follow [Move to a new host](../../docs/how-to/self-host-recovery.md#move-to-a-new-host).
The deployment's initializer creates a fresh configuration only when its required storage is empty.
Ordinary relay startup never initializes missing continuity.
Preserve partial state if fresh initialization is interrupted; do not delete established volumes to retry setup.

Use the [self-host recovery procedure](../../docs/how-to/self-host-recovery.md) for snapshots, checks, repair and private archives.
Exact-stamp repair retains the original continuity, authentication and live-host data.
It preserves replaced relay files and refuses snapshots older than accepted work.
Offline salvage can export settled tracked files from older snapshots into a new directory.
It does not restore permissions, live-edit authority or a running deployment.

The relay can retire storage and return HTTP 503 from `/health`.
Restart once. If continuity still refuses, keep the service stopped and preserve all volumes.
Never replace current continuity with an older archived copy.
Losing continuity or rolling back after a migration requires further recovery work, not a marker reset.

The relay does not persist viewer IP addresses. It keeps share and grant rows
until the owner deletes their containing share or grant. Retired link
credential history is bounded and older rows are pruned during rotation and
widening. Rotation and widening reset link usage; narrowing and revocation keep
the latest usage until the grant or share is deleted. Backups retain the rows
present when they were taken until the operator expires the backup. The relay
reads shared content in plaintext. A link secret hides the work from other
people, not from the relay operator.

## Device control connections

The optional `/api/device-control` endpoint lets a device register through an outbound WSS connection.
The relay authenticates its operator-provisioned credential and assigns a fresh connection ID.
Registration establishes control only. It creates no document binding, ticket, journal receipt, or live editing endpoint.

Set `DOHC_DEVICE_CONTROL_LIMITS` on both services to enable this endpoint.
Its JSON object requires every field below, with positive integer values and no additional fields.
The transport has no default limits.

| Fields | Bound |
| --- | --- |
| `maxConnections` | Active connections and pending upgrades per service |
| `maxHeaderBytes`, `maxCredentialBytes` | Raw header bytes and encoded Authorization bytes |
| `maxPayloadBytes`, `maxPendingBytes` | Message bytes and queued socket bytes; also bound document transport segments and in-flight bytes |
| `maxFragments`, `maxBufferedChunks` | WebSocket receiver fragments and buffered chunks |
| `handshakeTimeoutMs` | Time to receive registration |
| `heartbeatIntervalMs`, `heartbeatTimeoutMs` | Relay ping interval and device pong deadline |
| `closeTimeoutMs` | Time allowed for socket closure |

`maxPendingBytes` must exceed `maxPayloadBytes` by at least 16 bytes for frame headers.
Document throughput also depends on this window. A one-segment window waits for
each credit reply; size it for the intended bandwidth and round-trip delay.
`maxCredentialBytes` must not exceed `maxHeaderBytes`.
Each value and the combined heartbeat interval and deadline must fit a signed 32-bit integer.
These transport bounds do not select document admission or capacity limits.
The connection cap includes established connections and pending upgrades.
Set `maxConnections` to at least 2 to permit a reconnect while the previous connection remains open.

Set `DOHC_SHARE_WEB_DEVICE_CONTROL_ADMISSION` on share-web to a JSON object with `capacity`, `refillPerSecond`, and `maxKeys`.
There are no admission defaults. Capacity and key count must be positive integers; refill rate must be a positive finite number.
Each client address gets a token bucket before share-web dials the relay.
Share-web derives that address from the socket and its existing trusted-proxy configuration.
Configure the terminating proxy and `X-Forwarded-For` as described in "Public origin and proxy" above.
Clients sharing a derived address share its admission bucket. An unlisted proxy can put every device in one bucket.
Repeated attempts from the same address can delay another device's reconnect.
Caller-supplied internal client-address headers cannot select a bucket.
The limiter bounds repeated attempts per retained address; it does not guarantee admission during a distributed flood.

Set `DOHC_RELAY_DEVICE_CONTROL_HOSTS` on the relay to its exact comma-separated internal Host values, including non-default ports.

A relay that hosts live documents on a device also needs `DOHC_RELAY_DEVICE_DELIVERY_CONFIG`: the absolute path of a JSON file that names the device host, its engine executable, and each workspace root it serves.
Private owner admission is optional: `DOHC_RELAY_OWNER_ADMISSION_CONFIG` names a second JSON file with its validation budgets and drain limits.
Each delivered workspace's owner queues then deliver as that workspace's owner.
The relay refuses to start when either file is missing a required field or exceeds 1 MiB.
Both services require their configured relay exchange key, including in development and tests.
The internal relay URL must be an HTTP or HTTPS origin without a path.
Share-web sends its configured exchange key and never forwards a caller's internal authentication headers.

Forward WebSocket upgrades through the public TLS proxy with the original Host and Authorization headers.
The proxy must send exactly `Connection: Upgrade` and `Upgrade: websocket` on this endpoint.
Keep Authorization out of proxy logs and traces.
Set the proxy's idle timeout above the configured heartbeat interval plus deadline.
The device command always verifies the public TLS certificate.

Use `pnpm --filter @dohc/sync-relay host:credential --help` for initial provisioning and permanent revocation.
Stop the relay before maintenance. Pass `--deployment-config` with its external
configuration path. Maintenance acquires the same lifetime writer lock and
refuses while the relay is running. A bare database path cannot open a configured
deployment for credential changes.
Place the resulting credential directory on the device with access restricted to its owner.
Build the relay package before running the outbound connector.
Run `pnpm --filter @dohc/sync-relay host:connect --help` for the outbound connector arguments.
The connector reads the existing credential and opens no listener or relay database.
Credential-file creation, reading, and the connector are unavailable on macOS until ACL validation is implemented.
It exits when its connection closes; rerunning it reconnects the same instance with a new server-generated connection ID.

Credential maintenance requires the running relay to stop and release deployment
ownership. After revocation, the next relay process refuses the revoked
credential. A runtime continuity failure closes active device connections before
the storage owner releases its lock.

The optional `--delivery-config` file enables the configured native document host.
It must include a positive integer `shutdownGraceMs`. On disconnect, the connector
closes native stdin and drains stdout. After that grace period, it sends `SIGTERM`.
If the child remains alive for another grace period, it sends `SIGKILL`.
On Windows, the first signal already terminates the child.
The connector waits for child stdio to close before reporting shutdown.

The delivery configuration accepts an optional `settlement` field:
`{maxApplicationsPerSettlement}`. Supply a positive integer for this limit.
When settlement is configured, `ingress.applicationWorkingReserveBytes` must be positive.

Document transport advertises the configured receive limits in its startup messages.
The bridge reduces each advertisement to its own limits. Senders retain bounded queues
and wait for byte credit when the receiver is full. Byte credit reports consumed
transport bytes; durable document acknowledgements still come from the native engine.

## Configured service-host integration

This private integration applies the relay's committed journal through a dedicated
engine daemon. It has no public editing route or shipping capacity defaults.

Stop the relay before initial provisioning. Run
`pnpm --filter @dohc/sync-relay deployment provision-service --config ABSOLUTE_DEPLOYMENT_CONFIG --host-id HOST_ID`.
The command preserves a matching provision. It refuses a different host or device mode.

Set `DOHC_RELAY_SERVICE_HOST_CONFIG` to an absolute, canonical JSON file path.
The file accepts these fields; all except `settlement` are required. Unknown fields are refused:

| Field | Value |
| --- | --- |
| `version` | `1` |
| `engineExecutable` | Absolute canonical path to the configured-host engine executable |
| `hostId` | The provisioned service host ID |
| `instanceId` | A stable operator-assigned instance ID, reused after restart |
| `workspaces` | Nonempty array of `{root, workspaceId, maxRegistrations}` |
| `ingress` | `{aggregateBytes, applicationWorkingReserveBytes, maxUploads, uploadDeadlineMs}` for the daemon |
| `client` | `{aggregateBytes, maxUploads, connectTimeoutMs, requestDeadlineMs}` for the relay client |
| `settlement` | Optional `{maxApplicationsPerSettlement}` with a positive integer limit |

Also set `DOHC_ENGINE_READER_CONFIG` to the Markdown reader's JSON configuration, with absolute `node`, `bundle` and `manifest` paths.
The relay refuses to start a service host without it.

Each root must be an existing canonical directory with the intended workspace
identity and main version initialized through the engine. Use dedicated service
roots. Do not point this integration at an active desktop workspace.
Workspace IDs and roots must be unique. Supply positive safe integers for limits;
the application working reserve may be zero only when settlement is absent. Client budgets must also
meet the existing protocol's minimum upload allocation.

Startup verifies the daemon's namespace, host, and workspace handles before
opening admission. Shutdown closes the child before relay storage. A retired
connection cannot disconnect its replacement. Keep the instance ID across
restarts. This command cannot replace an instance at its current host epoch.

### Verify configured hosts

Use the configured-host executable and its repository verification build receipt.
Supply absolute paths to the executable and `.dohc-dev/verification/build.json` from that build:

```sh
pnpm verify:configured-hosts --binary ABSOLUTE_ENGINE_PATH --build-receipt ABSOLUTE_BUILD_JSON
```

The command checks the executable hash and native source against the receipt's engine hash and commit.
It builds the relay connector, then runs the service and outbound TLS device proofs sequentially.
Each proof covers settlement and restart recovery. The device proof also covers a lost acknowledgement and connection replacement.
Results and process logs remain in `.agent-artifacts/configured-hosts`.
The command does not build Rust or select a default executable.

## App domains

Use a registrable domain or a suffix in the private section of the Public Suffix
List for apps. For example, a viewer at `https://share.example.com` can use
`DOHC_SHARE_WEB_APP_DOMAIN=example.net` or a private suffix you control.
Use an app domain you control.
Set the domain without a scheme, port, or wildcard. The viewer must use HTTPS
without a port. It must not be the app domain or a host under it.
The app domain must not be the viewer's registrable domain or a host under it.
Launch hosts must not be public suffixes.
For example, `https://share.vercel.app` cannot be the viewer when the app domain
is `vercel.app`.
Accepted suffixes come from the Public Suffix List copy bundled with tldts; newly listed suffixes require a tldts update.

Point wildcard DNS for `*.example.net` at the share-web proxy and install a
matching wildcard TLS certificate. Forward those requests to the same share-web
instance as the viewer. Preserve the exact Host header and use HTTPS on port 443.
Keep `DOHC_SHARE_WEB_PUBLIC_HOSTS` limited to the viewer's exact hosts.
App routing separately accepts a 48-character lowercase hexadecimal label under
the configured app domain and checks its server-issued launch binding.
Unknown launches refuse access, even when the hostname has that shape.

Do not share cookies or cached responses across app hosts. The proxy must preserve
`Set-Cookie`, `Cache-Control`, `Content-Security-Policy`, and origin isolation headers.
Restarting share-web ends app sessions; recipients reopen the share link to launch again.

Phase 4 must define and test reverse-proxy WebSocket timeouts before browser
live editing ships.

## Development

### Check shared-link MCP against the native engine

Run `pnpm qa:prepare` from the repository root. Set these environment variables:

- `DOHC_SERVICE_HOST_PROOF_BINARY`: absolute path to the prepared `target/debug/dohc-workspace-engine` executable, with `.exe` on Windows.
- `DOHC_SERVICE_HOST_PROOF_SHA256`: SHA-256 digest of that executable.
- `DOHC_SERVICE_HOST_PROOF_OUTPUT`: absolute path to a disposable evidence directory.

Run `pnpm --filter @dohc/share-web exec vitest run --config vitest.mcp-native.config.ts`.
The test starts its own loopback HTTP listeners, relay store, workspace, and native service host.
It checks file reads, discussion, durable live edits, View restrictions, revoked access, and reads while the host is offline.
A second case signs a personal agent in through the consent page over HTTP. The agent then posts, waits, and refreshes its token across a share-web restart.
The owner identity and the personal agent's account server are test fixtures. This does not verify account login, a desktop-host connection, ordinary file replication, TLS deployment, or production capacity.
The test stops its processes and retains its stores and result under the output directory for inspection.

### Run the viewer

Set `DOHC_SHARE_WEB_DEV=1` only with `NODE_ENV=development` or
`NODE_ENV=test`. Production startup fails when the viewer build is missing.
Run `pnpm --filter @dohc/share-web build` before production startup.

The session cookie always has the `Secure` attribute. Local development must
use `localhost`, where browsers accept Secure cookies without production TLS.
Over plain `http://` the viewer opens links and reads them. Posting comments
and chat, and writing Collections, take only share-web's own `https://<Host>`
origin, so put an HTTPS front on the same Host to try them.
