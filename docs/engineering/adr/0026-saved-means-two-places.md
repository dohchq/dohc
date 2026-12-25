---
status: accepted
---

# "Saved" means the work is in two places

A server can keep a live second copy of the work it holds. When it does, it says "Saved" only once the second copy has the change.

A florist takes an order on a phone, and the page says "Saved". A minute later the server's disk fails. Today that order exists nowhere else until the next hourly snapshot, and the [snapshot can't bring the full service back](../../how-to/self-host-recovery.md). With a second copy, a new server starts with the order in place.

Work on a computer is saved there first and never waits for this. The second copy is optional, and a server without one works as it does today.

This records a decision. The second copy isn't built yet.

## The rules

- **Nothing leaves early.** Answers, live edits to other people, alerts and outgoing requests wait until the second copy holds every change they could reveal. Removing access waits too, also when an operator does it with a command on the server, so a recovered server never gives it back.
- **The relay sends its own changes.** All relay writes pass through one owner, in the server and in the commands an operator runs while it's stopped. After a snapshot is restored, the server accepts nothing until the second copy has a full copy of it. An operator can still remove access on that disk alone, and is told that it isn't finished. After each commit it sends the changed database pages, encrypted, as the next numbered object. File bytes go before the row that names them.
- **Each number is used once.** The storage must refuse to overwrite an object. The newest object is also the continuity record: it shows the latest state that anyone could have been told about.
- **A person switches servers.** They first make sure the old server is off and end its connections to the accounts database. Recovery then takes the next numbers for good, so an old server that uses the copy can't save again, even if it's switched on much later. A server that can't prove for a while that it's still in charge stops answering, and needs new proof before it answers again.
- **No quiet downgrade.** When the second copy can't be reached for several seconds, the server refuses new changes, soon stops answering reads too, and tells the operator. Computers keep working on their own copy, and phones keep new work and show it as not saved. Only the operator can choose to run without the copy. Work saved that way is on one disk, and the lockout of an old server doesn't work, so recovery then needs a confirmed power-off.
- **Deleted work leaves the copy too.** Old parts expire after a set time, also when the server is idle. Only the markers that lock out an old server stay, and they hold no content.
- **Mistakes stay reversible.** The copy keeps recent history, so an earlier point can be rebuilt beside the live server and the lost work added back. Recovery refuses to replace the live server with an earlier point, because that would restore removed access.
- **The copy is checked without a person.** An automatic check regularly downloads it, rebuilds it in an empty folder and verifies it, including against a snapshot made by separate code.
- **Self-hosters get the same thing.** The storage can be a second machine they own, running open-source software.

Accounts live in Postgres and need their own second copy with the same promise. Then each side recovers everything it confirmed, and the two agree. Restoring accounts to an earlier point is a separate, manual recovery that ends every session first.

The server's rebuilt copy of each home isn't included. After a recovery it's made again from the relay. Automation runs in progress, run history and their Undo are lost, and so are versions set aside after a conflict.

## What we tried

A prototype ran the relay's real storage and request handling. Simulated phones wrote pages, files, shares, links and apps while the server's disk was destroyed at random moments.

- When answers waited for the second copy, everything people had been told was still there. No removed share, link or published app came back.
- When answers waited for one disk only, the last moments of work were lost and some removed access came back. Making only removals wait kept them removed, but the recovered server still reused log numbers. In some runs a simulated computer following the log then missed new work.
- An old server that reconnected after a recovery could still give out-of-date answers. It took its own earlier object as proof, or found a next place that had been used and then deleted. Now it checks the end of the log first, and only an empty next place or a newly stored object counts.
- Claiming one number at a time let a busy old server stay ahead of recovery forever. Recovery now claims several at once, and the old server must stop at the lowest.

The disk tests ran on one computer with a simulated network. A separate test measured the delay with real object storage: a typical save took a few tenths of a second, and a large upload was several times slower than on one disk. Neither covered power cuts or live sockets.

## Alternatives

**Say "Saved" after one disk and let the copy follow.** It's faster and keeps working when the second copy is down. A dead disk loses the last moments of work, and every device needs a way to repair itself afterwards.

**Use a separate tool to copy the database.** Litestream copies SQLite well, but it can't make an answer wait, and it covers neither attached files nor continuity.

**Mirror the whole disk to another server.** This covers every store, including automation runs in progress, so it's the better choice if those must survive. It needs three machines and a Linux kernel module, keeps no history, and copies damage as faithfully as work. The [replica drill](../relay-replica-drill.md) describes it.

**Take smaller snapshots more often.** Each still loses the time since the last one, and brings back access removed since then.
