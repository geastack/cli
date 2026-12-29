# Native build settings

Applications declare build choices in package.json. An app ID selects an app; it
never selects compiler flags, a framework slice, renderer shortcuts, or a pixel
ratio.

## Board clock profiles

Set `overclock` on an alias in `~/.geastack/boards.json` or the project's
`.gea/boards.json` to choose a default for that device. For example, add
`"overclock": true` next to the alias's existing `target` and `transports`.
Keep the USB identity and transport settings in place.

An application can override that choice in its `package.json`.

```json
{
  "gea": {
    "targets": {
      "esp32": {
        "boards": {
          "esp32-s3-touch-amoled-2.06": {
            "overclock": true
          }
        }
      }
    }
  }
}
```

The app's board setting wins over `gea.targets.<platform>.overclock`, which wins
over the alias. The first explicit setting replaces the whole profile.
Use `esp32` or `rp2350` for the platform. `false` selects stock speeds.
Overclocking is off by default on every board. With all three settings omitted,
RP2350 runs at 150 MHz without a voltage increase.
Use `gea config --board amoled-2 --app bouncing-balls-jsx` to see the winning
source, profile status and frequencies in MHz.

`true` selects the tested AMOLED 2.06 profile or the existing RP2350
performance profile. It fails on boards without an automatic profile.
For explicit frequencies the equivalent value on the Waveshare 2.06 is
`{ "clockSpeeds": { "cpu": 240, "psram": 120, "flash": 120, "display": 80 } }`.
Missing clocks use the board's stock values. The supported flash and PSRAM
pairs are 80/80 and 120/120. CPU and display remain at 240 and 80 MHz.
Unsupported profiles and combinations fail before flashing. Remove conflicting
`flashFreq`, `psram` and app sdkconfig clock overrides first.

Octal PSRAM at 120 MHz is experimental. The CLI enables temperature
compensation and flash high-performance mode. Test the device across its
expected temperature range before relying on this profile.

| Target | Stock MHz (CPU / PSRAM / flash) | Explicit alternative in MHz |
| --- | --- | --- |
| M5Paper (ESP32) | 240 / 40 / 40 | PSRAM and flash 80 together |
| ESP32-S3 | 240 / 80 / 80 | PSRAM and flash 120 together, except QEMU |
| ESP32-P4 before revision 3 | 360 / 200 / 80 (40 MHz flash on the generic base) | CPU 400 |
| VIEWE 7-inch (ESP32-P4 before revision 3) | 320 / 200 / 40 | Stock only |
| ESP32-P4 revision 3 | 400 / 200 / 80 | PSRAM 250 |
| ESP32-S31 | 320 / 250 / 80 | Stock only |
| RP2350 | CPU 150 | CPU 300 at 1.20 V |

Explicit increases on ESP32 boards other than the tested AMOLED 2.06
are experimental. For example, on CoreP4X set
`"overclock": { "clockSpeeds": { "psram": 250 } }`.
For RP2350 set `"overclock": false` for the SDK's 150 MHz clock, or
`"overclock": { "clockSpeeds": { "cpu": 300 } }` for the legacy profile.
The profile owns the regulator setting. Do not pass raw system clock or
regulator defines.

## Precedence and inspection

Settings merge by leaf, in this order:

1. Platform defaults shipped by @geastack/targets.
2. Board defaults shipped by @geastack/targets.
3. `gea.build`.
4. `gea.targets.<platform>.build`.
5. `gea.targets.<platform>.boards.<board-id>.build`.

Board keys are stable target IDs, not machine-local aliases. An object target
enables that target just as `true` does. False and zero are explicit values, not
requests to inherit. Unknown fields and unsupported explicit board choices are
errors. Two panel preferences, `renderer.fuseReplayFlush` and
`display.presentStream`, may also live in a shared base. When the selected
driver does not support them, they generate no native definitions; `gea config`
lists their values, source paths and reason under `inapplicable`. Other
unsupported settings remain errors at every level.

Run `gea config --board <alias> --app <id>` to print the resolved settings,
their individual origins, native definitions, and CSS pixel ratio. Builds use
the same resolver. The existing build directory contains
`gea-build-config.json` and `gea-build-config.cmake`; they are generated
artifacts, never another source of settings. The configuration hash participates
in the configure signature, and the JSON file is a code-generation dependency.

