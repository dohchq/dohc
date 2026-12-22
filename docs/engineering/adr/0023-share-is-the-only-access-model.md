---
status: accepted
supersedes:
  - 0017-folder-access-rules-live-on-the-server.md
  - 0018-member-apps-cap-every-viewer-to-both-reaches.md
  - 0020-collection-workspace-defaults-live-on-the-server.md
  - 0021-admin-collection-approvals-and-demotion-policy.md
  - 0022-member-apps-open-without-viewer-consent.md
---

# Share is the only access model, and the canvas is the unit of sharing

This records a decision the owner made on 2026-12-18. Most of it is not built yet. Built today: a share of a path by email or link at View, Comment or Edit, Collection operation grants keyed to a named person's path share, chat and Group grants, and the shared view for received shares.

dohc had two ways to give access. Share grants a file or folder to a named person or a link. Workspace membership let a person join a whole home, with roles, one member level, folder and Group access rules, an invite link, and member apps. Membership lost its desktop screens with the workbench and works against the direction of one private home with many canvases. We keep Share and retire membership: the whole-home join, roles, member level, folder and Group access rules, invite links and member apps. A team space, a home made for a team where everyone sees everything, may come back later as its own design.

People work together on a canvas, so the canvas is the unit of sharing. An owner shares a canvas with a named person by email at View, Comment or Edit. The person opens it in the isolated shared view and gets the canvas's own files, the lists the owner includes, and the canvas's Room. A canvas shared by link gets its files only, because data grants go only to named people and chat grants have no links.

## The grant

One share per recipient holds three parts:

- A path grant on the canvas folder only, at the canvas's level.
- A linked `kind: "chat"` grant on the Room's channel. View maps to read-only. Comment and Edit map to read-write.
- One Collection operation grant for each included Data Collection, keyed to the canvas grant. A named path grant already reaches a Collection without its folder in the grant's paths. The operations granted decide what the person can do.

