---
status: accepted
---

# Personal app source stays off the synced tree

> Note: Reworded for [ADR 0023](0023-share-is-the-only-access-model.md). Member apps are retired, and this now covers personal apps on a shared list.

A person who receives a shared canvas can build a personal app on a list the owner included ([ADR 0023](0023-share-is-the-only-access-model.md)). The shared files belong to the owner. At the same time, [AGENTS.md](../../../AGENTS.md) commits dohc to real, inspectable web apps whose source people and agents can read and continue.

A personal app lives on disk in a local folder of its own, outside the received share's files, with Open folder, Copy path, CLI verbs, and generated Collection types written into that folder. Because the folder sits outside the shared files, an unfinished app never reaches the owner, never clashes with the owner's files, and needs no special sync-engine ignore rules. Any local coding agent can edit it as ordinary files. The app runs only the operations the owner granted for the share.

## Considered options

- **Write the app into the shared canvas folder.** Rejected. It would need Edit on the canvas, would send every unfinished change to the owner and other recipients, and would end with the share.
- **Store personal apps in a dot-folder or reserved subfolder inside the received copy.** Rejected. Dot-folders are classified as ignored by the engine path floor and refused by app publication validation, and a reserved subfolder name could collide with real folders in the owner's files.

## Consequences

- Personal apps iterate locally with no relay storage or quota use.
- Ending the share stops the app's calls to the list. Its source stays in the person's folder.
- Sharing an app back to the owner waits ([#5688](https://github.com/dohchq/dohc/issues/5688)). The nearest path today is a Change proposal of the app's folder.
