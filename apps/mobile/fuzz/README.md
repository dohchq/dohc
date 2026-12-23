# Random sequences for a phone sketch open twice (#6196)

Work in progress, not for main. `run.mjs` says how to run it. It uses the real screen and a real `kept.db`, with the router and the web page modelled in `sketch.fuzz.ts`.

- It waits 11 s for "Save and leave". With 4 s it went on drawing on a screen the app had already told to close, and reported losses that weren't.
- Speed varies: 40 seeds took 35 s on a busy M2 Mac, and up to 250 a minute on a quiet one. Several runs at once are fine.
- Always run it on main too: it must report losses there. On 500 seeds from 40001, main lost a stroke in 68 (`hang 2 0 one`) and 53 (`real 2 0 focus`).

At 8e41abd323 it finds nothing in 4,000 (`hang 2 0 one`, `hang 3 0 one`, `delay 2 1 one`, `real 2 0 focus`, seeds 40001 to 41000 each), and still misses two real losses, both kept by main:

1. **Stuck for over 10 s.** Draw A, cover before its 500 ms draft post, stall the lower page for 11.1 s. Go back after the first 5 s wait ends, without drawing above. The second wait ends too, the lower web view is dropped, and an empty draft loads.
2. **A late answer while covered.** Same start, but the lower page answers at 5.6 s while still covered. It sends the collected stroke and its delayed draft, and both are ignored. Close the app before going back, and A is gone.

Why it misses them: in `hang`, a page that doesn't answer still posts its draft after 500 ms, and never answers late. Model a page that is stuck for a while, posts nothing meanwhile, and then sends everything at once.