A canvas share can also include Document Collections, whose records are Markdown files. The relay stores each one beside the share, pinned to the list's own `collection.yaml`, and adds nothing to the canvas grant's paths. See [Document Collections](#document-collections).

Sharing, ending and changing the level move all three parts together, in one relay operation that the UI, CLI and MCP call. Adding or removing a list later changes only its operation grant. The canvas grant's paths never change, so nothing is rebuilt and the recipient's copy keeps the same selector.

Placing a widget grants nothing, and sharing a canvas alone never widens access to its sources. The Share sheet lists each list on the canvas that the owner owns. The owner includes a list by choosing its operations, and that choice is what grants. A list the owner doesn't own, such as another owner's connected list, can't be included.

Data Collections come through operations, not their files. An Edit recipient can't change a list's automations, so including a list never stops the owner's automations. A list whose folder sits inside the canvas folder, as in some older canvases, works the same way: dohc leaves every list folder inside the canvas folder out of the canvas grant, whether or not the owner includes the list, without moving it or asking the owner to. The owner includes it by choosing operations, like any other list.

A list's automation can notify the person only when the operations on their canvas share read every record and field the notice could carry. An operation that only adds or changes records doesn't count. The server checks this when it writes the notice and again as it sends it. When it can't confirm it, the step waits for the owner. Someone who opened the canvas from a share link gets no such notice.

The person invited sees the Room's whole history, including messages that quote lists or files the owner didn't include. The Share sheet says so in one line. It is not a confirm step.

The owner chose on 2026-12-22 to keep saved searches, filters and web widgets out of recipient copies, including earlier layouts that Edit can read. This applies to new deliveries on existing shares too. Recipients can filter for themselves. Two views of the same list can start with the same rows. A saved filter never restricts the records a person may read. The owner keeps the original layout and its history. Older servers and copies already delivered can still show those details.

The person invited can't rearrange the canvas in the first version, even at Edit: the relay refuses a recipient's change to the layout file, because a raw layout edit can cut the owner's canvas off from its Room. Edit recipients still edit pages on the canvas and rows in included lists.

A recipient can build a personal app on an included list. The app runs only the operations the owner granted. Building your own app on someone else's list moves from membership onto Share. At Edit, they can offer that app to the canvas's owner as a change proposal of its source. The offer runs nothing and grants nothing. The owner sees which lists it asks for, accepts or declines, and reviews the app before it opens.

An app's live reload stops only for shares that reach it: an editing grant, a former editor, an ended grant, an ended link or an ended list whose paths cover the app's folder or a file its build reads. Sharing one canvas never stops live reload for the rest of the home. A synced edit anywhere in the home still sends running live reloads to review until the engine counts changes per path ([#5719](https://github.com/dohchq/dohc/issues/5719)).

## Document Collections

A Document Collection's records are the `.md` files directly in its folder. The owner includes the list by its folder when they share the canvas. The relay decides what that reaches:

| In the list's folder | View | Comment | Edit |
| --- | --- | --- | --- |
| Records | Read, with their comments | Read and comment | Read, comment, change, add, delete, and earlier versions |
| `collection.yaml` | Read | Read | Read |
| Automations, images, other files and subfolders | Nothing | Nothing | Nothing |

- Including the list includes records added later. A record that is deleted, or moves out of the folder or into a subfolder, is out of reach at once: its content, earlier versions, comments and live edits. The recipient's copy learns only that the name it had is gone.
- The list stays shared only while the `collection.yaml` the owner included stays where it was. If it is moved, renamed or deleted, the list is no longer shared, and putting it back or making another list there doesn't share it again. The owner's Sharing page says so. To share it again, end the canvas share and make a new one.
- The Share sheet names the records that go along, says that later ones do too, and says what stays private, before anything is sent.
- Only the owner changes the list's fields, views and automations. A recipient at Edit can't reach `automations.yaml`, so its automations keep running, including when that person changes a record. If an automation runs code kept in one of the list's records, that person can change the code, so dohc stops the steps they couldn't take themselves, and the sheet says so first. An incoming webhook that writes to the list pauses, as for any shared list, and the sheet says so first.
- Lists are chosen when the canvas is shared, at most 64 of both kinds. Changing them later means ending the share and making a new one.
- Someone who opened a share link never reaches a list, even after they sign in. To give them the list, share the canvas with them by name.
- A copy opened by a dohc that doesn't know these lists shows the canvas without them. After updating, remove that copy and open the share again.

## Limits

- A list on a canvas shared below Edit is read-only. Below Edit the relay runs only a list's read operations, and the share operation refuses write operations when the canvas is shared at View or Comment. Lowering the level keeps the write operations the owner chose but leaves them unused, and raising it back to Edit brings them back.
- A path grant can't leave out a subfolder today. Keeping list folders inside a canvas out of its grant needs a selector that leaves out paths, honored by the share filter, the recipient's copy and live reload. A list created in or moved into a shared canvas changes that list of left-out paths.
- The owner can include a reviewed app build for an existing named canvas recipient in Manage apps. The recipient opens it from its widget in the shared view. Each level change reissues the same approved build for the grant's new generation. A recipient needs a fresh launch and can use only the list operations that both the app and the current grant allow. See [the canvas app boundary](../security-boundaries.md#a-named-canvas-recipient-runs-an-approved-build).
- Rows a list stamps with a grant's id belong to that grant. Ending a share and sharing again mints a new grant, and operations that filter rows by the caller's grant no longer reach rows stamped with the old one.
- The share operation grants only the canvas's own Room: a channel, not a direct message, whose folder is the canvas folder and which the owner's log names. On its own, the chat lane accepts direct messages and channels the relay hasn't seen yet.
- In a canvas shared by name, the recipient's agent reads the canvas's pages and files, uses the list operations the owner granted and, at Edit, changes existing pages and saves existing text files, through the same operations as the shared view. It can't create, move or delete files, or post in the Room.

## Considered options

- **Keep membership beside Share.** Rejected. Two permission models mean two sets of rules to explain, enforce and test, and membership no longer has a desktop screen.
- **Turn each membership into a share of the whole home.** Rejected. Folder and Group rules have no equivalent in a path share, and it keeps the whole-home model alive under another name. Memberships end instead.
- **Share the Room as a `kind: "group"` grant.** Rejected. A Group grant also grants its folder, at Edit when the chat is read-write, and a Room's folder is the canvas folder. A canvas shared at View with a Room the person can post in would then give Edit on the canvas files.
- **Put each included list's folder in the canvas grant's paths.** Rejected. Adding a list would change the grant's paths and force a rebuild, and an Edit recipient could rewrite the list's automations. This holds for Document Collections too: a path would also reach the folder's other files, and would follow whatever later sat at that path.
- **Share a list automatically when its widget is on the canvas.** Rejected. Placing a widget grants no access, and an owner arranging a canvas would widen access without choosing to.

## Consequences

- Existing memberships end. Each copy opens read-only and says the membership ended. dohc keeps what it needs to open those copies until a person can remove them.
- New invites, joins, level and role changes, and member app shares are refused. Publications for members are withdrawn.
- [ADR 0017](0017-folder-access-rules-live-on-the-server.md), [ADR 0018](0018-member-apps-cap-every-viewer-to-both-reaches.md), [ADR 0020](0020-collection-workspace-defaults-live-on-the-server.md), [ADR 0021](0021-admin-collection-approvals-and-demotion-policy.md) and [ADR 0022](0022-member-apps-open-without-viewer-consent.md) are superseded. Existing `.dohc-access` markers stay in owners' folders as inert files. Approver records and the owner's confirm step for Collection rules stay.
- [ADR 0019](0019-member-app-source-stays-off-the-synced-tree.md) still holds for personal apps on a shared list.
- These wait for the first version and are accepted for now. [#5688](https://github.com/dohchq/dohc/issues/5688) tracks them.
  - Opening a received share on the phone, which today reads received work only through membership.
  - Lists on a canvas shared by link.
  - Images in an included Document Collection's records, and changing which lists a share includes.
  - The recipient's agent reaching shared work beyond file, page and Collection commands, including the Room.
  - Rearranging a shared canvas as a recipient, through a narrow arrange operation rather than raw layout edits.
  - Sharing an app back to the owner. The nearest path today is a Change proposal of the app's folder.
  - A way to remove or detach a copy whose share or membership ended.
