# GH4 right-click menu (macOS)

Two Finder right-click actions:

- **GH4: Fix Vertical** — asks which way the camera was turned and writes a vertical
  copy. Lossless: only the orientation tag changes, no re-encode.
- **GH4: Apply Alexa Look** — bakes the Alexa-style grade into a new video.

Both call `gh4-macos.sh`, which runs `gh4-cli.js`. It's the same engine as the
GH4 Studio web page, so results match what you preview in the browser.

## What you need

- These files together in one folder on your Mac: `gh4-macos.sh`, `gh4-cli.js`,
  `gh4-studio.js`, `gh4-look.js`.
- **Node.js** (both actions): https://nodejs.org — or `brew install node`.
- **ffmpeg** (only for the look): `brew install ffmpeg`.

Make the script runnable once:

```bash
chmod +x /path/to/gh4-macos.sh /path/to/gh4-cli.js
```

## Build each Quick Action (about a minute each)

1. Open **Automator** → **New Document** → **Quick Action**.
2. At the top: *Workflow receives current* **movie files** in **Finder**.
3. From the left list, drag in **Run Shell Script**.
4. Set *Shell* to `/bin/bash` and *Pass input* to **as arguments**.
5. Replace the script body with this (use the real path to the folder):

   For the vertical action:
   ```bash
   "/Users/you/gh4/gh4-macos.sh" rotate "$@"
   ```
   For the look action:
   ```bash
   "/Users/you/gh4/gh4-macos.sh" look "$@"
   ```
6. **File → Save**. Name them **GH4: Fix Vertical** and **GH4: Apply Alexa Look**.

Now right-click any clip in Finder → **Quick Actions** (or the **GH4** entry) →
pick one. Vertical pops a small menu asking which way; the look runs straight away.
Output lands next to the original (`clip_vertical90.mov`, `clip_alexa.mov`).

## Using your own grade for the look

The default look is the V-Log L preset. To bake a look you tuned yourself:

1. In the GH4 Studio web page, set the sliders, click **Download .cube LUT**.
2. Put that `.cube` next to the clip and give it the **same name**, e.g.
   `beach.mov` → `beach.cube`.

When a matching `.cube` sits beside the clip, the look action uses it; otherwise it
falls back to the default.

## Notes

- First run may ask to allow the action or grant Automator permissions — that's macOS,
  not the script.
- If an action does nothing, it's almost always that Automator can't find `node`.
  Open Terminal, run `which node`, and add that folder to the `export PATH=` line near
  the top of `gh4-macos.sh`.
- The command also works on its own, without the menu:
  ```bash
  node gh4-cli.js rotate clip.mov 90
  node gh4-cli.js look clip.mov --rec709        # for Cine-D / Standard footage
  node gh4-cli.js look clip.mov --cube mine.cube
  ```