```json
{
  "gea": {
    "targets": {
      "esp32": {
        "build": {
          "ui": {
            "styleStorage": "shared"
          },
          "compiler": {
            "numberPrecision": "float32"
          },
          "renderer": {
            "subtreeRevealChecks": false,
            "recordInlinePositions": false,
            "fuseReplayFlush": true
          },
          "diagnostics": {
            "performanceCounters": false,
            "frameTiming": false
          },
          "display": {
            "presentStream": "continuous"
          }
        },
        "boards": {
          "esp32-s3-touch-amoled-1.8": {
            "build": {
              "compiler": {
                "generatedCodeOptimization": "O2"
              },
              "renderer": {
                "adaptiveCoalescing": true,
                "broadDirtyBounds": true
              },
              "display": {
                "framebufferStream": "continuous"
              }
            }
          },
          "esp32-s3-touch-amoled-2.41": {
            "build": {
              "display": {
                "presentStream": "independent"
              }
            }
          },
          "esp32-s3-lilygo-t-display-s3-long": {
            "build": {
              "renderer": {
                "fuseReplayFlush": false
              }
            }
          }
        }
      }
    }
  }
}
```

`gea.build` is the application base across platforms. Use
`gea.targets.<platform>.build` for choices shared by every board on one platform;
board entries contain only differences. Nested groups merge by individual field:
the 1.8 board's `generatedCodeOptimization` keeps `numberPrecision` from the ESP32
base. Hardware constraints still apply after inheritance.

The example above is the complete bouncing-balls JSX ESP32 configuration. Shared
numeric precision, style storage, renderer bookkeeping and diagnostics appear
once. Fused replay and continuous presentation are base preferences; LILYGO
turns fused replay off, and the 2.41 board requests independent presentation.
The 2.06 board needs no override. Copying the app under another name leaves its
effective build choices unchanged.

## Options

| Field under build | Values / meaning |
| --- | --- |
| compiler.generatedCodeOptimization | O0, O1, O2, O3, Os, Og; native optimization of the generated app archive |
| compiler.numberPrecision | float64 or float32; selects the existing GEA_NUMBER_FLOAT native storage mode |
| compiler.staticCssRules | boolean; default true |
| compiler.staticCssTape | boolean; default true |
| compiler.staticCssTapeMinChunk | positive integer; default 5 |
| compiler.translationUnits | default, per-file, balanced |
| compiler.storeRelowering | boolean; default true |
| compiler.moduleGraph | auto, compile, only, disabled |
| compiler.allowAny | boolean; default false |
| ui.styleStorage | inline or shared; the existing default remains inline |
| ui.layoutCacheSlots | positive integer; ESP32 and RP2350; the engine default is 1 there (4 on desktop); boxes the layout engine remembers per node within a pass (8 bytes of RAM per node each); more slots skip repeated subtree layout in deep flex trees |
| renderer.framebuffer | `"auto"` (default) selects `"full"` with PSRAM and `"none"` without it. On supported ESP32 and RP2350 panels, `"none"` streams retained UI and screenshots in strips without allocating a framebuffer. Direct Canvas, CSS blur, layer caching and software rotation require `"full"`. |
| renderer.bandedUi | Deprecated boolean alias. `true` selects `"none"` and `false` selects `"full"`. Use only one spelling per configuration level. |
| renderer.fuseReplayFlush | boolean |
| renderer.subtreeRevealChecks | boolean; keep true when content can move into view from outside a recorded clip |
| renderer.recordInlinePositions | boolean; false requires the app to refresh positions through its reactive updates |
| renderer.adaptiveCoalescing | boolean |
| renderer.broadDirtyBounds | boolean |
| display.framebufferStream | independent or continuous |
| display.presentStream | independent or continuous |
| display.flushPoolBytes | non-negative integer |
| memory.vectorLoops | flash (default) or ram; ESP32. `ram` places the bodies of the compiler's vector loops in the chip's own RAM, so they are not fetched through the instruction cache. Costs that much internal RAM (25 KB for some 100 loops) |
| memory.uiState | ram (default) or psram; ESP32. `psram` moves the UI engine's own state and caches to external RAM, leaving the chip's to the app. Needs `CONFIG_SPIRAM_ALLOW_BSS_SEG_EXTERNAL_MEMORY=y` in the app's sdkconfig |
| diagnostics.performanceCounters | boolean; master performance instrumentation switch |
| diagnostics.frameTiming | boolean; scheduler lightweight timing instrumentation |
| services.wifi | auto or disabled; disabled conflicts with reachable network APIs |

