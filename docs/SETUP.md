# GeaStack Setup

This guide gets a fresh machine ready to create, build, simulate, and flash Gea
apps through the npm-first GeaStack flow.

Start by running:

```sh
npx gea doctor
```

`doctor` checks the active app, board configuration, and the toolchains below.

## Minimum Setup

```sh
npx create-geastack my-app
cd my-app
npx gea setup
```

For simulator-only development:

- Node.js 22 or newer.
- npm.
- Emscripten SDK if you want `npx gea build --target web` and the WASM simulator
  bundle path.

For ESP32 hardware:

- Node.js 22 or newer.
- npm.
- Python 3.
- ESP-IDF v6.1.1 (GeaStack's pinned default; see ESP-IDF For ESP32 Targets below).
- a board alias for your board (`~/.geastack/boards.json` or the project's `.gea/boards.json`, see Board Configuration).

For the Waveshare ESP32-S3 AMOLED board, use
[ESP32-WAVESHARE-AMOLED-QUICKSTART.md](ESP32-WAVESHARE-AMOLED-QUICKSTART.md).

For Apple targets:

- macOS.
- Xcode with iOS/macOS SDKs.
- Xcode command line tools.
- iOS Simulator runtime if building/running iOS simulator apps.

For Android targets:

- Android SDK command-line tools and platform tools.
- `adb` on `PATH`.
- A Java JDK with `javac`.
- `ANDROID_HOME` or `ANDROID_SDK_ROOT` pointing at the Android SDK.

## Node And npm

Install Node.js from the official download page or your normal version manager.
GeaStack currently requires Node.js 22 or newer. Node 24 LTS is a good
default on new machines.

Verify:

```sh
node --version
npm --version
```

## ESP-IDF For ESP32 Targets

ESP32 builds use ESP-IDF v6.1.1, and `gea setup` installs or verifies that
release. To install another one instead:

1. `--idf-version <tag>` (e.g. `npx gea setup --esp-idf --idf-version v6.1.0-rc1`)
   names an exact release, a release candidate or a branch.
2. `GEA_ESP_IDF_VERSION` (same shape) applies when no `--idf-version` is given.

All ESP32 targets, including ESP32-S31, build with v6.1.1. `IDF_PATH` is used only when it names that version. Otherwise the
build ignores it and says so.

Command-line install:

```sh
npx gea setup --esp-idf
```

Equivalent manual install:

```sh
mkdir -p "$HOME/esp"
cd "$HOME/esp"
git clone -b v6.1.1 --recursive https://github.com/espressif/esp-idf.git esp-idf-v6.1.1
cd esp-idf-v6.1.1
./install.sh esp32,esp32s3,esp32p4,esp32s31
. ./export.sh
idf.py --version
```

For every new shell where you build or flash ESP32 firmware, source the export
script:

```sh
. "$HOME/esp/esp-idf-v6.1.1/export.sh"
```

If ESP-IDF lives somewhere else, either source that location's `export.sh` before
running Gea commands or set:

```sh
export GEA_EMBEDDED_IDF_EXPORT="/path/to/esp-idf/export.sh"
```

The board script also checks common locations such as `$HOME/esp/esp-idf`,
`$HOME/esp32/esp-idf`, and `$HOME/esp32/esp-idf-v6.1.1`.

Verify through GeaStack:

```sh
npx gea doctor
npx gea setup
npx gea build --board amoled --dry-run
```

Remove `--dry-run` when your board config is ready.

## Emscripten For Web/WASM Simulator Builds

The live web dev loop uses Vite. The WASM simulator build path additionally
needs `emcc` from the Emscripten SDK.

Install with `emsdk`:

```sh
git clone https://github.com/emscripten-core/emsdk.git "$HOME/emsdk"
cd "$HOME/emsdk"
./emsdk install latest
./emsdk activate latest
. ./emsdk_env.sh
emcc --version
```

For every new shell where you run `npx gea build --target web`, source:

```sh
. "$HOME/emsdk/emsdk_env.sh"
```

Verify:

```sh
npx gea doctor
npx gea build --target web
```

## Xcode For Apple Targets

Install Xcode from the Mac App Store or Apple Developer resources. Then make
sure command line tools point at the Xcode installation:

```sh
xcode-select --install
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
xcodebuild -version
```

Open Xcode once to finish first-run setup and install any required simulator
runtimes from Xcode Settings > Platforms.

For signed iOS device builds, set your Apple development team:

```sh
export GEA_IOS_DEVELOPMENT_TEAM=ABCDE12345
```

Verify:

```sh
npx gea doctor
npx gea build --target macos
npx gea build --target ios --mode simulator
```

## Android SDK

Install Android Studio or the Android SDK command-line tools. Make sure the SDK
has at least one platform and build-tools package installed, then export:

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$PATH"
```

Verify:

```sh
adb version
javac --version
npx gea doctor
npx gea build css-3d-cube --target android
```

For an attached Android device or board with USB debugging enabled:

```sh
npx gea build css-3d-cube --target android --mode device
```

If more than one adb is installed, point Gea at the one you want:

```sh
GEA_ANDROID_ADB="$ANDROID_HOME/platform-tools/adb" \
GEA_ANDROID_SERIAL="<adb-serial>" \
npx gea build css-3d-cube --target android --mode device
```

## Python

Python 3 is used by device helpers, serial helpers, screenshots, and GeaOS
device scripts.

Verify:

```sh
python3 --version
```

If your platform does not provide Python 3, install it with your OS package
manager or from python.org.

## Board Configuration

A board alias names one physical unit: `gea flash --board amoled` resolves
`amoled` to a target, a USB serial and, optionally, an IP. Aliases are
machine-local configuration and never come from a package. The CLI merges two
files, project over home:

| file | holds | written by |
| --- | --- | --- |
| `~/.geastack/boards.json` | every board on this machine (`GEA_HOME` relocates the directory) | `gea boards add --global`, `gea boards set` |
| `<project>/.gea/boards.json` | aliases specific to one application; overrides a home alias of the same name | `create-geastack` (empty), `gea boards add` |

`--boards-config <file>` (or `GEA_BOARDS_CONFIG`) replaces both with exactly
that file. By default `gea boards add` writes to the project config when the
project has one and to the home config otherwise; an existing alias is always
edited where it lives.

```sh
npx gea boards discover                 # what is plugged in: alias, app, IP
npx gea boards add                      # register a board (guided)
npx gea boards list                     # every alias and which file it lives in
npx gea boards set amoled host 192.168.1.100
npx gea boards rename amoled desk-amoled
npx gea boards remove desk-amoled
npx gea doctor
```

Device control is transport-agnostic: `gea devctl brightness [0-100]`,
`gea devctl hbm [on|off]` and `gea devctl vsync [on|off]` answer over USB
(GEADEV verbs) and over WiFi (`POST /display/<knob>`), and each reports the
current value when given none. `devctl` prefers the cable for these when the
board is attached, because an app with no network binding builds firmware
with WiFi switched off while the alias still records an OTA host.

`gea boards discover` sends one `GEADEV PING` to each serial device without
resetting it; a board running gea firmware answers with its app id, its IP
(when it has joined WiFi) and its MAC, and the CLI pairs the reply with an
alias by USB serial. `--save` writes a reported IP into
`transports.ota.host`, which is what `gea ota`, `gea logs` and
`gea screenshot` use over WiFi.

### Entry shapes

Every entry names a `target` (`gea targets list`) and its `adapter`, then the
transports the board offers. The USB serial is the stable identity: on ESP32
boards it is the station MAC, and the CLI resolves it to today's `/dev` port
at call time, so never record a port path.

```json
{
  "amoled": {
    "target": "esp32-s3-touch-amoled-2.06",
    "adapter": "esp32-idf",
    "transports": {
      "usbSerial": { "serial": "80:B5:4E:DA:73:88" },
      "ota": { "host": "192.168.1.100" }
    }
  },
  "rotary": {
    "target": "esp32-s3-elecrow-rotary-2.1",
    "adapter": "esp32-idf",
    "transports": {
      "usbSerial": { "serial": "14:C1:9F:26:65:08", "restartAfterFlash": "manual" }
    }
  },
  "tufty": {
    "target": "rp2350-tufty-2350",
    "adapter": "rp2350-pico",
    "transports": { "usbSerial": { "serial": "fa59949adbb4802f" } }
  },
  "linux": {
    "target": "geaos",
    "adapter": "geaos-linux",
    "transports": {
      "telnet": { "host": "192.168.7.2", "port": 2323 },
      "fastboot": { "serial": "geaos001" }
    }
  },
  "lokmat": {
    "target": "lokmat-applp2max",
    "adapter": "geaos-arm64",
    "transports": {
      "usbSerial": { "serial": "geaos01" },
      "fastboot": { "serial": "0123456789ABCDEF" },
      "mtk": { "workdir": "~/lokmat-root" }
    }
  },
  "my-board": {
    "target": "my-board",
    "targetDefinition": "targets/my-board.json",
    "adapter": "esp32-idf",
    "transports": { "usbSerial": { "serial": "YOUR_BOARD_USB_SERIAL" } }
  }
}
```

- `restartAfterFlash: "manual"` marks a board whose USB-Serial-JTAG port
  re-enters ROM download mode after a flash; the CLI stops and asks for a
  power cycle instead of pulsing the reset lines.
- `targetDefinition` points at a custom target composed by `gea setup` /
  `gea chips`, relative to the file the alias lives in.

### Composed targets

A composed target is a JSON definition that extends a base (`esp32-s3` or
`esp32-p4`, with `mcu` set to `esp32s3` or `esp32p4` to match) and picks its
chips from the `@geastack/chips` catalog (`gea chips list`). Every
role is optional, so the definition describes the hardware that is there:
`display`, `touch`, `power`, `imu`, `audio`, `rtc` and `expander`. Some boards are
shipped composed in `@geastack/targets` and need no definition of your own,
for example `esp32-s3-devkit-n16r8` (a bare module),
`esp32-s3-waveshare-touch-lcd-7`, `esp32-s3-elecrow-crowpanel-advance-7.0` and
`esp32-p4-elecrow-crowpanel-advanced-5.0`.

Two kinds of display are understood. A QSPI controller (`co5300`) takes the
`spiHost` and `cs`/`pclk`/`data0-3`/`reset`/`te` pins. A bare parallel RGB
panel (`rgb_panel`) has no controller: it takes the panel geometry, the pixel
clock and sync timings, and the `de`/`hsync`/`vsync`/`pclk` plus sixteen
`data0-15` pins (blue in 0-4, green in 5-10, red in 11-15). The Waveshare
7-inch board is the reference:

```json
{
  "id": "my-rgb-board",
  "extends": "esp32-s3",
  "adapter": "esp32-idf",
  "mcu": "esp32s3",
  "flashSize": "16MB",
  "psram": { "mode": "octal", "speed": 80 },
  "buses": { "i2c": { "sda": 8, "scl": 9 } },
  "chips": {
    "display": {
      "driver": "rgb_panel", "interface": "rgb",
      "width": 800, "height": 480, "pclkHz": 16000000,
      "hsyncPulseWidth": 4, "hsyncBackPorch": 8, "hsyncFrontPorch": 8,
      "vsyncPulseWidth": 4, "vsyncBackPorch": 8, "vsyncFrontPorch": 8,
      "pclkActiveNeg": true,
      "pins": {
        "de": 5, "hsync": 46, "vsync": 3, "pclk": 7,
        "data0": 14, "data1": 38, "data2": 18, "data3": 17, "data4": 10,
        "data5": 39, "data6": 0, "data7": 45, "data8": 48, "data9": 47, "data10": 21,
        "data11": 1, "data12": 2, "data13": 42, "data14": 41, "data15": 40
      }
    },
    "touch": { "driver": "gt911", "interface": "i2c", "pins": { "interrupt": 4 } },
    "expander": {
      "driver": "ch422g", "interface": "i2c",
      "initialOutputs": 30,
      "outputs": { "touchReset": 1, "backlight": 2, "displayReset": 3 }
    }
  }
}
```

The `expander` role is for boards that route slow control lines through an
I2C I/O expander instead of GPIOs. `outputs` names the expander pin that
carries each line; a display with no `pins.backlight` lights up through
`outputs.backlight`, and a touch controller with no `pins.reset` is reset
through `outputs.touchReset`. `initialOutputs` is the level mask latched at
boot. `ch422g`, `tca9554` and `pca9557` (TCA9554's register protocol at
0x18-0x1f) are understood.

The `rtc` role (`bm8563`) is a battery-backed real-time clock on the I2C bus.
The system clock is restored from it at boot unless it reports a power loss,
and every wall-clock change made through the clock surface (the companion's
SETTIME, an app setting the time) is written back to it.

`audio` is either a codec (`es8311`, configured over I2C, with `mclk`/`bclk`/
`ws`/`dout`/`din`) or a bare I2S amplifier (`ns4168`) that takes `bclk`/`ws`/
`dout`, an optional separate I2S MEMS microphone on `micBclk`/`micWs`/`micDin`,
and optional `expander.shutdown` / `expander.mute` lines (high = off). The
amplifier's binding is compiled only into apps that use audio. A codec whose
control lines are not on the board's I2C bus names its own with `i2c`
(`sda`/`scl`). `mclkUnused: true` holds a routed MCLK pin low and clocks the
codec from BCLK. `micGainDb` (0-42) is the microphone's default gain.

`power` is a gauge or charger chip on I2C, or `adc_battery` (`interface: "adc"`),
which reads the battery through a divider on `pins.sense`. `dividerMilli` is
the battery voltage over the pin's, times 1000. This binding is for the
ESP32-S31.

`storage.microSD` is `sdmmc-1bit` (`clk`/`cmd`/`data0`) or `spi` (`sck`/`mosi`/
`miso`, and `cs` unless the slot ties chip select active). The `esp32-s31` base
also takes `sdmmc-4bit`, with `data1`-`data3`.

`usb.device: "high-speed"` says the ESP32-S31's high-speed USB device port is
wired to a connector. An app shares the memory card there with `UsbDrive`.

`controls.launcherButton.sharedWs2812` says WS2812 LEDs hang on the button's
pin: `true` for one LED on a line with its own pull-up, or
`{ "count": 12, "drive": "push-pull" }` for a chain. Apps set them through
`Led`. The line goes back to being an input after each frame, so the button
still reads.

`controls.knob` (`kind: "detent-switches"`, `clockwise`/`counterClockwise`) is a
knob that closes one of two switches per detent. Its steps arrive as rotary
events.

When a board multiplexes two peripherals onto the same GPIOs through a
hardware switch the firmware does not drive, `pinSharing` lists the roles that
may coincide, e.g. `[["audio", "microSD"]]`; every other pin must still belong
to one role. The CrowPanel Advance 7.0 definition uses all of these.

#### A board's own code: `extension`

A board with hardware no chip binding covers (a power rail the firmware has to
open, storage that is not a memory card, a camera module, a console on another
port) keeps the shared base and adds its own code. `extension` names a folder
beside the definition, and the `esp32-s31` base builds what is in it with the
board. Everything in the folder is optional:

- `board.cmake` is included by the base's main component just before it
  registers. The base's sources, required components and compile definitions
  are CMake lists by then (`GEA_S31_BOARD_SOURCES`, `GEA_S31_STORAGE_SOURCES`,
  `GEA_S31_CAMERA_SOURCES`, `GEA_S31_APP_MAIN_SOURCES`,
  `GEA_S31_BOARD_REQUIRES`, `GEA_S31_BOARD_DEFINITIONS`,
  `GEA_S31_BASE_DEFINITIONS`, ...), so the board appends to them, removes an
  entry or replaces a list: its own battery driver in place of the absent one,
  its own storage in place of the memory card. A
  `gea_board_extension_finish(<library>)` function it defines runs after
  registration, for link options and other `target_*` commands.
- `include/` is on the include path, and `include/board_extension.h` is
  included at the end of the generated `board.h`, so the board's own pins sit
  in the same `gea::platform::board` namespace.
- `sdkconfig.defaults` is read after the base's: where both set an option, the
  board's value stands.
- `gea-dependencies.json` lists SDK components in the base's format. `always`
  in `when` selects one for every app, and an entry with the base's name
  replaces it.

A definition may also carry `manualBoot` and `usbAppUpdate`, for a board whose
USB port cannot reset the chip into its ROM loader. `chips.touch.variant`,
`chips.imu.address`, `chips.audio.address` and
`chips.display.devicePixelRatio` cover a part that differs only in protocol,
strapping or pixel density. The ESP-Mosaico
(`targets/esp32-s31/espressif/mosaico.json` and the `mosaico` folder beside it)
is the reference.

#### The `esp32-p4` base

A P4 definition takes the same roles, with GPIOs up to 54. The base is the
Waveshare ESP32-P4 7-inch project (`esp32-p4-waveshare-touch-lcd-7`), as
`esp32-s3-touch-amoled-2.06` is for `esp32-s3`; everything the definition
names replaces that board's own chips, console, camera sensor and wireless
wiring. Its sdkconfig and partition table are laid out for the Waveshare's
32MB flash at DIO 40MHz, so a board with other flash sets `flashSize`,
`flashMode`, `flashFreq` and its own `partitions`. A revision 1 board whose core
supply cannot hold 360 MHz sets `cpuFreq: 320`; firmware for it cannot use
dynamic frequency scaling or light sleep.

Its display is a parallel RGB panel scanned straight out of the P4's
in-package PSRAM by the LCD driver, through only a small FIFO: a PSRAM stall
of a few microseconds underruns it and the picture creeps right. Run flash the
way the vendor's own firmware does; the CrowPanel Advanced 5.0 underran every
few seconds at DIO 40MHz and never at its vendor's QIO 80MHz. Use
`scanFramebuffers: 3` so the renderer draws straight into a buffer not being
scanned (one buffer adds a PSRAM-to-PSRAM copy of every changed region; with
two, each swap can wait up to a frame for the panel to let go of the old
front). Scroll copies and full-width patches between the buffers go through
the AXI-GDMA, about three times faster than the CPU. Keep the L2 cache's
64-byte lines: 128-byte lines speed CPU copies up but stall PSRAM long enough
for the panel to underrun at 60Hz. Leave `restartInVsync` off; the driver
restarts the DMA itself at the next VSYNC if it ever falls behind. `psram` is
not configurable (the base sets it up). `pclkIdleHigh: true` idles the pixel
clock high between lines, which some panels need. Two sections exist only on
this base:

- `wireless`: the WiFi/BLE coprocessor (an ESP32-C6, say) on SDIO through
  esp_hosted: `slot`, `busWidth` (1 or 4), `clockKhz`, `resetActiveHigh`, and
  `pins` `clk`/`cmd`/`d0`-`d3`/`reset`.
- `camera`: a MIPI-CSI sensor: `sensor` (the esp_cam_sensor name, e.g.
  `sc2336`), `mode` (its Kconfig mode, e.g. `MIPI_RAW8_1024x600_30FPS`),
  `width`/`height`, `rotation` (degrees counter-clockwise), the `sccb` bus's
  `sda`/`scl`, and a `reset` that is a GPIO (`pin`) or an expander line
  (`expander`).

The CrowPanel Advanced 5.0 definition is the reference.

## Common Verification Flow

After installing tools:

```sh
npx gea doctor
npx gea inspect
npx gea dev
npx gea build --target web
npx gea setup
npx gea build --board amoled --dry-run
npx gea flash --board amoled --monitor
```

Use `--dry-run` first when checking command routing. Remove it when the target
toolchain and board config are ready.

## Useful References

- ESP-IDF Programming Guide: https://docs.espressif.com/projects/esp-idf/
- Emscripten SDK downloads: https://emscripten.org/docs/getting_started/downloads.html
- Node.js downloads: https://nodejs.org/en/download
- Xcode resources: https://developer.apple.com/xcode/resources/
