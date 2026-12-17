# Social assets

Reader: whoever updates the GitHub organization avatar, the repository social preview, or the README screenshots.

The root README shows `dohc-social-banner.png`, or `dohc-readme-banner-dark.png` in dark mode, and the screenshots in `readme/`. Nothing else in the codebase reads these files. The PNGs are uploaded by hand through GitHub's settings pages: the avatars for the organization profile, `dohc-social-banner.png` for the repository social preview. The marks are spares for third-party listings.

Each PNG in this folder renders from the HTML file beside it. To regenerate after a brand change, install Google Chrome, run `pnpm install` at the repository root, and run `_render.sh` from this directory. The banner takes its fonts and engine image from `apps/site`. It rasterizes every HTML file with headless Chrome at the sizes GitHub expects.

The screenshots in `readme/` come from a made-up workspace that `apps/desktop/e2e/readme-shots.spec.ts` builds. The spec takes `canvas`, a canvas with the tournament app beside its Room, and `app`, the app widget expanded. The current `graph-*.png` came from the Graph view, which the canvas retired, so it can't be retaken; update `README.md` before copying `canvas-*.png` in, and check the alt text of both images. Without `README_SHOT_DIR`, the spec skips. To retake them, run this at the repository root in Bash:

```bash
README_SHOT_DIR="$PWD/.agent-artifacts/readme-shots" pnpm qa:e2e -- --grep @readme-shots
```

In PowerShell, run this instead:

```powershell
$env:README_SHOT_DIR = "$PWD/.agent-artifacts/readme-shots"; pnpm qa:e2e -- --grep @readme-shots; Remove-Item Env:README_SHOT_DIR
```

Look at each PNG in `.agent-artifacts/readme-shots`, then copy them into `readme/`.