Float32 is the existing generated numeric-storage optimization, not a promise
that every TypeScript expression becomes single-precision arithmetic. It can
reduce precision. The removed NUMBER_F32 environment setting had no active
consumer and is not forwarded.

Common compiler-pipeline settings also reach script-based native builds. The web
settings configure the native WASM simulator; the DOM build keeps browser
semantics. macOS resolves settings separately for each resident app.

Availability and defaults are explicit in @geastack/targets/build-config.json.
The general ESP32 and RP2350 paths support shared-style storage and the common
compiler-pipeline settings. ESP32 also supports common numeric precision,
renderer bookkeeping and diagnostic settings independently of board identity. AMOLED boards additionally support the renderer and
display settings they implement. The 2.06 base implements the optional
canvas-only framework. Unsupported options fail, except for the explicitly reported inapplicable
shared panel preferences described above.

Canvas-only execution is inferred, not configured. The analyzer must prove a
complete source graph using direct display drawing without JSX, DOM access,
unknown globals, or host services. Unknown imports, native extensions, OTA
services, and older analyzers retain the full runtime. The target must also
implement the canvas-only path. `gea config` reports the decision and its reason
under `inferred.runtime`; the same result selects the native frame loop,
framework sources, and boot services before CMake configures the build.

The former `compiler.runtime`, `runtime.directCanvasContext`,
`runtime.framework`, and `services.boot` settings are rejected. Remove them;
there is no replacement opt-in. The current compiler already emits native
canvas calls automatically. Runtime inference does not change browser DOM builds.

Panel constraints cannot be overridden by an app. For example, the 2.41 panel
requires independent framebuffer/present transfers; the LILYGO Long currently
requires independent framebuffer transfers and an unfused renderer.

`cssDevicePixelRatio` keeps its existing root spelling and also accepts
platform and board overrides alongside `build`. The resolved value reaches both
font generation and native layout.

## Migration and environment

The formerly special-cased examples are bouncing-balls-jsx, bubble-grid,
canvas-3d, gea3d-cube, sky-hop-jsx, css-3d-cube and three-angle-metal.
The obsolete canvas switches are removed from both manifests and WASM scripts. The obsolete minimal
global-object define, like NUMBER_F32, has no active consumer and is removed;
sky-hop-jsx therefore needs no replacement option. This migration relocates their
settings; it does not make their renderer shortcuts global defaults.

Known raw `gea.defines` remain readable during migration. A raw definition and
a typed setting for the same choice are an error, even if they agree. Unrelated
application-native defines remain supported.

Former tuning environment variables (NUMBER_F32, direct-canvas context, board
optimization presets, static CSS generator switches, translation-unit layout,
store relowering, and the mapped native option macros) are rejected with the
manifest replacement. Toolchain paths, credentials, build job count and device
selection are separate concerns. Internally, IDF's requirements subprocess
receives the path to the CLI-generated configuration; it does not infer options
from inherited tuning values.

CSS reachability, numeric field narrowing, packing, and removal of unused node
owners remain automatic compiler analysis. They are not manifest feature lists.

## Validation

The migration checks option precedence and origins, unknown/unsupported options,
raw-define conflicts, environment contamination, config-cache invalidation,
hardware restrictions, and app-rename invariance. Compiler tests verify that
runtime inference retains UI/services for mixed or unproven applications.

A configuration-preserving refactor still needs a native build and a device
performance check before claiming a new hardware performance result.

The CLI unit tests use independent fixtures. To also verify the migrated source
examples and target glue, run from the CLI checkout:

```sh
GEA_TEST_TARGETS_ROOT=/path/to/targets \
GEA_TEST_EXAMPLES_ROOT=/path/to/examples \
node --test test/build-config.test.mjs
```

These two variables locate integration-test inputs; they do not set app build
options. Without them, the source-migration checks are skipped.
