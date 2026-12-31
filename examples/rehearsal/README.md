# Rehearsal

Try a show against a hard finish time. Stop the clock when a cue gets interrupted, try a different call, and take the useful version into the room as a cue sheet.

## Open in dohc

Copy the whole `rehearsal` folder into the top level of a local home. Keep [app](app/) and [list](list/) together inside it. On a private canvas, choose **Add** and search the Library for **Rehearsal** (`rehearsal/app`). In **Widget settings → App access**, review **Rehearsal takes** and the two owner actions **Read kept rehearsals** and **Keep a new rehearsal**. Choose **Approve and open** if they match.

The rehearsal works offline. All times and interruptions are your inputs. The app checks no conditions, controls no equipment, sends no invitations and makes no bookings. Nothing is published or shared by this example.

## Play the pier show

1. Press **Play tomorrow**. At 18:57 a ferry crossing interrupts the keeper’s story. The striped gap on the tape shows what waiting would cost. **Wait it out** and the show ends at 19:55, ten minutes over.
2. **Try another choice** rewinds to the interruption. Choose **Bring forward Shadow ballet**. The silent act fills ten of the fourteen minutes. The keeper resumes at 19:11 and the show finishes at 19:45. Watch the previous take underneath. At the same elapsed minute, the ghost is still waiting.
3. Scrub the tape with a pointer or the arrow keys, step between cues, or **Replay** at the end. Replay follows your chosen response. **Undo** and **Redo** also work with Ctrl or Cmd + Z and Shift + Ctrl or Cmd + Z.
4. **Keep take** and give it a note, such as “Have the projector ready before the story.” Open **Cue sheet** for the timed calls including waits, cuts, resumes and crew notes. Copy it into a page yourself if you want a working copy.
5. Move the hold start to 19:32. The last act can cover it, leaving four minutes spare. Try **Edit rule** to change the duration or **Edit show** to move the deadline. Select a cue to change its length, position, crew note or permission to cover a hold. Each edit recalculates from the beginning and clears the response. Undo restores the previous version.

## Use your own material

**+ New** opens a blank running order. Type a single cue or paste a list like this.

```text
Set out the prints 5m
Walk the room 15m
Questions 10m
```

A line without a duration gets ten minutes. Set start and finish times, name one possible interruption and set its start and duration. Zero minutes turns the hold off. A finish at or before the start means the next day. An earlier hold time also rolls forward. The clock uses local show time without a date or time zone.

Mark the cues that can still happen during the interruption. A blocked cue pauses at the first overlap. You can wait, move one later cover cue forward, or cut the blocked cue’s remaining time. Subsequent blocked work waits until the hold ends. The deadline measures the overrun and never silently cuts a cue. The stripes under **Move hold** mark every start minute when waiting would finish late. They show the result of one rule, with no probabilities.

## What survives closing

**Save plan** keeps an undecided version. **Keep take** includes the response when there is one. Both append to the private [Collection](list/dataset.json). Rehearsal opens on your most recently saved take. Choose **Kept takes → Open pier example** to try the original show again.

**Kept takes** lets you open any version or use it as a ghost against the current show. The tapes line up by elapsed time, even across different start times. An undecided version displays the wait path. Unsaved edits, the playhead, undo history and the selected ghost last only in the current window.

## Check offline

Use Node 24.16 or newer from the repository root. The first command runs the score and in-memory SQLite tests. The second runs a browser test at two widths using an existing Chromium executable. In PowerShell, set `$env:REHEARSAL_CHROMIUM` to the executable’s path first.

```sh
node --test examples/rehearsal/score.test.mjs
node --test examples/rehearsal/browser.test.mjs
```

[The browser check](browser.test.mjs) uses a temporary local document and profile, blocks network access in the page and substitutes memory for the dohc host calls. [The score tests](score.test.mjs) run the real SQL and Collection operations separately. Neither check compiles the desktop or accesses a home.
