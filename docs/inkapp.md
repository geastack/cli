# Build an InkApp for the XTEINK X4 Pro

InkApp is an experimental target for the 480 × 800 portrait display on
stock XTOS Licorice. Start with a Gea project and build an installable
`.xtapp` from its JSX, CSS, and TypeScript. The reader runs the resulting
Lua application. Its firmware stays in place.

## Try Counter locally

Use Node.js 22 or later. Install the Gea CLI with its optional Sharp
dependency, [uv](https://docs.astral.sh/uv/), and a build of geatsc with
Lua support. Make sure `geatsc` is on your PATH or set `GEA_GEATSC_BIN` to
the full path of its executable.

Install the project's dependencies first. The CLI loads Vite, Gea Core,
and `@geastack/geatsc-plugin-gea/class-module` from the app. For apps with
multiple components or lists, use a plugin build that exports both
`loadSceneIr` and `parseTemplateRoot`.

From the [examples project](https://github.com/geastack/examples), run

```sh
gea setup --target inkapp
gea run --target inkapp --app counter-jsx
```

Setup installs a pinned copy of the community
[xtpack tools](https://github.com/omer-faruq-xteink/touch-licorice-apps/tree/126ae023ac8a700a55ed5793ef633aea8beedb43)
under `~/.geastack/tools/xtpack`. The CLI checks the downloaded files
against their SHA-256 digests. The first run uses uv to fetch dependencies
and launch [inkemu](https://github.com/ermakov-oleg/inkemu), a community
emulator. Allow network access for these downloads.

Tap plus or minus, then Reset. Up and Down also change the count.
Back opens the exit dialog. To open the emulator yourself, add
`--no-open` and follow the printed URL. Use `--port` to change the local
port and Ctrl+C to stop the server.

## Install on the reader

To try an app with lists, split panes, and text input, build Notes from
the examples project.

```sh
gea build --target inkapp --app notes-jsx
```

1. Connect the reader and enable USB storage.
2. Copy `apps/notes-jsx/dist/inkapp/notes-jsx.xtapp` to the SD card root.
3. Eject the volume and leave USB mode.
4. Open **All Files → All**, select the package, and confirm the installation or update.
5. Open the installed app from **Ink App**. Select a folder, then a note.

Copying a new file to the card leaves the installed version unchanged
until you confirm the update. The emulator runs the generated Lua directly,
so it cannot check package installation or reproduce physical e-paper timing.

## Build your own app

From an app directory, run `gea build --target inkapp`. In a project with
multiple apps, add `--app <id>`. The CLI uses the app's existing entry point
and writes to `dist/inkapp` by default. Give each app its own output directory
if you pass `--out-dir`.

Use a Gea app without native sources. An explicit target works without a
manifest change. Setting `gea.targets.inkapp` to `false` disables the target.
Omit `--board`. Packaging uses xtpack's public-key mode and requires no
device dump, developer account, or upload.

| Example                | What to try                                            |
| ---------------------- | ------------------------------------------------------ |
| `counter-jsx`          | Tap and key events, changing text, and a fixed layout  |
| `reactive-tic-tac-toe` | Wrapped rows, per-cell state, winning moves, and reset |
| `notes-jsx`            | Folder selection, paging, editing, and toolbar actions |
| `button-tetris`        | Store updates, timed animation, movement, and restart  |

### What fits on this target

A self-contained reactive component with static classes, text bindings,
and direct event handlers can use a fixed layout. The build computes its
geometry with Yoga. A root keydown handler receives `code` and `key`.

For dynamic screens, the renderer supports a single reactive component or
a tree of stateless components backed by external stores. Use simple class
selectors, flex layouts, absolute positioning, and monochrome or size media
queries. Components with props, lifecycle setup, or nested reactive state
fall outside the current scene model.

The host uses device fonts and adjusts contrast for monochrome displays.
Common symbols have bitmap substitutes. Unknown symbols and desktop search
controls are omitted. Animation callbacks advance in 140 ms steps. The
audio clock runs silently. The target does not add persistent storage, so
don't rely on edits surviving a restart.

### How navigation works

On the narrow display, `glass-split` shows one `glass-pane` at a time.
Tabs follow declaration order. The first pane opens initially. A tab uses
the first available name from `data-label`, `data-pane`, `id`, or its pane
number. The active pane keeps its JSX and CSS, with the tab strip excluded
from its viewport.

Selecting a mapped row runs its handler and opens the next pane on page
one. The same rule applies to groups of clickable siblings with bound
selection classes. A standalone action stays in its pane. Switching tabs
manually preserves each pane's page. A toolbar item's `data-action` selects
an element by ID, including one in an inactive pane.

Use **Previous** and **Next** or the reader's Up and Down keys to page
through lists and long text. Tap a text field to open the XTOS input dialog.

## Inspect a build

The Gea Vite plugin produces the component tree and CSS. The CLI uses the
plugin's template walks to connect each binding to its original module.
geatsc compiles the TypeScript to Lua. The CLI links the renderer and
packages the result.

| File under `dist/inkapp` | When to open it                                               |
| ------------------------ | ------------------------------------------------------------- |
| `gea-ir.json`            | Check which components, slots, and stores Vite found          |
| `view.ts`                | Inspect the generated TypeScript entry and follow its imports |
| `view.lua`               | Check the Lua emitted by geatsc before linking                |
| `bundle.lua`             | Trace bindings, layout, and input in the readable renderer    |
| `source/index.lua`       | Inspect exactly the Lua supplied to xtpack and inkemu         |
| `<app-id>.xtapp`         | Copy this package to the reader                               |

The build resolves fixed styles, field padding, font choices, and toolbar
slots. For a uniform list, it can express row height as fixed spacing plus
a number of device font lines. That lets the reader find the visible rows
without laying out every label. Variable rows still need measurement.
The reader also handles live styles, text wrapping, and the space available
after a pane switch.

Page turns can reuse measured rows and their tap targets. Store changes
and animation ticks recheck bindings even when an item keeps the same
index. The renderer skips an unnecessary invalidation when the visible
commands match. When XTOS requests a draw, it receives the complete frame.
XTOS controls the physical refresh.

## Verify a renderer change

Run these commands from the CLI checkout with the examples project next
to it. Each Python test also accepts a path to the examples project.

```sh
node --test test/inkapp.test.mjs
uv run test/inkapp-counter.py
uv run test/inkapp-interactions.py
uv run test/inkapp-game.py
```

The Python tests build the example apps and exercise their packaged Lua
in inkemu. They cover taps, keys, pane transitions, paging, editing,
gameplay, and restart. Use a reader to check installation and refresh speed.
