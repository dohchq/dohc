# Meet me halfway

Tess closes the noodle shop at midnight. Jun opens at sunrise. Slide the picture between shifts until their cups touch. Look at the steam.

## Make a postcard

Run `node examples/halfway/build.mjs` from the repository root with Node 24.16 or newer. Open `.agent-artifacts/halfway.html` in a browser. That single file works offline and can move anywhere. The builder embeds the two [Table for Two](../after-dark/README.md) illustrations.

1. **Take the left seat.** Choose or drop a JPEG, PNG or WebP. Tap the rim of your cup to bring it to the middle. Try a window, a horizon or a paw, too. Drag to move, pinch or scroll to zoom, and use **Flip** for a mirror image. Add a short line if you like.
2. **Save invitation** downloads an HTML file. Send it to one friend. **Keep a PNG** gives you a picture with Jun while you wait.
3. **Take the other seat.** Save the invitation to disk and open it in a browser with JavaScript enabled. Add the second photo and reply under it. **Save our PNG** makes a 2400 × 1920 print to send back, drop onto a dohc canvas or print at 10 × 8 inches.
4. **Pass my half on** starts a fresh invitation with your side in place. The previous person’s photo and line stay behind.

Use Tab to focus the picture controls. Arrow keys move your photo, Shift moves it farther, and + or − changes zoom. **Reset** restores the original framing.

Each invitation carries one opaque 1104 × 1656 PNG of the visible crop and its caption alongside the editor and illustrations. The browser decodes the original locally and draws a fresh image. The source file, filename, embedded metadata and pixels beyond the crop stay out. Anyone who gets the file can keep that crop. Only open HTML attachments from people you trust. Some mail clients block them or show a static preview.

## Check the round trip

With the repository’s Playwright dependency and Chrome installed, run `node --test examples/halfway/roundtrip.test.mjs`. It opens local files offline, checks the printed pixels, follows a second invitation and exercises touch and keyboard controls.
