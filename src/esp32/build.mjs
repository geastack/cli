import { debugFps } from '../debug-fps.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appForNativeDebugger, normalizePsramMode, resolveBuildConfig, writeBuildConfig } from '../build-config.mjs'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'

import { resolveInstalledPackageDir } from '../context.mjs'
import { geastackHome } from '../boards/config.mjs'
import { customTargetExtension, loadChipCatalogFromDir, writeCustomTarget } from '../boards/custom-target.mjs'
import { resolveButtons, writeButtonsHeader } from '../boards/buttons.mjs'
import { CliError, ExitCode } from '../errors.mjs'
import { appCmakeMeta, appCmakeLdFragments, appTargetConfig, appTargetPaths, findAppById } from '../manifest.mjs'
import { quietSteps, runQuiet } from '../run.mjs'
import { resolveAppCapabilities, withBoardPeripherals, withRendererFeatureDefines } from './capabilities.mjs'
import { bindManagedComponents, prepareCapabilityDependencies } from './dependencies.mjs'
import { activateEspIdf, espIdfVersion, idfPyCommand } from './idf-env.mjs'
import { espIdfVersionForTarget } from './idf-version.mjs'
import { Sdkconfig, prepareBuildLocalSdkconfig } from './sdkconfig.mjs'
import { writePartitionTable } from './partitions-from-manifest.mjs'
import { listAppSources } from './source-set.mjs'
import { writeFlashPlan } from './partitions.mjs'
import { generateWifiConfig } from './wifi-config.mjs'
import { hint, warn } from '../report.mjs'
import { dependencyGeatscPlugins } from '../geatsc-plugins.mjs'
import { onPath } from '../toolchain.mjs'

// The ESP-IDF build. Everything the old bash board script decided about a
// build lives here: where the build directory is, what the app-local
// sdkconfig must say, which capabilities the firmware links, and when a
// reconfigure is actually needed.

import { applyClocks, verifyClocks } from './overclock.mjs'
function fail(message, code) {
  throw Object.assign(new CliError('ERROR: ' + message), { exitCode: code })
}
function safePathFragment(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, '_')
}

export function esp32BuildDir(ctx, selection, appId, env = ctx.env || process.env) {
  if (!appId) return path.join(ctx.buildRoot, selection.target, 'default')
  let key = safePathFragment(appId)
  const variant = env.GEA_IDF_BUILD_VARIANT || ''
  if (variant) {
    if (!/^[A-Za-z0-9._-]+$/.test(variant)) {
      fail("GEA_IDF_BUILD_VARIANT may contain only letters, digits, '.', '_' and '-'.", ExitCode.usage)
    }
    key = `${key}__variant-${variant}`
  }
  return path.join(ctx.buildRoot, selection.target, 'app-builds', key)
}

// Where CMake actually builds. Windows' toolchain still lives under MAX_PATH
// (260 characters): GCC cannot open the dependency file of an object nested
// a few components deep (esp-idf/mbedtls/.../tfpsacrypto.dir/...) once the
// build directory is an app's .gea/build/<target>/app-builds/<app>, which
// is already over 100 characters. So on Windows CMake builds in a short
// directory under the CLI's home (~\.geastack\build), named by a hash of the
// build directory it stands in for -- the same one on every rebuild, so
// builds stay incremental -- and the build directory is a junction to it
// (see linkEsp32BinaryDir), which keeps the firmware, logs and everything the
// flash, monitor and debugger steps read where they always were. A build
// root chosen with GEA_PROJECT_BUILD_ROOT is used as it is: whoever set it
// has already decided where builds live (and how long that path is). Other
// hosts always build in place.
export function esp32BinaryDir(buildDir, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || env.GEA_PROJECT_BUILD_ROOT) return buildDir
  return path.win32.join(esp32ShortBuildRoot(env), createHash('sha256').update(windowsPathKey(buildDir)).digest('hex').slice(0, 16))
}

// Not under %LOCALAPPDATA%: a packaged (MSIX) app's writes there are
// redirected into its own private LocalCache, which both lengthens the path
// again and leaves the junction dangling for every process outside the
// package. The user profile itself is not redirected.
function esp32ShortBuildRoot(env) {
  return path.win32.join(geastackHome(env), 'build')
}

// Windows paths compare without regard to case or separator spelling.
function windowsPathKey(file) {
  return path.win32.resolve(file).toLowerCase()
}

function linkTarget(file) {
  try {
    return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null
  } catch {
    return null
  }
}

function traversable(link) {
  try {
    readdirSync(link)
    return true
  } catch {
    return false
  }
}

// Makes buildDir a junction to binaryDir. An existing link to it is kept, so
// the build is incremental. Anything else at buildDir -- a build from before
// builds moved, or a link to another directory -- is replaced; its CMake
// cache names a different binary directory, so it could not be reused. When
// buildDir is missing (deleted to force a clean build), binaryDir starts
// empty as well, so deleting the build directory still means a clean build.
//
// A link to the right directory that this process cannot follow is made again,
// keeping what it points at. Windows marks a junction made by a sandboxed or
// lower-integrity process as an untrusted mount point, and refuses to traverse
// it from any other (ERROR_UNTRUSTED_MOUNT_POINT, which Node reports as
// UNKNOWN): a build first run from such a shell left a link every later build
// failed on, at its first write through it.
export function linkEsp32BinaryDir(buildDir, binaryDir, log = () => {}) {
  if (binaryDir === buildDir) return
  const current = linkTarget(buildDir)
  if (current !== null && windowsPathKey(current) === windowsPathKey(binaryDir) && existsSync(binaryDir)) {
    if (traversable(buildDir)) return
    log(`Re-creating ${buildDir}: this process cannot follow the link there`)
    unlinkSync(buildDir)
    symlinkSync(binaryDir, buildDir, 'junction')
    return
  }
  if (current !== null) {
    unlinkSync(buildDir)
  } else if (existsSync(buildDir)) {
    log(`Replacing ${buildDir} with a link to ${binaryDir}`)
    rmSync(buildDir, { recursive: true, force: true })
  }
  rmSync(binaryDir, { recursive: true, force: true })
  mkdirSync(binaryDir, { recursive: true })
  mkdirSync(path.dirname(buildDir), { recursive: true })
  symlinkSync(binaryDir, buildDir, 'junction')
}

// The short directories the build directories under `dir` link to. Only
// links into the CLI's own short root count; a link a user made elsewhere is
// never followed into.
function linkedBinaryDirs(dir, env) {
  const root = windowsPathKey(esp32ShortBuildRoot(env)) + path.win32.sep
  const candidates = [dir, path.join(dir, 'default')]
  const appBuilds = path.join(dir, 'app-builds')
  if (existsSync(appBuilds) && !linkTarget(appBuilds)) {
    for (const entry of readdirSync(appBuilds)) candidates.push(path.join(appBuilds, entry))
  }
  return candidates.map(linkTarget).filter((target) => target !== null && windowsPathKey(target).startsWith(root))
}

export function buildImages(buildDir) {
  return {
    app: path.join(buildDir, 'gea_embedded.bin'),
    bootloader: path.join(buildDir, 'bootloader', 'bootloader.bin'),
    partitionTable: path.join(buildDir, 'partition_table', 'partition-table.bin'),
    otaData: path.join(buildDir, 'ota_data_initial.bin')
  }
}

export function requireEspIdf(env, log, selection = null) {
  const defaultVersion = espIdfVersionForTarget(selection)
  let idf
  try {
    idf = activateEspIdf({ env, log: (message = "") => log(message), defaultVersion })
  } catch (error) {
    fail((error instanceof Error ? error.message : String(error)), ExitCode.missingDependency)
  }
  if (!idf) {
    fail(
      `ESP-IDF ${defaultVersion} was not found${selection?.target ? ` for target '${selection.target}'` : ''}. Install it under ~/esp32/esp-idf-v${defaultVersion} and run its install.sh (install.bat on Windows), or point IDF_PATH at an installation of that version.`,
      ExitCode.missingDependency
    )
  }
  return idf
}

