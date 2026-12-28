# InkApp for XTEINK X4 Pro

The experimental InkApp target compiles a Gea app for the 480 × 800 portrait
screen on stock XTOS Licorice. No board registration or firmware flash is
involved. Install [uv](https://docs.astral.sh/uv/) and the CLI with its optional
Sharp dependency. Use a geatsc build with the Lua target on PATH (or set
`GEA_GEATSC_BIN` to its executable) and an app installation with the Gea
plugin's `class-module` export. From the examples project run

```sh
gea setup --target inkapp
gea build --target inkapp --app counter-jsx
gea run --target inkapp --app counter-jsx
```

Setup installs the three SHA-256-pinned files of the community
[xtpack tool](https://github.com/omer-faruq-xteink/touch-licorice-apps/tree/126ae023ac8a700a55ed5793ef633aea8beedb43)
under `~/.geastack/tools/xtpack`. The first build and run use uv to fetch
Python dependencies and [inkemu](https://github.com/ermakov-oleg/inkemu).
The CLI uses the package's public-key packaging mode. It needs no device dump,
developer credentials or upload.

Build writes the package to `apps/counter-jsx/dist/inkapp/counter-jsx.xtapp`.
The adjacent `source/` contains the exact Lua, manifest and optional icon
given to the packager. Use `--out-dir` to choose a dedicated output folder.
Run and simulate rebuild, then open the source in inkemu. Pass `--no-open`
to print the URL and `--port` to override the local port. Stop with Ctrl+C.
The emulator runs the Lua source and does not verify firmware installation.

On a compatible X4 Pro, copy the package to the SD card root in USB mode,
eject, leave USB mode, then select the package under **All Files → All**.
Confirm installation and open **Counter** in the Ink App drawer. Tap plus,
minus and Reset. Up and Down change the count. Back opens the exit dialog.

## Scope

An explicit CLI target works without adding an app manifest entry. Set
`gea.targets.inkapp` to false to opt out. Vite runs the app's Gea plugin and emits
`gea-ir.json` and the bundled CSS. The Gea compiler plugin projects the IR's
state, methods and text bindings into a standalone typed class (`view.ts`).
geatsc lowers this class to SSA, certifies it against the Lua target, and
emits `view.lua`. The CLI embeds this module in the XTOS drawing and input
callbacks. All three intermediate files are beside the package.

The target accepts one self-contained ReactiveComponent with initialized
primitive, array or record fields, a fixed div/span tree, static classes, text expressions,
direct zero-argument click handlers and a root keydown handler receiving code
and key. Yoga computes fixed bounds from class rules,
monochrome and width queries, centered flex rows and columns, and px, vw, vh
and clamp lengths. Static labels and large digits use rasterized font outlines.
Other dynamic text uses the device fonts. Input invalidates the screen.

External stores, nested components, conditional trees, lists, asynchronous
updates, native services, and general CSS are outside this first implementation.
Validate a new app in the emulator before installing it.

From the CLI repository run `node --test test/inkapp.test.mjs` and
`uv run test/inkapp-counter.py`. The latter builds the unchanged sibling
examples app, checks the package header, exercises inkemu and writes screenshots
beside the package. Pass an examples project path if it lives elsewhere.
