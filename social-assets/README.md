# Social assets

The root README uses the website's day and night valley artwork, dohc mark and Inter typeface. [readme.html](readme.html) renders the two banners in [readme/](readme/).

To regenerate the artwork, install Google Chrome, run `pnpm install` at the repository root and run `./_render.sh` from this directory on Linux. The script renders the README banners at 1920 × 912 along with the social preview, marks and avatars.

Upload the avatars for the organization profile and `dohc-social-banner.png` for the repository social preview through GitHub's settings pages.

## Desktop screenshot

The [Room test](../apps/desktop/e2e/canvas-room-agent.spec.ts) captures a conversation, a form and its records in a disposable workspace. Run it from the repository root.

```sh
pnpm qa:e2e -- --grep "@canvas-room-agent two scripted agents"
```

Find `room-titles.png` under the run's `.agent-artifacts/verification/<run>/desktop/` directory. Check the capture for private information, copy it to [readme/desktop.png](readme/desktop.png) and check the alt text in the root README.