// The per-app sdkconfig policy: development logging, the board's stack
// sizes, the S3 instruction cache and the BLE host exactly as the app needs.
export function applySdkconfigPolicy(sdkconfig, { selection, app, capabilities, bleOta, partitionCsv, boardConsole, boardPsram, boardRgbPanel, boardWireless = null, boardCamera = null, boardCache = null, boardChipRevision = 0, geappHost = false }) {
  const set = (key, value) => sdkconfig.set(key, value)
  const unset = (key) => sdkconfig.unset(key)
  // A board value the app's own defaults may replace. Every value this policy
  // writes lands in the generated sdkconfig, which outranks every defaults file
  // (IDF's "Defaults policy: sdkconfig") -- so a board value written here does
  // not merely win a tie, it silently overrules what the app asked for, and no
  // edit to the app's defaults can ever take effect. The app is the more
  // specific declaration, so it wins.
  const board = (key, value) => sdkconfig.set(key, sdkconfig.appDefaultValue(key) || value)

  // Sites whose chain ends in a root cross-signed by an older one (Google
  // Trust Services under GlobalSign Root CA) verify only with this on.
  set('CONFIG_MBEDTLS_CERTIFICATE_BUNDLE_CROSS_SIGNED_VERIFY', 'y')

  // An app that declares its own partitions replaces the board's table. The
  // path is absolute because a generated table lives in the build directory,
  // not beside the target's own CMakeLists.
  if (partitionCsv) {
    unset('CONFIG_PARTITION_TABLE_SINGLE_APP')
    unset('CONFIG_PARTITION_TABLE_SINGLE_APP_LARGE')
    unset('CONFIG_PARTITION_TABLE_TWO_OTA')
    set('CONFIG_PARTITION_TABLE_CUSTOM', 'y')
    // sdkconfig is read by Kconfig and CMake, both of which treat a backslash
    // as an escape; a Windows path loses every separator on the way through.
    set('CONFIG_PARTITION_TABLE_CUSTOM_FILENAME', `"${cmakeValue(partitionCsv)}"`)
  }

  // Home takes back every heap block a program leaves behind. It learns of a
  // program's frees through the heap's free hook (esp_heap_trace_free_hook,
  // geapp_loader.cpp); without CONFIG_HEAP_USE_HOOKS the loader compiles its
  // block tracking out and every block a program leaks stays leaked.
  if (geappHost) set('CONFIG_HEAP_USE_HOOKS', 'y')
  // A program that never yields must be caught: Home names it after the reset
  // ("stopped responding"). Without the panic the task watchdog only logs and
  // the device stays hung (seen on the S3 AMOLED, whose defaults leave it off).
  if (geappHost) set('CONFIG_ESP_TASK_WDT_PANIC', 'y')
  // Apps are written to storage while device control reads the upload from
  // the console. Where that storage is the boot flash (the P4 3.5's `apps`
  // partition), every write disables the cache, and a UART ISR outside IRAM
  // cannot run: the 128-byte FIFO overflows in ~1.4 ms at 921600 baud and the
  // upload stalls short. In IRAM the ISR keeps draining into the driver's ring.
  if (geappHost && boardConsole?.transport !== 'usb-serial-jtag') set('CONFIG_UART_ISR_IN_IRAM', 'y')

  // The console transport follows the board's wiring. A module reached over a
  // USB-UART bridge cannot use the base's native USB-Serial/JTAG console: the
  // firmware would run correctly and log into a port nobody is connected to,
  // which is indistinguishable from a board that never booted.
  if (boardConsole) {
    // A base's own console choice goes with it: the esp32-p4 base (the Waveshare
    // 7-inch project) runs a CUSTOM UART at 921600 with the USB-Serial/JTAG as a
    // secondary console, none of which a composed board's wiring has.
    for (const key of ['CONFIG_ESP_CONSOLE_UART_DEFAULT', 'CONFIG_ESP_CONSOLE_UART_CUSTOM', 'CONFIG_ESP_CONSOLE_UART_CUSTOM_NUM_0', 'CONFIG_ESP_CONSOLE_UART_CUSTOM_NUM_1', 'CONFIG_ESP_CONSOLE_UART_TX_GPIO', 'CONFIG_ESP_CONSOLE_UART_RX_GPIO', 'CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG', 'CONFIG_ESP_CONSOLE_USB_CDC', 'CONFIG_ESP_CONSOLE_NONE', 'CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG']) {
      unset(key)
    }
    board('CONFIG_ESP_CONSOLE_SECONDARY_NONE', 'y')
    if (boardConsole.transport === 'uart') {
      board('CONFIG_ESP_CONSOLE_UART_DEFAULT', 'y')
      board('CONFIG_ESP_CONSOLE_UART', 'y')
      board('CONFIG_ESP_CONSOLE_UART_NUM', String(boardConsole.uart))
      board('CONFIG_ESP_CONSOLE_UART_BAUDRATE', String(boardConsole.baud || 115200))
    } else if (boardConsole.transport === 'usb-serial-jtag') {
      board('CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG', 'y')
      board('CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG_ENABLED', 'y')
      board('CONFIG_ESP_CONSOLE_UART_NUM', '-1')
    } else {
      board('CONFIG_ESP_CONSOLE_NONE', 'y')
      board('CONFIG_ESP_CONSOLE_UART_NUM', '-1')
    }
  }

  // PSRAM wiring follows the board. Inheriting a base's octal mode onto a
  // quad-wired module does not fail the build or the boot: it brings PSRAM up
  // wrong, and the damage shows as corruption under load far from here.
  if (boardPsram) {
    if (boardPsram.mode === 'in-package') {
      // The P4 base sets its in-package PSRAM up; only XIP is the board's.
    } else if (boardPsram.mode === 'none') {
      unset('CONFIG_SPIRAM')
      unset('CONFIG_SPIRAM_MODE_OCT')
      unset('CONFIG_SPIRAM_MODE_QUAD')
    } else {
      board('CONFIG_SPIRAM', 'y')
      if (boardPsram.mode === 'octal') {
        unset('CONFIG_SPIRAM_MODE_QUAD')
        board('CONFIG_SPIRAM_MODE_OCT', 'y')
      } else {
        unset('CONFIG_SPIRAM_MODE_OCT')
        board('CONFIG_SPIRAM_MODE_QUAD', 'y')
      }
      if (boardPsram.speed) {
        for (const mhz of [40, 80, 120]) {
          if (mhz !== boardPsram.speed) unset(`CONFIG_SPIRAM_SPEED_${mhz}M`)
        }
        board(`CONFIG_SPIRAM_SPEED_${boardPsram.speed}M`, 'y')
        board('CONFIG_SPIRAM_SPEED', String(boardPsram.speed))
        // Octal PSRAM at 120MHz is gated behind ESP-IDF's experimental
        // features. Its live re-tuning from the temperature sensor is left
        // off: it aborts at boot on any flash model Espressif has not listed.
        if (boardPsram.speed === 120 && boardPsram.mode === 'octal') board('CONFIG_IDF_EXPERIMENTAL_FEATURES', 'y')
        unset('CONFIG_SPIRAM_TIMING_TUNING_POINT_VIA_TEMPERATURE_SENSOR')
      }
    }
    if (boardPsram.mode !== 'none' && boardPsram.xip) {
      board('CONFIG_SPIRAM_XIP_FROM_PSRAM', 'y')
      board('CONFIG_SPIRAM_FETCH_INSTRUCTIONS', 'y')
      board('CONFIG_SPIRAM_RODATA', 'y')
    }
  }

  if (boardCache?.l2SizeKb) {
    for (const kb of [128, 256, 512]) if (kb !== boardCache.l2SizeKb) unset(`CONFIG_CACHE_L2_CACHE_${kb}KB`)
    board(`CONFIG_CACHE_L2_CACHE_${boardCache.l2SizeKb}KB`, 'y')
  }
  if (boardCache?.l2LineBytes) {
    for (const bytes of [64, 128]) if (bytes !== boardCache.l2LineBytes) unset(`CONFIG_CACHE_L2_CACHE_LINE_${bytes}B`)
    board(`CONFIG_CACHE_L2_CACHE_LINE_${boardCache.l2LineBytes}B`, 'y')
  }

  // A P4's hosted WiFi/BLE coprocessor: esp_hosted takes its SDIO bus and the
  // coprocessor's reset line from these, so they are the board's wiring.
  if (boardWireless?.stack === 'esp-extconn') {
    // The host runs the WiFi stack itself (the esp32_host libraries) and
    // esp-extconn moves frames to the coprocessor; esp_wifi_remote and
    // esp_hosted step aside. Host WiFi is an experimental IDF feature.
    board('CONFIG_IDF_EXPERIMENTAL_FEATURES', 'y')
    board('CONFIG_ESP_HOST_WIFI_ENABLED', 'y')
    board('CONFIG_ESP_WIFI_CONTROLLER_TARGET', `"${boardWireless.coprocessor}"`)
    unset('CONFIG_ESP_WIFI_REMOTE_ENABLED')
    unset('CONFIG_ESP_HOSTED_ENABLED')
    board('CONFIG_ESP_EXT_CONN_ENABLE', 'y')
    board('CONFIG_ESP_EXT_CONN_WIFI_ENABLE', 'y')
    unset('CONFIG_ESP_EXT_CONN_BT_ENABLE')
    board('CONFIG_ESP_EXT_CONN_VIA_SDIO', 'y')
    board('CONFIG_ESP_EXT_CONN_SLAVE_ENABLE_PIN', String(boardWireless.pins.enable))
    board('CONFIG_ESP_EXT_CONN_SLAVE_ENABLE_LVL', boardWireless.enableActiveHigh ? '1' : '0')
    board('CONFIG_ESP_EXT_CONN_SLAVE_BOOT_PIN', String(boardWireless.pins.boot))
    board('CONFIG_ESP_EXT_CONN_SDIO_SLOT', String(boardWireless.slot))
    for (const key of ['clk', 'cmd', 'd0', 'd1', 'd2', 'd3']) {
      board(`CONFIG_ESP_EXT_CONN_SDIO_${key.toUpperCase()}_PIN`, String(boardWireless.pins[key]))
    }
    // Waveshare's figure: the receive task overflows the 3 KB default.
    board('CONFIG_ESP_EXT_CONN_RECV_TASK_STACK', '4096')
  } else if (boardWireless) {
    for (const slot of [0, 1]) if (slot !== boardWireless.slot) unset(`CONFIG_ESP_HOSTED_SDIO_SLOT_${slot}`)
    board(`CONFIG_ESP_HOSTED_SDIO_SLOT_${boardWireless.slot}`, 'y')
    if (boardWireless.busWidth === 4) {
      unset('CONFIG_ESP_HOSTED_SDIO_1_BIT_BUS')
      board('CONFIG_ESP_HOSTED_SDIO_4_BIT_BUS', 'y')
    } else {
      unset('CONFIG_ESP_HOSTED_SDIO_4_BIT_BUS')
      board('CONFIG_ESP_HOSTED_SDIO_1_BIT_BUS', 'y')
    }
    board('CONFIG_ESP_HOSTED_SDIO_CLOCK_FREQ_KHZ', String(boardWireless.clockKhz))
    if (boardWireless.resetActiveHigh) {
      unset('CONFIG_ESP_HOSTED_SDIO_RESET_ACTIVE_LOW')
      board('CONFIG_ESP_HOSTED_SDIO_RESET_ACTIVE_HIGH', 'y')
    } else {
      unset('CONFIG_ESP_HOSTED_SDIO_RESET_ACTIVE_HIGH')
      board('CONFIG_ESP_HOSTED_SDIO_RESET_ACTIVE_LOW', 'y')
    }
    board('CONFIG_ESP_HOSTED_SDIO_GPIO_RESET_SLAVE', String(boardWireless.pins.reset))
    // esp_hosted's settable pins are the per-slot PRIV symbols; the plain
    // CONFIG_ESP_HOSTED_SDIO_PIN_* are derived from them and a value written
    // there is recomputed away. D1 is the interrupt line in 1-bit mode too.
    const slot = `SLOT_${boardWireless.slot}`
    const bus = boardWireless.busWidth === 4 ? '4BIT_BUS' : '1BIT_BUS'
    const pins = {
      [`CMD_${slot}`]: 'cmd',
      [`CLK_${slot}`]: 'clk',
      [`D0_${slot}`]: 'd0',
      [`D1_${bus}_${slot}`]: 'd1',
      ...(boardWireless.busWidth === 4 ? { [`D2_${bus}_${slot}`]: 'd2', [`D3_${bus}_${slot}`]: 'd3' } : {})
    }
    for (const [name, key] of Object.entries(pins)) {
      if ((boardWireless.pins[key] ?? -1) >= 0) board(`CONFIG_ESP_HOSTED_PRIV_SDIO_PIN_${name}`, String(boardWireless.pins[key]))
    }
  }

  // A P4's MIPI-CSI camera: the esp_cam_sensor driver and the mode it streams.
  if (boardCamera) {
    const sensor = boardCamera.sensor.toUpperCase()
    // Only the board's sensor: the esp32-p4 base enables the Waveshare board's
    // OV5647, and esp_video would probe it too.
    for (const line of `${sdkconfig.defaults}\n${sdkconfig.text}`.split('\n')) {
      const other = /^(CONFIG_CAMERA_([A-Z0-9]+))=y$/.exec(line)
      if (other && other[2] !== sensor && other[2] !== 'XCLK') unset(other[1])
    }
    board('CONFIG_IDF_EXPERIMENTAL_FEATURES', 'y')
    board(`CONFIG_CAMERA_${sensor}`, 'y')
    board(`CONFIG_CAMERA_${sensor}_AUTO_DETECT_MIPI_INTERFACE_SENSOR`, 'y')
    if (boardCamera.mode) {
      // The mode is a choice: clear the one already selected (the sensor's
      // default, or a previous board's) so the two cannot both stand.
      const prefix = `CONFIG_CAMERA_${sensor}_${boardCamera.mode.split('_')[0]}_`
      for (const line of sdkconfig.text.split('\n')) {
        const key = line.endsWith('=y') ? line.slice(0, -2) : ''
        if (key.startsWith(prefix) && !key.includes('_IF_FORMAT_') && key !== `CONFIG_CAMERA_${sensor}_${boardCamera.mode}`) unset(key)
      }
      board(`CONFIG_CAMERA_${sensor}_${boardCamera.mode}`, 'y')
    }
  }

  // A bare RGB panel is scanned out of PSRAM through bounce buffers refilled
  // by the LCD interrupt. Its code must sit in IRAM: otherwise it is fetched
  // over the same PSRAM bus rendering saturates (always so with XIP from
  // PSRAM), the refill misses its slot, the FIFO underruns and every later
  // line lands shifted -- the picture shreds on each repaint and stays slid.
  // Restarting the transfer at each VSYNC puts a slipped frame back. In that
  // mode the driver never resets the EOF count it picks each refill's buffer
  // from, so one lost EOF would leave every refill a buffer out of step with
  // the DMA (thin lines at each band's head); rgb_panel.cpp's refill reads the
  // buffer and band from the DMA itself instead. A board whose display says
  // `restartInVsync: false` skips the restart: it runs in the VSYNC interrupt,
  // which waits out a refill in progress, and once that pushes it past the
  // vertical blanking the restarted frame lands shifted sideways.
  if (boardRgbPanel) {
    board('CONFIG_LCD_RGB_ISR_IRAM_SAFE', 'y')
    if (boardRgbPanel.restartInVsync) board('CONFIG_LCD_RGB_RESTART_IN_VSYNC', 'y')
    else unset('CONFIG_LCD_RGB_RESTART_IN_VSYNC')
  }

  // The P4's silicon revision: ESP-IDF builds for revisions below 3.0 or for
  // 3.0 and later, and the bootloader of one refuses the other chip. The
  // esp32-p4 base selects the v1.x boards; a v3 board says so in its JSON.
  if (boardChipRevision === 3) {
    for (const key of ['CONFIG_ESP32P4_SELECTS_REV_LESS_V3', 'CONFIG_ESP32P4_REV_MIN_0', 'CONFIG_ESP32P4_REV_MIN_1', 'CONFIG_ESP32P4_REV_MIN_100', 'CONFIG_ESP32P4_REV_MIN_301']) unset(key)
    board('CONFIG_ESP32P4_REV_MIN_300', 'y')
  } else if (boardChipRevision === 1) {
    for (const key of ['CONFIG_ESP32P4_REV_MIN_300', 'CONFIG_ESP32P4_REV_MIN_301']) unset(key)
    board('CONFIG_ESP32P4_SELECTS_REV_LESS_V3', 'y')
    board('CONFIG_ESP32P4_REV_MIN_100', 'y')
  }

  // Flash size follows the board, not the base target it extends: a composed
  // board declares its own, and without this a 16MB module would inherit its
  // base's 32MB and build a bootloader that maps flash it does not have.
  // Written through `board()` so an app may still overrule it.
  const flashSizeMb = /^(\d+)MB$/i.exec(selection.flashSize || '')?.[1]
  if (flashSizeMb) {
    for (const size of ['2', '4', '8', '16', '32', '64', '128']) {
      if (size !== flashSizeMb) unset(`CONFIG_ESPTOOLPY_FLASHSIZE_${size}MB`)
    }
    board(`CONFIG_ESPTOOLPY_FLASHSIZE_${flashSizeMb}MB`, 'y')
    board('CONFIG_ESPTOOLPY_FLASHSIZE', `"${flashSizeMb}MB"`)
  }

  // Flash mode follows the board's module too. Only the choice is written:
  // ESP-IDF derives CONFIG_ESPTOOLPY_FLASHMODE from it (QIO images still carry
  // DIO in their header; the bootloader switches the chip to QIO itself).
  const flashMode = (selection.flashMode || '').toUpperCase()
  if (flashMode) {
    for (const mode of ['QIO', 'QOUT', 'DIO', 'DOUT']) {
      if (mode !== flashMode) unset(`CONFIG_ESPTOOLPY_FLASHMODE_${mode}`)
    }
    board(`CONFIG_ESPTOOLPY_FLASHMODE_${flashMode}`, 'y')
  }

  // Flash and PSRAM share the MSPI core clock, so the flash clock must divide
  // the one PSRAM runs from: octal PSRAM at 120MHz needs a 240MHz core, which
  // 80MHz quad flash cannot share (ESP-IDF has no tuning table for it).
  const flashFreq = (app ? Number(appTargetConfig(app, 'esp32', selection.target).flashFreq) : 0) || Number(selection.flashFreq) || 0
  if (flashFreq) {
    for (const mhz of [20, 26, 40, 80, 120]) {
      if (mhz !== flashFreq) unset(`CONFIG_ESPTOOLPY_FLASHFREQ_${mhz}M`)
    }
    board(`CONFIG_ESPTOOLPY_FLASHFREQ_${flashFreq}M`, 'y')
  }

  // These four are all internal-DRAM decisions, which is the memory an app's
  // own DMA buffers and real-time arenas come from: the two task stacks are
  // allocated from it, and the two PSRAM settings decide how much of the rest
  // stays available. An app that sizes them itself knows its own budget better
  // than the board does.
  board('CONFIG_ESP_MAIN_TASK_STACK_SIZE', String(selection.mainTaskStackSize || 32768))
  board('CONFIG_ESP_IPC_TASK_STACK_SIZE', String(selection.ipcTaskStackSize || 16384))
  board('CONFIG_SPIRAM_ALLOW_BSS_SEG_EXTERNAL_MEMORY', 'y')
  // A board may keep small allocations internal (ESP-IDF's own default is
  // 16 KB, with 32 KB reserved): on the CrowPanel 5.0 every vector and display
  // list in PSRAM put both P4 cores on the PSRAM bus at once, and a gea3d
  // frame build ran ~2x slower while the other core rasterized.
  board('CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL', String(selection.psramMallocAlwaysInternal || 0))
  if (selection.psramMallocReserveInternal !== '' && selection.psramMallocReserveInternal !== undefined) board('CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL', String(selection.psramMallocReserveInternal))

  // The S3's default 16 KB instruction cache is too small for a frame's code
  // working set; 32 KB cut a whole frame ~35% for 16 KB of internal SRAM.
  // Cache config lives in the generated (sticky) sdkconfig, so defaults alone
  // would never reach an existing build directory -- which is exactly why an
  // app that asks for the 16 KB cache in its own defaults has to be honoured
  // here rather than silently overruled. The 32 KB cache claims SRAM0's
  // IRAM-only region, so the whole of .iram0.text moves into DIRAM and is
  // mirrored there as .dram0.dummy: 16 KB off the internal heap. An app whose
  // own arenas need that SRAM more than it needs frame time has no other way
  // to buy it back.
  if ((selection.idfTarget || 'esp32s3') === 'esp32s3') {
    if (sdkconfig.appDefaultIsSet('CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB')) {
      unset('CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB')
      set('CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB', 'y')
    } else {
      unset('CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB')
      set('CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB', 'y')
    }

    // The data cache is what a PSRAM framebuffer is read and written through.
    // This board's is 410x502x2 = 411 KB in octal PSRAM, so every rasterized
    // pixel and every flush read is a cache transaction; IDF's default 32 KB
    // with a 32-byte line spends two transactions on every 64-byte burst the
    // PSRAM controller would have served in one. 64 KB / 64 B matches the
    // controller's burst and holds more of a scanline's working set. The cost
    // is 32 KB of internal SRAM off the heap, and like the instruction cache
    // it lives in the generated (sticky) sdkconfig, so defaults alone would
    // never reach an existing build directory -- which is why an app that asks
    // for a smaller cache or line in its own defaults is honoured rather than
    // silently overruled.
    // IDF's two RGB bounce buffers stay allocated when Wi-Fi starts.
    // On the WB-B, with BLE active, the 64 KB cache left only 27 KB for
    // radio bring-up. Reclaim 32 KB while keeping the 64-byte cache line.
    const use32Kb = sdkconfig.appDefaultIsSet('CONFIG_ESP32S3_DATA_CACHE_32KB') ||
      (boardRgbPanel?.driverBounce && capabilities.network && !sdkconfig.appDefaultIsSet('CONFIG_ESP32S3_DATA_CACHE_64KB'))
    if (sdkconfig.appDefaultIsSet('CONFIG_ESP32S3_DATA_CACHE_16KB')) {
      unset('CONFIG_ESP32S3_DATA_CACHE_32KB')
      unset('CONFIG_ESP32S3_DATA_CACHE_64KB')
      set('CONFIG_ESP32S3_DATA_CACHE_16KB', 'y')
    } else if (use32Kb) {
      unset('CONFIG_ESP32S3_DATA_CACHE_16KB')
      unset('CONFIG_ESP32S3_DATA_CACHE_64KB')
      set('CONFIG_ESP32S3_DATA_CACHE_32KB', 'y')
    } else {
      unset('CONFIG_ESP32S3_DATA_CACHE_16KB')
      unset('CONFIG_ESP32S3_DATA_CACHE_32KB')
      set('CONFIG_ESP32S3_DATA_CACHE_64KB', 'y')
    }
    // A 64-byte line needs a 32 KB or 64 KB data cache; a board that pinned
    // itself to 16 KB keeps the 32-byte line it is allowed.
    if (sdkconfig.appDefaultIsSet('CONFIG_ESP32S3_DATA_CACHE_LINE_32B') ||
        sdkconfig.appDefaultIsSet('CONFIG_ESP32S3_DATA_CACHE_16KB')) {
      unset('CONFIG_ESP32S3_DATA_CACHE_LINE_64B')
      set('CONFIG_ESP32S3_DATA_CACHE_LINE_32B', 'y')
    } else {
      // IDF offers the 16-byte line only with a 16 or 32 KB cache. With the
      // 64 KB cache the symbol does not exist, kconfgen drops a "not set" line
      // for it, and writing it again here changed the sdkconfig on every build
      // -- a full CMake reconfigure of the app and bootloader each time.
      if (use32Kb) unset('CONFIG_ESP32S3_DATA_CACHE_LINE_16B')
      unset('CONFIG_ESP32S3_DATA_CACHE_LINE_32B')
      set('CONFIG_ESP32S3_DATA_CACHE_LINE_64B', 'y')
    }
  }

  // C++ exceptions are a requirement of the compiler backend, not a board
  // preference, which is why this is `set` rather than `board`. geatsc emits
  // real `throw`/`catch` for a program's own throw sites
  // (`compiler/src/targets/cpp/emit-exceptions.ts`), and its runtime header
  // contains typed catch handlers unconditionally -- the regex cache's
  // std::regex_error translation, and a `throw std::length_error` on string
  // concatenation overflow. ESP-IDF defaults to -fno-exceptions, under which
  // gcc rejects those handlers outright, so NO geatsc app compiles at all:
  // `error: exception handling disabled, use '-fexceptions' to enable`, before
  // anything board-specific is even reached.
  //
  // Three boards used to state this in their own sdkconfig.defaults
  // (amoled-2.06, amoled-2.41, papers3) and the other eleven did not, which is
  // the whole reason those eleven could not build any app. A per-board answer
  // to a question no board gets a say in is a rule that has to be remembered
  // once per board; stating it here is the CLI answering for the compiler it
  // invokes. A board or app that asks for `n` is asking for a build that
  // cannot link, so this overrules it.
  set('CONFIG_COMPILER_CXX_EXCEPTIONS', 'y')
  // The emergency pool is heap reserved up front so a throw can still allocate
  // its exception object when the heap is exhausted. 0 -- what the three boards
  // that already worked chose -- means nothing is reserved at rest and the
  // first throw allocates ~500 B normally. An app that must survive throwing
  // under heap exhaustion can raise it in its own defaults.
  board('CONFIG_COMPILER_CXX_EXCEPTIONS_EMG_POOL_SIZE', '0')

  unset('CONFIG_GEA_EMBEDDED_PRODUCTION_LOCKDOWN')
  for (const level of ['NONE', 'ERROR', 'WARN', 'DEBUG', 'VERBOSE']) unset(`CONFIG_LOG_DEFAULT_LEVEL_${level}`)
  set('CONFIG_LOG_DEFAULT_LEVEL_INFO', 'y')
  set('CONFIG_LOG_DEFAULT_LEVEL', '3')
  set('CONFIG_LOG_MAXIMUM_EQUALS_DEFAULT', 'y')
  unset('CONFIG_LOG_MAXIMUM_LEVEL_DEBUG')
  unset('CONFIG_LOG_MAXIMUM_LEVEL_VERBOSE')
  set('CONFIG_LOG_MAXIMUM_LEVEL', '3')

  // The M5StickC S3's OTA partitions are small and the binary sits at the
  // ceiling; assertion strings push it over. Boards that already disable or
  // silence assertions in their defaults keep that choice.
  if (selection.boardName === 'sticks3' || sdkconfig.defaultIsSet('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_DISABLE')) {
    unset('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_ENABLE')
    unset('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT')
    set('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_DISABLE', 'y')
    set('CONFIG_COMPILER_OPTIMIZATION_ASSERTION_LEVEL', '0')
  } else if (sdkconfig.defaultIsSet('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT')) {
    unset('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_ENABLE')
    unset('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_DISABLE')
    set('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT', 'y')
    set('CONFIG_COMPILER_OPTIMIZATION_ASSERTION_LEVEL', '1')
  } else {
    unset('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_DISABLE')
    unset('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT')
    set('CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_ENABLE', 'y')
    set('CONFIG_COMPILER_OPTIMIZATION_ASSERTION_LEVEL', '2')
  }

  // An app that picks its own bootloader log level keeps it: frame pointers
  // (heap tracing callers on RISC-V) push an INFO bootloader past its 24 KB.
  const bootloaderLevels = ['NONE', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'VERBOSE']
  const appBootloaderLevel = bootloaderLevels.find((level) => sdkconfig.appDefaultIsSet(`CONFIG_BOOTLOADER_LOG_LEVEL_${level}`))
  if (appBootloaderLevel) {
    for (const level of bootloaderLevels) if (level !== appBootloaderLevel) unset(`CONFIG_BOOTLOADER_LOG_LEVEL_${level}`)
    set(`CONFIG_BOOTLOADER_LOG_LEVEL_${appBootloaderLevel}`, 'y')
    set('CONFIG_BOOTLOADER_LOG_LEVEL', String(bootloaderLevels.indexOf(appBootloaderLevel)))
  } else {
    // The rev-v3 P4 bootloader at INFO is 0x6100 bytes, past the 0x6000 that
    // fits below the partition table at 0x8000; Waveshare's P4 v3 boards log at
    // WARN in their bootloader for the same reason.
    const level = boardChipRevision === 3 ? 'WARN' : 'INFO'
    for (const other of bootloaderLevels) if (other !== level) unset(`CONFIG_BOOTLOADER_LOG_LEVEL_${other}`)
    set(`CONFIG_BOOTLOADER_LOG_LEVEL_${level}`, 'y')
    set('CONFIG_BOOTLOADER_LOG_LEVEL', String(bootloaderLevels.indexOf(level)))
  }

  if (!app) return sdkconfig
  if (capabilities.usb_drive) set('CONFIG_TINYUSB_MSC_ENABLED', 'y')
  if (capabilities.ble) {
    set('CONFIG_BT_ENABLED', 'y')
    unset('CONFIG_BT_BLUEDROID_ENABLED')
    set('CONFIG_BT_NIMBLE_ENABLED', 'y')
    set('CONFIG_BT_NIMBLE_MEM_ALLOC_MODE_EXTERNAL', 'y')
    set('CONFIG_BT_NIMBLE_ROLE_BROADCASTER', 'y')
    set('CONFIG_BT_NIMBLE_ROLE_PERIPHERAL', 'y')
    if (bleOta && !capabilities.bleApi) {
      set('CONFIG_BT_NIMBLE_MAX_CONNECTIONS', '1')
      unset('CONFIG_BT_NIMBLE_ROLE_CENTRAL')
      unset('CONFIG_BT_NIMBLE_ROLE_OBSERVER')
    } else {
      // Apps using the BLE API inherit the board policy (the amoled 2.06 uses
      // four links plus central/observer for HID-host and MIDI roles).
      set('CONFIG_BT_NIMBLE_MAX_CONNECTIONS', sdkconfig.defaultValue('CONFIG_BT_NIMBLE_MAX_CONNECTIONS') || '1')
      if (sdkconfig.defaultIsSet('CONFIG_BT_NIMBLE_ROLE_CENTRAL')) set('CONFIG_BT_NIMBLE_ROLE_CENTRAL', 'y')
      if (sdkconfig.defaultIsSet('CONFIG_BT_NIMBLE_ROLE_OBSERVER')) set('CONFIG_BT_NIMBLE_ROLE_OBSERVER', 'y')
    }
  } else if (capabilities.bluetooth_speaker) {
    // VIEWE's own speaker settings for the DesKnob, with the stack's buffers in
    // PSRAM. Cover art stays off: it opens a second connection to the phone for
    // pictures nothing here shows.
    set('CONFIG_BT_ENABLED', 'y')
    unset('CONFIG_BT_NIMBLE_ENABLED')
    set('CONFIG_BT_BLUEDROID_ENABLED', 'y')
    unset('CONFIG_BTDM_CTRL_MODE_BLE_ONLY')
    unset('CONFIG_BTDM_CTRL_MODE_BTDM')
    set('CONFIG_BTDM_CTRL_MODE_BR_EDR_ONLY', 'y')
    set('CONFIG_BT_CLASSIC_ENABLED', 'y')
    set('CONFIG_BT_A2DP_ENABLE', 'y')
    set('CONFIG_BT_AVRCP_ENABLED', 'y')
    unset('CONFIG_BT_AVRCP_CT_COVER_ART_ENABLED')
    set('CONFIG_BT_ALLOCATION_FROM_SPIRAM_FIRST', 'y')
    // bluetooth_speaker.cpp sets the codec's volume and opens the mixer from the
    // stack's callback task; its default 3 KB is sized for the callbacks alone.
    set('CONFIG_BT_BTC_TASK_STACK_SIZE', '6144')
  } else if (sdkconfig.appDefaultIsSet('CONFIG_BT_ENABLED')) {
    // The app does not use the Gea BLE API but turns the controller on in its
    // own sdkconfig: it drives a Bluetooth stack from its own native sources.
    // Written positively, not left to the defaults file, because the generated
    // sdkconfig is sticky -- a build directory configured before the app asked
    // for Bluetooth still carries the "is not set" line, which outranks any
    // defaults file. The rest of the stack (host, roles, link count) comes from
    // the app's defaults, which Kconfig applies once the symbols exist.
    set('CONFIG_BT_ENABLED', 'y')
  } else if (sdkconfig.has(/^(CONFIG_BT_ENABLED=|# CONFIG_BT_ENABLED is not set)/m)) {
    // A minimal no-BLE build excludes the whole bt component, so its Kconfig
    // symbols do not exist; re-adding an "is not set" line there makes
    // Kconfig delete it and invalidates CMake on every invocation.
    unset('CONFIG_BT_ENABLED')
  }
  return sdkconfig
}

// Resolves every input of an ESP32 build without running it: build dir,
// sdkconfig, generated headers, cache arguments and the child environment.
/**
 * @param {{ ctx: object, selection: object, app?: object | null, env?: Record<string, string | undefined>, log?: (message?: string) => void, bleOta?: boolean, dryRun?: boolean }} input
 */
export function prepareEsp32Build({ ctx, selection, app = null, env = ctx.env || process.env, log = () => {}, bleOta = false, dryRun = false }) {
  if (!selection.targetDir || !existsSync(path.join(selection.targetDir, 'CMakeLists.txt'))) {
    fail(`ESP32 target '${selection.target}' has no project directory (${selection.targetDir || 'unset'}). Is @geastack/targets installed?`, ExitCode.missingDependency)
  }
  const capabilities = app ? resolveAppCapabilities(ctx, app, { env }) : { network: false, ble: false, bleApi: false, audio: false, bindings: [], features: [] }
  if (bleOta) capabilities.ble = true
  const boardDefinition = selection.targetDefinition ? JSON.parse(readFileSync(selection.targetDefinition, 'utf8')) : null
  Object.assign(capabilities, withBoardPeripherals(capabilities, boardDefinition))
  // The board's own code beside its definition, with its defaults and SDK components.
  const boardExtensionDir = customTargetExtension(selection.targetDefinition, boardDefinition)
  const boardFile = (name) => (boardExtensionDir && existsSync(path.join(boardExtensionDir, name)) ? path.join(boardExtensionDir, name) : '')
  const boardSdkconfigFile = boardFile('sdkconfig.defaults')
  // Home (gea.targets.esp32.geapp.host) runs programs compiled apart from it,
  // so no analysis of its own source can say which engine features they use:
  // it keeps the engine's defaults (every feature), and the capabilities the
  // manifest names for the programs it will host.
  const geappHost = app ? appTargetConfig(app, 'esp32', selection.target)?.geapp?.host === true : false
  if (geappHost) {
    const host = appTargetConfig(app, 'esp32', selection.target).geapp
    // Every engine default stays on. Worker realms are not a default (they
    // move runtime state behind a per-realm slot), so a Home whose programs
    // may start a Worker names them: geapp.workers.
    capabilities.features = host.workers ? ['worker-realms'] : []
    if (host.audio) capabilities.audio = true
    if (host.network) capabilities.network = true
    if (host.ble) capabilities.ble = true
    // The camera driver and echo-cancelled full-duplex audio are built only
    // when named, so a Home whose programs use them says so.
    if (host.camera) {
      capabilities.camera = true
      capabilities.bindings = [...new Set([...capabilities.bindings, 'camera'])].sort()
    }
    if (host.aec) capabilities.aec = true
  }
  // Console-created native nodes require the retained runtime even when the
  // app's original source could use the direct-canvas specialization.
  const buildCapabilities = env.GEA_NATIVE_DEBUGGER === '1' ? { ...capabilities, features: capabilities.features.filter(f => !f.startsWith('runtime-analysis-')) } : capabilities
  const resolvedBuild = resolveBuildConfig({ app: app && env.GEA_NATIVE_DEBUGGER === '1' ? appForNativeDebugger(app, 'esp32') : app, platform: 'esp32', board: selection.target, boardContext: { ctx, boardName: selection.boardName }, targetBase: selection.targetBase, targetDefinition: selection.targetDefinition, targetsRoot: ctx.targetsRoot, env, capabilities: buildCapabilities })
  const idfTarget = selection.idfTarget || 'esp32s3'
  const buildDir = esp32BuildDir(ctx, selection, app?.id, env)
  // Everything CMake is told about -- its binary directory and the files the
  // CLI generates for it -- is spelled with the short path, so no object or
  // dependency file is ever named through the long one.
  const binaryDir = esp32BinaryDir(buildDir, env)
  linkEsp32BinaryDir(buildDir, binaryDir, log)
  if (binaryDir !== buildDir) log(`CMake builds in ${binaryDir}, linked from ${buildDir}`)
  // gea.targets.esp32.sdkconfig: the app's own Kconfig defaults, layered over
  // the board's. IDF reads a ';'-separated SDKCONFIG_DEFAULTS list in order, so
  // the app's file is last and wins wherever the two disagree.
  const appEsp32Config = app ? appTargetConfig(app, 'esp32', selection.target) : null
  const appSdkconfigFile = app && appEsp32Config?.sdkconfig ? path.join(app.root, appEsp32Config.sdkconfig) : ''
  // gea.targets.esp32.display: the RGB panel pipeline an app opts into.
  //   copyBack: 'dma'  the strip copy-back runs on GDMA, freeing the worker core;
  //                    it cannot wait out bounce refills, so partial UI repaints tear
  //   bounceRows: N    bounce-buffer height, overriding the board's
  //   gridStrips: true staged strips sit on a fixed grid (per-band 3D underlays)
  //   present: 'async' a second framebuffer: the panel upload of one frame runs on a
  //                    present task while the app draws the next (QSPI panels). The
  //                    app must repaint every pixel it shows each frame.
  const appDisplay = appEsp32Config?.display
  if (appDisplay) {
    if (appDisplay.copyBack === 'dma') resolvedBuild.defines.push('GEA_EMBEDDED_RGB_COPYBACK_DMA=1')
    else if (appDisplay.copyBack && appDisplay.copyBack !== 'cpu') throw new Error(`gea.targets.esp32.display.copyBack must be 'cpu' or 'dma', not '${appDisplay.copyBack}'.`)
    const bounceRows = Number(appDisplay.bounceRows) || 0
    if (bounceRows) resolvedBuild.defines.push(`GEA_EMBEDDED_RGB_BOUNCE_ROWS=${bounceRows}`)
    if (appDisplay.gridStrips === true) resolvedBuild.defines.push('GEA_EMBEDDED_STAGE_GRID_STRIPS=1')
    if (appDisplay.present === 'async') resolvedBuild.defines.push('GEA_EMBEDDED_DISPLAY_ASYNC_PRESENT=1')
    else if (appDisplay.present && appDisplay.present !== 'sync') throw new Error(`gea.targets.esp32.display.present must be 'sync' or 'async', not '${appDisplay.present}'.`)
  }
  const { file: sdkconfigFile, defaultsFile, regenerated } = prepareBuildLocalSdkconfig(selection.targetDir, binaryDir, appSdkconfigFile, JSON.stringify(resolvedBuild.overclock?.clockSpeeds), selection.targetDefinition, boardSdkconfigFile)
  if (regenerated) log('sdkconfig defaults changed; the generated sdkconfig was rebuilt from them')
  log(`Using ESP32 target '${selection.target}' at ${selection.targetDir} (idf=${idfTarget} chip=${selection.esptoolChip || idfTarget} flash=${selection.flashSize})`)

  const childEnv = { ...env }
  for (const name of Object.keys(childEnv)) if (name.startsWith('GEA_EMBEDDED_CAPABILITY_')) delete childEnv[name]
  if (resolvedBuild.settings.services?.wifi === 'disabled') {
    if (capabilities.network) fail('services.wifi=disabled conflicts with the app network capabilities', ExitCode.usage)
    capabilities.network = false
  }
  Object.assign(capabilities, resolvedBuild.capabilities)
  // WebRTC components (gea-dependencies.json `when: ["rtc"]`) follow the same
  // rule as the RTC host code below: an app seen constructing a peer connection.
  capabilities.rtc = capabilities.network && capabilities.bindings.includes('rtc')
  // The WebSocket client SDK (gea-dependencies.json `when: ["websocket"]`) and
  // host/websocket.cpp's ESP-IDF side follow the app's own WebSocket use, not
  // the network capability: a fetch-only app links no WebSocket client. Home
  // hosts programs no analysis of its source can see, so it keeps it with the
  // network.
  capabilities.websocket = capabilities.network && (geappHost || capabilities.bindings.includes('websocket'))
  // A composed board's chips select their SDK components the same way
  // (gea-dependencies.json `when: ["chip:cst9217"]`): a touch driver is pulled
  // only for the board that has that controller.
  if (boardDefinition) {
    const definedChips = boardDefinition.chips || {}
    for (const chip of Object.values(definedChips)) {
      // A variant is another part behind the same binding, with its own SDK component.
      const driver = chip && typeof chip === 'object' ? String(chip.variant || chip.driver || chip.controller || '').toLowerCase() : ''
      if (driver) capabilities[`chip:${driver}`] = true
    }
  }
  const dependencyDirectory = prepareCapabilityDependencies(selection.targetDir, binaryDir, capabilities, boardFile('gea-dependencies.json'))
  const buildConfig = writeBuildConfig(binaryDir, resolvedBuild, { capabilityDependencyDirectory: dependencyDirectory })
  const idfArgs = [`-DIDF_TARGET=${idfTarget}`, `-DGEA_BUILD_CONFIG_FILE=${cmakeValue(buildConfig.cmake)}`, `-DGEA_BUILD_CONFIG_JSON=${cmakeValue(buildConfig.json)}`, `-DGEA_BUILD_CONFIG_HASH=${buildConfig.hash}`]
  childEnv.GEA_BUILD_CONFIG_FILE = cmakeValue(buildConfig.cmake)
  childEnv.GEA_BUILD_CONFIG_JSON = cmakeValue(buildConfig.json)
  let boardPartitionCsv = ''
  let boardConsole = null
  let boardPsram = null
  let boardRgbPanel = false
  let boardWireless = null
  let boardCamera = null
  let boardCache = null
  let boardChipRevision = 0
  let clocks = resolvedBuild.overclock
  // Physical buttons: the board's JSON list with the app's changes, generated
  // into a header the firmware's button service includes.
  const buttons = resolveButtons({ board: selection.buttons || [], app, platform: 'esp32', boardId: selection.target })
  if (buttons.length) {
    const buttonsDir = writeButtonsHeader(path.join(binaryDir, 'gea-buttons'), buttons)
    idfArgs.push(`-DGEA_BOARD_BUTTONS_DIR=${cmakeValue(buttonsDir)}`)
    childEnv.GEA_BOARD_BUTTONS_DIR = buttonsDir
    log(`Buttons: ${buttons.map((button) => `${button.code} (${button.source === 'pmu' ? 'PMU' : `GPIO${button.pin}${button.poll ? ', polled' : ''}`}${button.key ? ` = ${button.key}` : ''})`).join(', ')}`)
  } else {
    idfArgs.push('-DGEA_BOARD_BUTTONS_DIR=')
    delete childEnv.GEA_BOARD_BUTTONS_DIR
  }
  if (selection.targetDefinition) {
    // The board header and target.cmake are generated here, once; CMake only
    // includes them.
    const outDir = path.join(binaryDir, 'gea-custom-target')
    if (!ctx.chipsPackageDir) fail('@geastack/chips is not installed in this project; custom boards need its chip catalog.', ExitCode.missingDependency)
    const generated = writeCustomTarget({
      definitionPath: selection.targetDefinition,
      outDir,
      catalog: loadChipCatalogFromDir(ctx.chipsPackageDir),
      appDefines: new Set((app?.defines || []).map((define) => define.split('=')[0]))
    })
    // The shared framework reads the cached board ID before the base project loads the custom target.
    idfArgs.push(
      `-DGEA_BOARD_DEFINITION=${cmakeValue(selection.targetDefinition)}`,
      `-DGEA_CUSTOM_TARGET_DIR=${cmakeValue(outDir)}`,
      `-DGEA_EMBEDDED_CPP_BOARD=${cmakeValue(selection.target)}`
    )
    childEnv.GEA_BOARD_DEFINITION = selection.targetDefinition
    childEnv.GEA_CUSTOM_TARGET_DIR = outDir
    // IDF's requirement-extraction pass (cmake -P) runs before the -D cache
    // arguments exist, so the base target reads both from the environment
    // there; otherwise a composed chip's extra REQUIRES never reach the build.
    childEnv.GEA_BOARD_DEFINITION = selection.targetDefinition
    boardPartitionCsv = generated.partitionCsv
    boardConsole = generated.target.console
    boardPsram = generated.target.psram
    if (appEsp32Config?.psram && (boardPsram || appEsp32Config.psram.mode != null)) {
      boardPsram = { ...boardPsram, ...appEsp32Config.psram }
      boardPsram.mode = normalizePsramMode(boardPsram.mode)
    }
    const display = generated.target.chips?.display
    boardRgbPanel = display?.interface === 'rgb' ? { driverBounce: display.driverBounce, restartInVsync: display.restartInVsync !== false } : false
    boardWireless = generated.target.wireless
    boardCamera = generated.target.camera
    boardCache = generated.target.cache
    boardChipRevision = generated.target.chipRevision
    // The board's 320 MHz is set at boot, on top of ESP-IDF's 360 MHz setup.
    if (clocks && clocks.clockSpeeds.cpu === generated.target.cpuFreq) clocks = { ...clocks, clockSpeeds: { ...clocks.clockSpeeds, cpu: 360 } }
    log(`Generated custom board files in ${outDir} (${path.basename(generated.headerPath)}, ${path.basename(generated.cmakePath)})`)
  }

function runAppPrebuild(app, config, { dryRun, log }) {
  if (!config.prebuild) return
  log(`App prebuild: ${config.prebuild}`)
  if (dryRun) return
  const result = spawnSync(config.prebuild, { cwd: app.root, shell: true, stdio: 'inherit' })
  if (result.error) fail(`App prebuild failed to start: ${result.error.message}`, ExitCode.buildFailed)
  if (result.status !== 0) {
    fail(`App prebuild exited ${result.status}: ${config.prebuild}`, ExitCode.buildFailed)
  }
}

// A string is an existing CSV the app maintains; an object is the table itself,
// which is generated into the build directory. The CSV path and the payload
// pairs stay in separate variables -- a single ';'-joined value could not say
// where the path ends and the payloads begin.
//
// The plan written alongside is for `gea flash`, which drives esptool itself
// instead of IDF's flash target: without it the flash would read the board's
// static table and skip every payload, leaving a board with an app and no
// factory data.
// `2` -> `2.0`, `1.5` -> `1.5`, not declared -> ''. Keeps the value a double
// literal for the C++ define while staying the plain decimal string CMake hands
// to geatsc.
function cssDevicePixelRatioLiteral(ratio) {
  if (!(ratio > 0)) return ''
  const text = String(ratio)
  return text.includes('.') ? text : `${text}.0`
}

function preparePartitions(app, config, buildDir, targetId) {
  const plan = ({ csv = '', payloads = [] }) => {
    writeFlashPlan(buildDir, { csv, payloads })
    return { csv, payloads: payloads.map((payload) => `${payload.name}=${payload.file}`).join(';') }
  }
  // A board with a different flash size gets the table the app declared for it.
  const table = config.partitionsByTarget?.[targetId] || config.partitions
  if (!table) return plan({})
  if (typeof table === 'string') return plan({ csv: path.join(app.root, table) })
  const { file, payloads } = writePartitionTable({
    table,
    appRoot: app.root,
    outDir: path.join(buildDir, 'gea-partitions')
  })
  return plan({ csv: file, payloads })
}

  let geapp = null
  let appPartitionCsv = ''
  if (app) {
    if (resolvedBuild.settings.services?.wifi === 'disabled') {
      if (capabilities.network) fail('services.wifi=disabled conflicts with the app network capabilities', ExitCode.usage)
      capabilities.network = false
    }
    const meta = appCmakeMeta(ctx, app, 'esp32')
    // gea.cssDevicePixelRatio lands in two places that have to agree. The
    // layout ratio travels with the app's own defines, because those go on the
    // whole native build -- the framework's runtime.cpp is what reads it. The
    // font ratio is a cache variable each board declares with a plain
    // `set(... CACHE STRING ...)`, so a -D of the same name, which exists before
    // the board's CMakeLists runs, wins without the board knowing about apps.
    const cssDpr = cssDevicePixelRatioLiteral(resolvedBuild.cssDevicePixelRatio)
    // WebRTC (libjuice, libsrtp, the VP8 peer) links only for an app the
    // analysis saw construct an RTCPeerConnection; networking alone does not
    // need it, and those components require lwIP IPv6, which small boards
    // leave off. The framework component compiles the RTC host code out to
    // match, so there is nothing for an app to set.
    const rtcUsed = capabilities.rtc && capabilities.network
    // Video reachability is not yet part of analysis. Keep H264 by default;
    // an app that only uses PCM/JPEG can explicitly exclude it.
    const h264Used = capabilities.network && !resolvedBuild.defines.includes('GEA_EMBEDDED_H264_UNUSED=1')
    const appDefines = [env.GEA_NATIVE_DEBUGGER === '1' && 'GEA_NATIVE_DEBUGGER=1', env.GEA_NATIVE_DEBUGGER === '1' && `GEA_NATIVE_DEBUGGER_FPS=${debugFps(env.GEA_DEBUGGER_FPS === '0' ? undefined : env.GEA_DEBUGGER_FPS)}`, withRendererFeatureDefines(resolvedBuild.defines.join(';'), env.GEA_NATIVE_DEBUGGER === '1' ? capabilities.features.filter(f => f === 'worker-realms') : capabilities.features, { devicePixelRatio: cssDpr ? Number(cssDpr) : undefined }), cssDpr && `GEA_EMBEDDED_CSS_LAYOUT_DEVICE_PIXEL_RATIO=${cssDpr}`, appEsp32Config.maxNodes && `GEA_EMBEDDED_MAX_NODES=${appEsp32Config.maxNodes}`, !capabilities.websocket && 'GEA_EMBEDDED_WEBSOCKET_DISABLED=1']
      .filter(Boolean)
      .join(';')
    // @geastack/parallel's regions run compiled code on the second core. Its
    // plugin turns the region runtime on in the units it emits; every other
    // unit that includes the runtime (the framework's) must agree on it, so
    // it is a build-wide define.
    const dependencyPlugins = dependencyGeatscPlugins(app.root)
    let appDefinesWithHost = dependencyPlugins.some((plugin) => plugin.name === '@geastack/parallel') ? [appDefines, 'GEA_RUNTIME_PARALLEL=1'].filter(Boolean).join(';') : appDefines
    let bundleEmbed = ''
    const appLinkOptions = [...appEsp32Config.linkOptions]
    if (geappHost) {
      // A program's allocation pools die with its image: chunks a pool keeps
      // for reuse are never handed back, so every launch would strand them.
      // Compact allocation returns each cell to the heap when it is freed.
      // It is part of the ABI: Home and every program agree on it.
      const hostDefines = [appDefines, 'GEA_RUNTIME_COMPACT_ALLOCATION'].filter(Boolean).join(';')
      geapp = { defines: hostDefines, cssDpr, idfPath: env.IDF_PATH }
      // Roots of the developer program this Home trusts (base64 Ed25519 keys):
      // apps signed by a developer they certified show as verified.
      const trustRoots = (appEsp32Config.geapp?.trustRoots || []).map(String)
      for (const root of trustRoots) if (!/^[A-Za-z0-9+/]{43}=$/.test(root)) fail(`gea.targets.esp32.geapp.trustRoots: ${root} is not a base64 Ed25519 public key.`, ExitCode.usage)
      // Where Home fetches the developer program's revocation list (gea app revoke).
      const revocationUrl = String(appEsp32Config.geapp?.revocationUrl || '')
      if (revocationUrl && !/^https?:\/\/[^\s"\\;]+$/.test(revocationUrl)) fail(`gea.targets.esp32.geapp.revocationUrl: ${revocationUrl} is not an http(s) URL.`, ExitCode.usage)
      // Apps Home ships inside its own image and installs at boot when they
      // are missing or differ (gea.targets.esp32.geapp.bundle): a fresh Home
      // always has them. The bundle is filled after Home links (each app
      // builds against this Home); see bundleGeapps.
      const bundled = embeddedGeappBundleIds(appEsp32Config.geapp)
      if (bundled.length) {
        const bundleFile = geappBundleFile(binaryDir)
        if (!dryRun && !existsSync(bundleFile)) {
          mkdirSync(path.dirname(bundleFile), { recursive: true })
          writeFileSync(bundleFile, encodeGeappBundle([]))
        }
        bundleEmbed = `gea_geapp_bundle=${bundleFile}`
      }
      appDefinesWithHost = [hostDefines, 'GEA_EMBEDDED_GEAPP_HOST=1', bundled.length && 'GEA_GEAPP_BUNDLE=1', trustRoots.length && `GEA_GEAPP_TRUST_ROOTS="${trustRoots.join(',')}"`, revocationUrl && `GEA_GEAPP_REVOCATION_URL="${revocationUrl}"`].filter(Boolean).join(';')
    }
    const esp32Config = appEsp32Config
    // Runs before the partition table is read and before configure, because it
    // is what produces the files embedFiles and a partition's data refer to.
    runAppPrebuild(app, esp32Config, { dryRun, log })
    const partitions = preparePartitions(app, esp32Config, binaryDir, selection.target)
    appPartitionCsv = partitions.csv
    const partitionPayloads = partitions.payloads
    const appNative = {
      GEA_EMBEDDED_APP_DEFINES: appDefinesWithHost,
      GEA_EMBEDDED_APP_LDFRAGMENTS: appCmakeLdFragments(app),
      GEA_EMBEDDED_APP_COMPONENT_DIRS: [...appTargetPaths(app, 'esp32', 'componentDirs'), dependencyDirectory].filter(Boolean).join(';'),
      // Component names the app's own native sources include headers from or
      // take PUBLIC compile definitions from. They land on the shared
      // gea_framework component's REQUIRES, which is transitive, so the app's
      // sources in `main` see them without every board declaring them.
      GEA_EMBEDDED_APP_COMPONENT_REQUIRES: esp32Config.componentRequires.join(';'),
      GEA_EMBEDDED_APP_LINK_OPTIONS: appLinkOptions.join(';'),
      // `symbol=file` pairs; CMake splits each on the first '='.
      GEA_EMBEDDED_APP_EMBED_FILES: [...Object.entries(esp32Config.embedFiles).map(([symbol, file]) => `${symbol}=${path.join(app.root, file)}`), bundleEmbed]
        .filter(Boolean)
        .join(';'),
      GEA_EMBEDDED_APP_PARTITION_DATA: partitionPayloads,
      // gea.compilerPlugins: the app's own geatsc plugins, e.g. one declaring
      // the native host functions its TSX calls.
      // with the ones its dependencies ship (`dependencyGeatscPlugins`).
      GEA_EMBEDDED_APP_GEATSC_PLUGINS: [...new Set([...app.compilerPlugins.map((plugin) => path.join(app.root, plugin)), ...dependencyPlugins.map((plugin) => plugin.file)])].join(';')
    }
    idfArgs.push(`-DGEA_EMBEDDED_APP=${app.id}`, `-DGEA_EMBEDDED_APP_META=${cmakeValue(meta)}`)
    if (cssDpr) idfArgs.push(`-DGEA_EMBEDDED_CSS_DEVICE_PIXEL_RATIO=${cssDpr}`)
    // Every one is passed, empty included: CMake keeps a -D value in its cache,
    // so an app that drops its last compiler plugin or native define would
    // otherwise go on building with the old one.
    for (const [name, value] of Object.entries(appNative)) idfArgs.push(`-D${name}=${value ? cmakeValue(value) : ''}`)
    idfArgs.push(
      `-DGEA_EMBEDDED_CAPABILITY_NETWORK=${capabilities.network ? 1 : 0}`,
      `-DGEA_EMBEDDED_CAPABILITY_BLE=${capabilities.ble ? 1 : 0}`,
      `-DGEA_EMBEDDED_CAPABILITY_AUDIO=${capabilities.audio ? 1 : 0}`,
      `-DGEA_EMBEDDED_CAPABILITY_WEBSOCKET=${capabilities.websocket ? 1 : 0}`,
      `-DGEA_EMBEDDED_CAPABILITY_CAMERA=${capabilities.bindings.includes('camera') ? 1 : 0}`,
      `-DGEA_EMBEDDED_CAPABILITY_DEVICE_IO=${capabilities.deviceIo === false ? 0 : 1}`,
      `-DGEA_EMBEDDED_CAPABILITY_RTC=${rtcUsed ? 1 : 0}`,
      `-DGEA_EMBEDDED_CAPABILITY_H264=${h264Used ? 1 : 0}`
    )
    // Include the single-channel lab switch in the configure signature so
    // removing it restores normal joins on an incremental build.
    if (capabilities.lora) idfArgs.push(`-DGEA_JOIN_CHECK=${env.GEA_JOIN_CHECK === '1' ? 1 : 0}`)
    // IDF's MINIMAL_BUILD component-requirements pass runs before normal
    // CMake cache propagation; environment values stay visible there, so
    // conditional components such as bt enter the dependency graph.
    childEnv.GEA_EMBEDDED_APP = app.id
    childEnv.GEA_EMBEDDED_APP_META = cmakeValue(meta)
    for (const [name, value] of Object.entries(appNative)) childEnv[name] = value ? cmakeValue(value) : ''
    if (bleOta) childEnv.GEA_EMBEDDED_BLE_OTA = '1'
    log(`App capabilities: network=${capabilities.network ? 1 : 0} ble=${capabilities.ble ? 1 : 0} audio=${capabilities.audio ? 1 : 0}`)
    generateWifiConfig(app.root, path.join(binaryDir, 'apps', app.id, 'wifi_config.h'))
  }

  const sdkconfig = applySdkconfigPolicy(new Sdkconfig(sdkconfigFile, defaultsFile, appSdkconfigFile, boardSdkconfigFile), {
    selection,
    app,
    capabilities,
    bleOta,
    // An app's own table still wins; a composed board's is the fallback for the
    // apps that declare none, because the board is what knows its flash layout.
    partitionCsv: appPartitionCsv || boardPartitionCsv,
    boardConsole,
    boardPsram,
    boardRgbPanel,
    boardWireless,
    boardCamera,
    boardCache,
    boardChipRevision,
    geappHost
  })
  applyClocks(sdkconfig, clocks)
  sdkconfig.save()

  const defaultsArg = [defaultsFile, boardSdkconfigFile, appSdkconfigFile].filter(Boolean).join(';')
  const sourceSet = app ? listAppSources(app.root) : []
  return { targetDir: selection.targetDir, geapp, overclock: clocks, buildDir, binaryDir, sdkconfigFile, defaultsFile, appSdkconfigFile, defaultsArg, idfArgs, childEnv, capabilities, sourceSet, images: buildImages(buildDir) }
}

// Board CMake files contribute defines outside the app manifest. Read the
// actual compile command after configure, before compiling the host. Keep
// Home's renderer and panel transfer tuning out, but retain unknown app
// defines conservatively. These only affect implementation files in Home.
const homeOnly = new Set([
  'GEA_EMBEDDED_DISPLAY_CO5300_FRAMEBUFFER_CS_HELD_STREAM', 'GEA_EMBEDDED_DISPLAY_CO5300_PRESENT_CS_HELD_STREAM',
  'GEA_EMBEDDED_FLUSH_ADAPTIVE_COALESCE', 'GEA_EMBEDDED_BROAD_DIRTY_BBOX',
  'GEA_EMBEDDED_DISPLAY_FLUSH_CHUNK_MAX', 'GEA_EMBEDDED_DISPLAY_FLUSH_POOL_BYTES',
  'GEA_EMBEDDED_DISPLAY_FUSE_REPLAY_FLUSH', 'GEA_EMBEDDED_FLUSH_DMA_RESERVE_BYTES',
  'GEA_EMBEDDED_RENDER_WORKER_STACK_EXTERNAL'
])
const programDefines = [
  'GEA_EMBEDDED_RARE_STYLE_INLINE', 'GEA_EMBEDDED_SHARED_STYLES',
  'GEA_EMBEDDED_PIXEL_PANEL_ENDIAN', 'GEA_EMBEDDED_PIXEL_FORMAT',
  'GEA_EMBEDDED_DIRECT_CANVAS_CONTEXT', 'GEA_NUMBER_FLOAT',
  'GEA_EMBEDDED_SKIP_POSITION_INLINE_RECORD', 'GEA_EMBEDDED_DISPLAY_BANDED_UI',
  'GEA_RUNTIME_REALMS', 'GEA_RUNTIME_COMPACT_ALLOCATION', 'GEA_RUNTIME_SINGLE_THREADED',
  'GEA_CPP_ENABLE_REGEX', 'GEA_CPP_USE_TO_CHARS_DOUBLE'
]

export function programTargetKey(idfTarget) {
  const key = { esp32s3: 'esp32-xtensa-s3', esp32p4: 'esp32-riscv32-p4', esp32s31: 'esp32-riscv32-s31' }[idfTarget]
  if (!key) throw new Error(`Unsupported GeaOS chip: ${idfTarget}`)
  return key
}

export function geappAbi({ idfTarget, defines, flags = [], idfPath, epochFile }) {
  const targetKey = programTargetKey(idfTarget)
  const idf = idfRelease(idfPath)
  const epoch = JSON.parse(readFileSync(epochFile, 'utf8')).epoch
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error(`${epochFile}: "epoch" must be a whole number from 1`)
  const values = new Map(programDefines.map(name => [name, '0']))
  for (const entry of defines.split(';').filter(Boolean)) {
    const [name, ...rhs] = entry.split('=')
    if (!homeOnly.has(name)) values.set(name, rhs.length ? rhs.join('=') : '1')
  }
  for (const flag of flags) {
    const match = /^-D(\w+)(?:=(.*))?$/.exec(flag)
    if (match && values.has(match[1])) values.set(match[1], match[2] ?? '1')
  }
  const sortedDefines = [...values].map(([key, value]) => `${key}=${value}`).sort()
  const abi = createHash('sha256').update(JSON.stringify({ idfTarget, defines: sortedDefines, idf, epoch })).digest('hex').slice(0, 16)
  return { abi, targetKey, defines: sortedDefines, idf, epoch }
}

// The ESP-IDF release and a digest of the tool versions it pins
// (tools/tools.json).
function idfRelease(idfPath) {
  if (!idfPath) return { version: 'unknown', tools: '' }
  let tools = ''
  try { tools = createHash('sha256').update(readFileSync(path.join(idfPath, 'tools', 'tools.json'))).digest('hex').slice(0, 16) } catch {}
  return { version: espIdfVersion(idfPath)?.full || 'unknown', tools }
}

// The bundled apps Home carries in its own image. With
// geapp.bundleInstall "after-flash" it carries none: gea flash installs them
// onto the board's app volume (NAND, a card, the apps partition) instead, so
// they cost no space in the OTA slot.
export function embeddedGeappBundleIds(geapp) {
  return geapp?.bundleInstall === 'after-flash' ? [] : geappBundleIds(geapp)
}

export function geappBundleIds(geapp) {
  const ids = Array.isArray(geapp?.bundle) ? geapp.bundle.map(String) : []
  for (const id of ids) if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) fail(`gea.targets.esp32.geapp.bundle: ${id} is not an app id.`, ExitCode.usage)
  return ids
}

export function geappBundleFile(binaryDir) {
  return path.join(binaryDir, 'geapp-bundle', 'bundle.bin')
}

// The apps Home carries in its image, as Home reads them (geapp_bundle.cpp):
// "GEABNDL2", a u32 count, then per app a u16 id length, the id, a u32 stored
// size, a u32 package size and the package as a raw deflate stream (Home
// inflates it with the ROM's tinfl); little-endian throughout. A package is
// mostly code and tables and deflates to about half, flash Home's image is
// short of.
export function encodeGeappBundle(apps) {
  const parts = [Buffer.from('GEABNDL2'), u32(apps.length)]
  for (const { id, data } of apps) {
    const name = Buffer.from(id)
    const length = Buffer.alloc(2)
    length.writeUInt16LE(name.length)
    const stored = deflateRawSync(data, { level: 9 })
    parts.push(length, name, u32(stored.length), u32(data.length), stored)
  }
  return Buffer.concat(parts)
}

function u32(value) {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(value)
  return out
}

function configureGeapp(ctx, prepared, selection, app) {
  const { binaryDir, geapp } = prepared
  const root = resolveInstalledPackageDir('@geastack/geaos', app.root)
  if (!root) fail('Home needs @geastack/geaos installed.', ExitCode.missingDependency)
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (!/^[0-9][0-9A-Za-z.+-]{0,62}$/.test(version)) throw new Error('Invalid @geastack/geaos version')
  const commands = JSON.parse(readFileSync(path.join(binaryDir, 'compile_commands.json'), 'utf8'))
  const unit = commands.find(entry => path.basename(entry.file) === 'geapp_host.cpp')
  if (!unit) throw new Error('Home compile database has no GeaOS host')
  const flags = unit.arguments || unit.command.split(/\s+/)
  if (!flags.some(flag => /^-DGEA_EMBEDDED_PIXEL_PANEL_ENDIAN=[01]$/.test(flag))) throw new Error('Home does not declare its pixel byte order')
  const sdk = {
    ...geappAbi({ ...geapp, flags, idfTarget: selection.idfTarget,
      epochFile: path.join(ctx.targetsRoot, 'targets', 'esp32', 'geapp', 'abi-epoch.json') }),
    board: selection.target, idfTarget: selection.idfTarget, home: app.id, homeRoot: app.root,
    cssDevicePixelRatio: geapp.cssDpr || null
  }
  // One translation unit consumes these. A version bump must never change
  // the program ABI or force every source in the firmware to recompile.
  const header = path.join(binaryDir, 'config', 'geapp_identity.h')
  // Some board components (including the P4 LCD 3.5) don't define the ID.
  const board = flags.some(flag => flag.startsWith('-DGEA_EMBEDDED_BOARD_ID='))
    ? '' : `#define GEA_EMBEDDED_BOARD_ID ${JSON.stringify(sdk.board)}\n`
  const text = `#pragma once\n${board}#define GEA_GEAPP_ABI "${sdk.abi}"\n#define GEA_GEAPP_TARGET "${sdk.targetKey}"\n#define GEA_GEAPP_VERSION "${version}"\n`
  if (!existsSync(header) || readFileSync(header, 'utf8') !== text) writeFileSync(header, text)
  return { sdk, version }
}

// ESP-IDF app descriptor follows the image and first segment headers.
// Bind the SDK to the linked image, including a final embedded-bundle relink.
export function firmwareBuildId(image, elf) {
  const offset = 24 + 8
  if (image.length < offset + 256 || image[0] !== 0xe9 || image.readUInt32LE(offset) !== 0xabcd5432)
    throw new Error('Invalid ESP-IDF app descriptor')
  const hash = image.subarray(offset + 144, offset + 176)
  if (!hash.equals(createHash('sha256').update(elf).digest())) throw new Error('Home firmware and ELF differ. Rebuild Home.')
  return hash.subarray(0, 6).toString('hex')
}

function writeGeappSdk(binaryDir, { sdk, version }) {
  const image = readFileSync(path.join(binaryDir, 'gea_embedded.bin'))
  const build = firmwareBuildId(image, readFileSync(path.join(binaryDir, 'gea_embedded.elf')))
  if (![sdk.board, sdk.targetKey, sdk.abi, version].every(field => image.includes(field)))
    throw new Error('Home image does not match the configured GeaOS identity')
  writeFileSync(path.join(binaryDir, 'geapp-sdk.json'), JSON.stringify({ ...sdk, geaos: { version, build } }, null, 2) + '\n')
}

// A path handed to CMake on its command line, or through the environment
// the component-requirements pass reads. Windows paths carry backslashes,
// and ESP-IDF re-parses the registered sources as CMake code during that
// pass, where `C:\Users` is an invalid character escape and configure
// dies. CMake accepts forward slashes on every platform, so the CLI never
// hands it a backslash.
export function cmakeValue(value, platform = process.platform) {
  return platform === 'win32' ? String(value).replace(/\\/g, '/') : String(value)
}

export function configureArguments(prepared, env) {
  const args = []
  if ((env.GEA_IDF_CCACHE || '1') !== '0' && onPath('ccache', env)) args.push('--ccache')
  // A CMake generator is immutable once a build directory has been
  // configured. Prefer Ninja for new builds (its no-op dependency traversal
  // is dramatically cheaper) while leaving existing Make builds untouched.
  if (!existsSync(path.join(prepared.buildDir, 'CMakeCache.txt'))) {
    // idf.py accepts only Ninja on Windows, so the probe must not decide there:
    // a false negative would pick a generator the build refuses outright.
    const windows = process.platform === 'win32'
    const generator = env.GEA_IDF_GENERATOR || (windows || onPath('ninja', env) ? 'Ninja' : 'Unix Makefiles')
    if (generator !== 'Ninja' && generator !== 'Unix Makefiles') {
      fail(`GEA_IDF_GENERATOR must be 'Ninja' or 'Unix Makefiles' (got '${generator}').`, ExitCode.usage)
    }
    if (windows && generator !== 'Ninja') {
      fail(`ESP-IDF on Windows supports only the Ninja generator (got '${generator}').`, ExitCode.usage)
    }
    args.push('-G', generator)
  }
  args.push('-B', cmakeValue(prepared.binaryDir || prepared.buildDir), `-DSDKCONFIG=${cmakeValue(prepared.sdkconfigFile)}`, `-DSDKCONFIG_DEFAULTS=${cmakeValue(prepared.defaultsArg || prepared.defaultsFile)}`)
  return args
}

function runInTarget(command, args, { cwd, env, dryRun, verbose, label, logFile, stdout, stderr, failureCode = ExitCode.buildFailed }) {
  return runQuiet(command, args, { cwd, env, dryRun, verbose, label, logFile, stdout, stderr, failureCode })
}

// A build directory belongs to the CMake project it was configured from, and
// CMake refuses to reuse it for another ("does not match the source used to
// generate cache"). When a target's project changes (a board moved onto another
// base project, a renamed checkout), its cache goes and configure starts the
// directory afresh.
export function dropCacheFromOtherSource(buildDir, sourceDir) {
  const cacheFile = path.join(buildDir, 'CMakeCache.txt')
  if (!existsSync(cacheFile)) return false
  const home = /^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m.exec(readFileSync(cacheFile, 'utf8'))?.[1]
  const real = (dir) => (existsSync(dir) ? realpathSync(dir) : path.resolve(dir))
  if (!home || real(home) === real(sourceDir)) return false
  rmSync(cacheFile, { force: true })
  rmSync(path.join(buildDir, 'CMakeFiles'), { recursive: true, force: true })
  return true
}

// App capability flags are CMake cache entries. Reconfigure only when those
// inputs change; ordinary source/CMake dependency changes remain the build
// system's responsibility. This retains Ninja's sub-second no-op.
//
// The package directories are inputs too. The CMake project reads them from
// the environment when it configures and writes them into the build rules, so
// a directory that then moves (GEA_COMPILER_DIR pointed at another compiler,
// a package reinstalled elsewhere) kept building with the old one: `gea flash`
// reported success and flashed the image the previous compiler had produced.
const configuredPackageDirs = ['GEA_COMPILER_DIR', 'GEA_CORE_DIR', 'GEA_ENGINE_DIR', 'GEA_HOST_DIR', 'GEA_ELEMENTS_DIR', 'GEA_PLUGIN_DIR', 'GEA_CHIPS_DIR', 'GEA_TARGETS_ROOT']
export async function ensureConfigured({ idf, prepared, env, dryRun = false, verbose = false, stdout, stderr = console.error }) {
  if (!dryRun) dropCacheFromOtherSource(prepared.binaryDir || prepared.buildDir, prepared.targetDir)
  const signatureFile = path.join(prepared.buildDir, '.gea-configure-args')
  const signature = [`IDF_PATH=${idf.idfDir}`, `IDF_PYTHON_ENV_PATH=${idf.pythonEnv}`, `-DSDKCONFIG=${prepared.sdkconfigFile}`, `-DSDKCONFIG_DEFAULTS=${prepared.defaultsArg || prepared.defaultsFile}`, ...prepared.idfArgs, ...(prepared.sourceSet || []), ...configuredPackageDirs.filter((name) => env?.[name]).map((name) => `${name}=${env[name]}`)].join('\n') + '\n'
  if (existsSync(path.join(prepared.buildDir, 'CMakeCache.txt')) && existsSync(signatureFile) && readFileSync(signatureFile, 'utf8') === signature) {
    return false
  }
  const { command, args } = idfPyCommand(idf, [...configureArguments(prepared, env), ...prepared.idfArgs, 'reconfigure'])
  await runInTarget(command, args, {
    cwd: prepared.targetDir,
    env,
    dryRun,
    verbose,
    label: 'Configuring ESP-IDF',
    logFile: path.join(prepared.buildDir, 'gea-configure.log'),
    stdout,
    stderr
  })
  if (!dryRun) {
    mkdirSync(prepared.buildDir, { recursive: true })
    const tmp = `${signatureFile}.tmp.${process.pid}`
    writeFileSync(tmp, signature)
    renameSync(tmp, signatureFile)
  }
  return true
}

export function buildJobs(env) {
  const jobs = env.GEA_IDF_JOBS || '8'
  if (!/^[1-9]\d*$/.test(jobs)) fail(`GEA_IDF_JOBS must be a positive integer (got '${jobs}').`, ExitCode.usage)
  return jobs
}

// Opt-in workspace-wide serialization for benchmark-grade builds
// (GEA_SERIALIZE_HEAVY_BUILDS=1). Concurrent builds are the normal workflow;
// the lock only exists so a measurement is not taken beside another compile.
export function acquireHeavyBuildLock({ ctx, env, label, stderr }) {
  if (env.GEA_SERIALIZE_HEAVY_BUILDS !== '1') return () => {}
  const lockPath = env.GEA_HEAVY_BUILD_LOCK_PATH || path.join(ctx.buildRoot, '.heavy-build.lock')
  mkdirSync(path.dirname(lockPath), { recursive: true })
  const contents = `pid=${process.pid}\nkind=esp32\nlabel=${label}\nstarted_at=${new Date().toISOString()}\n`
  for (;;) {
    try {
      writeFileSync(lockPath, contents, { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const owner = readFileSync(lockPath, 'utf8')
      const pid = Number(owner.match(/^pid=(\d+)$/m)?.[1])
      let live = false
      try {
        process.kill(pid, 0)
        live = Number.isFinite(pid)
      } catch {
        live = false
      }
      if (live) {
        warn(stderr, `Another heavyweight build is already using this workspace:\n${owner.trim()}\n(lock: ${lockPath})`)
        fail('Heavy-build lock is held; retry when that build finishes or unset GEA_SERIALIZE_HEAVY_BUILDS.', ExitCode.buildFailed)
      }
      unlinkSync(lockPath)
    }
  }
  return () => {
    try {
      if (readFileSync(lockPath, 'utf8') === contents) unlinkSync(lockPath)
    } catch {
      // already gone
    }
  }
}

export async function buildEsp32Firmware({ ctx, selection, app = null, env = ctx.env || process.env, bleOta = false, dryRun = false, verbose = false, stdout = console.log, stderr = console.error, configureOnly = false, output = '' }) {
  // On a terminal the toolchain, target and capability lines fold into one
  // dim line; the spinner labels name each phase.
  const quiet = quietSteps(env, verbose)
  const detail = quiet ? () => {} : stdout
  const idf = requireEspIdf(env, detail, selection)
  const prepared = prepareEsp32Build({ ctx, selection, app, env: idf.env, log: detail, bleOta, dryRun })
  prepared.targetDir = selection.targetDir
  if (quiet) hint(stdout, buildSummaryLine(idf, selection, prepared.capabilities))

  let identity
  const buildEnv = { ...prepared.childEnv }
  const release = acquireHeavyBuildLock({ ctx, env: buildEnv, label: app ? `${selection.target} app=${app.id}` : selection.target, stderr })
  try {
    if (!dryRun) bindManagedComponents(selection.targetDir, prepared.binaryDir || prepared.buildDir)
    if (configureOnly) {
      detail(`Configuring target ${selection.idfTarget || 'esp32s3'}...`)
      await ensureConfigured({ idf, prepared, env: buildEnv, dryRun, verbose, stdout, stderr })
      return prepared
    }

    detail(app ? `Building firmware for app '${app.id}' in ${prepared.buildDir}...` : 'Building firmware...')
    await ensureConfigured({ idf, prepared, env: buildEnv, dryRun, verbose, stdout, stderr })
    if (!dryRun && prepared.geapp) {
      identity = configureGeapp(ctx, prepared, selection, app)
      detail(`GeaOS ${identity.version}: ${identity.sdk.targetKey} ABI ${identity.sdk.abi}`)
    }
    const build = (label) => runInTarget('cmake', ['--build', prepared.binaryDir, '--parallel', buildJobs(buildEnv)], {
      cwd: selection.targetDir,
      env: buildEnv,
      dryRun,
      verbose,
      label,
      logFile: path.join(prepared.buildDir, 'gea-build.log'),
      stdout,
      stderr
    })
    // A Home's export tables are sized from what its last link needed; when
    // they changed size (the first link, or Home outgrew them), it is
    // compiled and linked once more at the new size.
    let buildError
    try {
      await build('Building firmware')
    } catch (error) {
      buildError = error
    }
    // Sizing writes the new header. Calling it twice after an overflow
    // would leave the previous .bin beside the failed link's ELF.
    if (!dryRun && await homeTablesResized(ctx, prepared.binaryDir)) await build("Sizing Home's export tables")
    else if (buildError) throw buildError
  } finally {
    release()
  }

  if (identity) writeGeappSdk(prepared.binaryDir, identity)
  if (!dryRun && app && await bundleGeapps({ ctx, selection, app, env, prepared, stdout, stderr })) {
    // The bundle changed: link it into Home (only the embedded data and the
    // link step rebuild).
    const again = acquireHeavyBuildLock({ ctx, env: buildEnv, label: `${selection.target} app=${app.id} (bundle)`, stderr })
    try {
      await runInTarget('cmake', ['--build', prepared.binaryDir, '--parallel', buildJobs(buildEnv)], {
        cwd: selection.targetDir,
        env: buildEnv,
        dryRun,
        verbose,
        label: 'Linking the bundled apps into Home',
        logFile: path.join(prepared.buildDir, 'gea-build.log'),
        stdout,
        stderr
      })
    } finally {
      again()
    }
    if (identity) writeGeappSdk(prepared.binaryDir, identity)
  }

  if (!dryRun && prepared.overclock) verifyClocks(readFileSync(prepared.sdkconfigFile, 'utf8'), prepared.overclock)
  publishEsp32Output({ ctx, app, images: prepared.images, output, dryRun, stdout })
  return prepared
}

// True when a Home's export and layout tables were resized from its last
// link (targets/esp32/geapp/home-exports.mjs), so it must build again.
async function homeTablesResized(ctx, binaryDir) {
  const header = path.join(binaryDir, 'geapp-generated', 'geapp_table_capacity.h')
  if (!existsSync(header)) return false
  const elf = readdirSync(binaryDir).find((name) => name.endsWith('.elf'))
  if (!elf) return false
  const { sizeHomeTables } = await import(pathToFileURL(path.join(ctx.targetsRoot, 'targets', 'esp32', 'geapp', 'home-exports.mjs')).href)
  return sizeHomeTables(path.join(binaryDir, elf), header)
}

// Builds each app in Home's gea.targets.esp32.geapp.bundle against the Home
// just built (signed like any other package) and writes the bundle Home
// embeds. True when its bytes changed, so Home must link again.
async function bundleGeapps({ ctx, selection, app, env, prepared, stdout, stderr }) {
  const ids = embeddedGeappBundleIds(appTargetConfig(app, 'esp32', selection.target)?.geapp)
  if (!ids.length) return false
  const { buildGeapp } = await import('./geapp.mjs')
  const apps = []
  for (const id of ids) {
    const bundledApp = findAppById(ctx, id)
    if (!bundledApp) fail(`gea.targets.esp32.geapp.bundle names ${id}, which is not an app in this project.`, ExitCode.usage)
    const { geappFile } = await buildGeapp({ ctx, selection, app: bundledApp, env, homeId: app.id, stdout, stderr })
    apps.push({ id, data: readFileSync(geappFile) })
  }
  const bundleFile = geappBundleFile(prepared.binaryDir || prepared.buildDir)
  const bytes = encodeGeappBundle(apps)
  if (existsSync(bundleFile) && readFileSync(bundleFile).equals(bytes)) return false
  mkdirSync(path.dirname(bundleFile), { recursive: true })
  writeFileSync(bundleFile, bytes)
  stdout(`[geapp] Home bundles ${ids.join(', ')} (${Math.ceil(bytes.length / 1024)} KB)`)
  return true
}

// The application image under a name the app chooses, so people handing the
// firmware on never have to dig through the build tree for gea_embedded.bin.
// --output (relative to the working directory) wins over the app's
// gea.targets.esp32.output (relative to the app).
export function resolveEsp32Output({ ctx, app, output = '' }) {
  if (output === true) fail('--output needs a file path, e.g. --output build/firmware.bin', ExitCode.usage)
  if (output) return path.resolve(ctx.cwd, output)
  const declared = app ? appTargetConfig(app, 'esp32').output : ''
  return declared && app ? path.join(app.root, declared) : ''
}

export function publishEsp32Output({ ctx, app, images, output = '', dryRun = false, stdout = console.log }) {
  const file = resolveEsp32Output({ ctx, app, output })
  if (!file) return ''
  if (dryRun) {
    stdout(`[dry-run] copy ${images.app} -> ${file}`)
    return file
  }
  if (!existsSync(images.app)) fail(`The build produced no application image at ${images.app}.`, ExitCode.buildFailed)
  mkdirSync(path.dirname(file), { recursive: true })
  copyFileSync(images.app, file)
  stdout(`Firmware image: ${path.relative(ctx.cwd, file) || file}`)
  return file
}

function buildSummaryLine(idf, selection, capabilities) {
  const flags = ['network', 'ble', 'audio'].map((name) => `${name}=${capabilities[name] ? 1 : 0}`).join(' ')
  return `ESP-IDF ${idf.version?.full || 'unknown'} · ${selection.target} · ${flags}`
}

export function fullCleanEsp32({ ctx, selection, app = null, env = ctx.env || process.env, stdout = console.log }) {
  const dir = app ? esp32BuildDir(ctx, selection, app.id, env) : path.join(ctx.buildRoot, selection.target)
  stdout(`Removing build artifacts in ${dir}...`)
  for (const binaryDir of linkedBinaryDirs(dir, env)) rmSync(binaryDir, { recursive: true, force: true })
  spawnSync('rm', ['-rf', dir], { stdio: 'inherit' })
}
