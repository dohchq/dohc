---
status: superseded by 0023-share-is-the-only-access-model.md
supersedes:
  - 0018-member-apps-cap-every-viewer-to-both-reaches.md (viewer consent requirement only)
---

# Member apps open without per-viewer consent and exclude other people's row-filtered records

> Note: Superseded by [ADR 0023](0023-share-is-the-only-access-model.md). Workspace membership is retired, and Share is the only way to give access.

A Member or Admin can share a Member app inside a workspace and teammates can open it immediately without a per-viewer consent screen, a browser-only approval detour, or re-approvals after source edits.

## Runtime boundaries that replace per-viewer consent

1. **Author ∩ viewer operation cap (retained from ADR 0018).** Every Collection call runs under the intersection of the operations the app declares, the author's current Collection grants, and the viewer's current Collection grants. When the lower of the author's and viewer's folder levels on that Collection is below Edit, only read-only operations run. Even the Owner never runs a Member app with `owner` authority, and Admins never receive automatic read-all.
2. **Record-level private-row isolation.** Whenever the viewer is not the app's author, any operation with a `rowFilter` is excluded from the Member app's effective scope. Without a consent prompt, a teammate's app cannot read or exfiltrate another viewer's private per-person rows (or unfiltered owner rows) even though app sandboxes allow external HTTPS requests. The author opening their own app still reaches their own row-filtered records.
3. **No credentialed or local-host capabilities.** Member apps continue to refuse `external` outside calls, `workSummary`, `agent`, `linkReads`, and `owner`-only operations.
4. **Non-destructive sharing switch.** `"Members can share apps"` defaults to ON for a clean start. Turning it OFF blocks new shares from Members (Admins can still share), while existing Member apps remain active until explicitly withdrawn by the Owner, an Admin, or their author.

## Considered options

- **Keep browser/phone-only first-open consent and wipe consent on every edit (ADR 0018 original).** Rejected. Forces desktop users out to a browser to sign in again, wipes every viewer's consent on 1-line UI tweaks, and adds heavy review ceremony inside an already-trusted workspace.
- **Allow desktop Bearer consent and carry consent across same-scope edits.** Rejected. Still leaves a consent state machine, does not isolate local agents sharing the desktop Bearer token, and still requires per-viewer consent tracking on every new app.

## Consequences

- Opening a Member app in the browser or through workspace apps works immediately with no review gate or consent re-prompt after updates.
- Member apps that rely solely on `rowFilter` operations are usable by their author and unreachable to other members until promoted to an official Workspace Publication.
- The `sync_relay_app_viewer_consents` SQLite table is no longer written or checked. It was dropped later with the membership tables ([ADR 0023](0023-share-is-the-only-access-model.md)).
- Phone app launches retain their device-level `sync_relay_phone_app_approvals` record (matching official Workspace Publications) without separate cross-device Member consent.
