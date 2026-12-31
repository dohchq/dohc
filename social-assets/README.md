# Social assets

The root README uses the website's day and night valley artwork, dohc mark and Inter typeface. [readme.html](readme.html) renders the two banners in [readme/](readme/).

To regenerate the artwork, install Google Chrome, run `pnpm install` at the repository root and run `./_render.sh` from this directory on Linux. The script renders the README banners at 1920 × 912 along with the social preview, marks and avatars.

[mark.html](mark.html) renders the avatars and transparent marks. It shares [mark.svg](mark.svg) with [the social preview](banner.html). The [dark preview](banner.html#dark) keeps its original filename, `dohc-readme-banner-dark.png`.

Upload the avatars for the organization profile and `dohc-social-banner.png` for the repository social preview through GitHub's settings pages.

## Desktop screenshots

The [README capture](../apps/desktop/e2e/readme-shots.spec.ts) opens the [Lisbon trip example](../examples/trip) in a disposable workspace, uses the Lakeside canvas style and captures it in light and dark. Run `pnpm qa:prepare`, then run the capture from the repository root in Bash.

```sh
README_SHOT_DIR="$PWD/.agent-artifacts/readme" pnpm qa:e2e -- --grep "@readme-shots" &&
  cp .agent-artifacts/readme/desktop-{light,dark}.png social-assets/readme/
```

Look at both images in [readme/](readme/) for private information and check the alt text in the root README.
