import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { writePartitionTable } from '../esp32/partitions-from-manifest.mjs'

// A composed board: a JSON definition (chips from @geastack/chips plus pins
// and buses) that extends a built-in base target. The CLI turns it into a
// generated board.h + target.cmake inside the app's build directory before
// IDF configures, so the target project only ever includes generated files.

// Each base is a target project that includes the generated files, keyed by
// the `extends` a definition names, with the MCU it runs on.
const supportedBases = { 'esp32-s3': 'esp32s3', 'esp32-p4': 'esp32p4', 'esp32-s31': 'esp32s31' }

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`)
  return value
}

function array(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`)
  return value
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string.`)
  return value.trim()
}

function integer(value, label, { min = 0, max = 48 } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer from ${min} through ${max}.`)
  }
  return value
}

// The panel's outline: 'square' (the default), 'round' for a circular panel,
// or the radius of its rounded corners in physical pixels. Apps that draw
// near the edges (a status bar) keep clear of it.
function corners(value, label) {
  if (value === undefined || value === null || value === 'square' || value === 0) return 'square'
  if (value === 'round') return 'round'
  if (Number.isInteger(value) && value > 0 && value <= 2048) return value
  throw new Error(`${label} must be 'square', 'round' or a corner radius in pixels.`)
}

function boolean(value, label, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 1 || value === '1' || value === 'yes') return true
  if (value === 'false' || value === 0 || value === '0' || value === 'no') return false
  throw new Error(`${label} must be true or false.`)
}

// The highest GPIO of the MCU being normalized: GPIO0-48 on the S3, 0-54 on
// the P4, 0-61 on the S31. Set once per definition, before any pin is read.
const maxGpioByMcu = { esp32s3: 48, esp32p4: 54, esp32s31: 61 }
let maxGpio = maxGpioByMcu.esp32s3

function pin(value, label, { optional = false } = {}) {
  if (optional && (value === null || value === undefined || value === 'none')) return -1
  return integer(value, label, { max: maxGpio })
}

function exact(value, expected, label) {
  const actual = text(value, label).toLowerCase()
  if (actual !== expected) {
    throw new Error(`${label} '${actual}' is not supported. Supported value: ${expected}.`)
  }
  return actual
}

export function loadChipCatalogFromDir(chipsDir) {
  const packageDir = text(chipsDir, 'chips package directory')
  const catalogPath = path.join(packageDir, 'catalog.json')
  if (!existsSync(catalogPath)) throw new Error(`Chip catalog not found: ${catalogPath}`)
  const catalog = object(JSON.parse(readFileSync(catalogPath, 'utf8')), 'Chip catalog')
  if (catalog.schemaVersion !== 1) throw new Error(`Unsupported chip catalog schema: ${catalog.schemaVersion}`)
  return object(catalog.chips, 'Chip catalog entries')
}

function selectedChip(chips, role, category, adapter, mcu, catalog) {
  const selection = object(chips[role], `chips.${role}`)
  const driver = text(selection.driver || selection.controller, `chips.${role}.driver`).toLowerCase()
  const descriptor = object(catalog[driver], `Catalog entry for '${driver}'`)
  if (descriptor.category !== category) {
    throw new Error(`Chip '${driver}' is a ${descriptor.category}, so it cannot fill the ${role} role.`)
  }
  const interfaceName = text(selection.interface, `chips.${role}.interface`).toLowerCase()
  if (!Array.isArray(descriptor.interfaces) || !descriptor.interfaces.includes(interfaceName)) {
    throw new Error(`Chip '${driver}' does not support the '${interfaceName}' interface.`)
  }
  // A chip reached over a second interface (a CO5300 on MIPI-DSI as well as
  // QSPI) has its own binding for it under the adapter's `interfaces`; the
  // adapter's own entry is the chip's first interface.
  const adapterEntry = descriptor.adapters?.[adapter]
  const adapterInfo = adapterEntry?.interfaces?.[interfaceName] ?? adapterEntry
  if (!adapterInfo) throw new Error(`Chip '${driver}' has no ${adapter} binding in the installed catalog.`)
  if (Array.isArray(adapterInfo.mcus) && !adapterInfo.mcus.includes(mcu)) {
    throw new Error(`Chip '${driver}' does not support MCU '${mcu}' through ${adapter}.`)
  }
  return {
    ...selection,
    driver,
    interface: interfaceName,
    nativeSources: Array.isArray(adapterInfo.sources) ? adapterInfo.sources : Array.isArray(descriptor.sources) ? descriptor.sources : [],
    bindingSources: Array.isArray(adapterInfo.bindingSources) ? adapterInfo.bindingSources : [],
    // ESP-IDF components the binding includes headers from beyond what the
    // base already links (the LEDC driver for a PWM backlight, say).
    requires: Array.isArray(adapterInfo.requires) ? adapterInfo.requires : []
  }
}

// A role a board simply does not have. Omitting the key — or spelling it
// `null` / `"none"` — means "this board has no chip in that role", which is the
// normal case for a bare module: a headless devkit has no display, no touch
// panel, no PMIC, no IMU and no codec. Every role is optional so that the
// composition describes the hardware instead of a fixed five-chip shape.
function absent(value) {
  return value === undefined || value === null || value === 'none'
}

function optionalChip(chips, role, category, adapter, mcu, catalog) {
  if (absent(chips[role])) return null
  return selectedChip(chips, role, category, adapter, mcu, catalog)
}

// A board with no panel still renders into a canvas: the framework's Display is
// canvas-backed everywhere (this is exactly how the native test host runs), so
// A board with no panel can still draw: `canvas` asks for an offscreen surface,
// PSRAM-resident, which the app renders into and a screenshot can read over OTA.
// That is what "headless" means here -- nothing is transmitted, not nothing is
// drawn.
//
// Declaring no canvas is the other thing, and it is not the same: the board has
// no display at all. Nothing sizes a surface because there is no surface, and
// the runtime builds no framebuffer, no app tree and no frame loop. A bare
// module gets what its hardware says it has, the same way it gets no PMIC
// driver -- not an emulated panel it can never show anyone.
function headlessCanvas(definition) {
  if (absent(definition.canvas)) return null
  const canvas = object(definition.canvas, 'canvas')
  return {
    width: integer(canvas.width, 'canvas.width', { min: 1, max: 4096 }),
    height: integer(canvas.height, 'canvas.height', { min: 1, max: 4096 })
  }
}

export function normalizeCustomTarget(raw, catalog) {
  const definition = object(raw, 'Target definition')
  const id = text(definition.id, 'id')
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) throw new Error('id may contain lowercase letters, digits, dots, underscores, and hyphens.')
  const base = text(definition.extends, 'extends')
  if (!Object.hasOwn(supportedBases, base)) throw new Error(`extends must be one of ${Object.keys(supportedBases).join(', ')}, not '${base}'.`)
  const mcu = exact(definition.mcu, supportedBases[base], 'mcu')
  const p4 = mcu === 'esp32p4'
  const s31 = mcu === 'esp32s31'
  maxGpio = maxGpioByMcu[mcu]
  const adapter = definition.adapter ? exact(definition.adapter, 'esp32-idf', 'adapter') : 'esp32-idf'
  const chips = absent(definition.chips) ? {} : object(definition.chips, 'chips')
  const display = optionalChip(chips, 'display', 'display', adapter, mcu, catalog)
  const touch = optionalChip(chips, 'touch', 'touch', adapter, mcu, catalog)
  const power = optionalChip(chips, 'power', 'power', adapter, mcu, catalog)
  const imu = optionalChip(chips, 'imu', 'imu', adapter, mcu, catalog)
  const audio = optionalChip(chips, 'audio', 'audio', adapter, mcu, catalog)
  // A battery-backed real-time clock: the system clock's source at boot.
  const rtc = optionalChip(chips, 'rtc', 'rtc', adapter, mcu, catalog)
  // An I/O expander is not a peripheral of its own: it is where a board puts
  // the slow control lines (backlight enable, touch reset, panel reset) it ran
  // out of GPIOs for. The chips that need those lines look them up here.
  const expander = optionalChip(chips, 'expander', 'expander', adapter, mcu, catalog)
  const buses = absent(definition.buses) ? {} : object(definition.buses, 'buses')
  const storage = absent(definition.storage) ? {} : object(definition.storage, 'storage')
  const controls = absent(definition.controls) ? {} : object(definition.controls, 'controls')
  const microSD = absent(storage.microSD) ? null : object(storage.microSD, 'storage.microSD')
  const launcherButton = absent(controls.launcherButton) ? null : object(controls.launcherButton, 'controls.launcherButton')
  // A knob whose detents close one of two switches, one per direction (the
  // Waveshare P4 knob), as opposed to a quadrature encoder.
  const knob = absent(controls.knob) ? null : object(controls.knob, 'controls.knob')
  // A vibration motor behind an H-bridge driver.
  const haptics = absent(controls.haptics) ? null : object(controls.haptics, 'controls.haptics')

  // The I2C bus is only required by the chips that sit on it. A board that
  // selects none of them does not need to invent pins for a bus nothing drives.
  const i2cChips = [
    [touch, 'chips.touch'],
    [power, 'chips.power'],
    [imu, 'chips.imu'],
    [rtc, 'chips.rtc'],
    [expander, 'chips.expander']
  ].filter(([chip]) => chip && chip.interface === 'i2c')
  // A codec is configured over I2C; a bare I2S amplifier (NS4168) has no
  // control bus at all, only the I2S lines and an enable.
  const audioHasCodec = audio !== null && audio.driver === 'es8311'
  // A codec may sit on a control bus of its own, apart from the touch panel's.
  const audioI2c = audioHasCodec && !absent(audio.i2c) ? object(audio.i2c, 'chips.audio.i2c') : null
  if (audioHasCodec && !audioI2c) i2cChips.push([audio, 'chips.audio (codec control)'])
  if (absent(buses.i2c) && i2cChips.length > 0) {
    throw new Error(`buses.i2c is required because ${i2cChips.map(([, label]) => label).join(', ')} ${i2cChips.length > 1 ? 'are' : 'is'} on the I2C bus.`)
  }
  const i2c = absent(buses.i2c) ? null : object(buses.i2c, 'buses.i2c')

  const displayPins = display ? object(display.pins, 'chips.display.pins') : null
  if (!absent(touch?.i2cHz) && touch.driver !== 'gt911') throw new Error('chips.touch.i2cHz requires the GT911 binding.')
  const touchPins = touch ? (absent(touch.pins) ? {} : object(touch.pins, 'chips.touch.pins')) : null
  const audioPins = audio ? object(audio.pins, 'chips.audio.pins') : null
  const storagePins = microSD ? object(microSD.pins, 'storage.microSD.pins') : null

  // Two kinds of panel: a controller-driven QSPI AMOLED (the base's own kind)
  // and a bare parallel RGB panel scanned out by the S3's LCD peripheral. They
  // share nothing but a size, so each carries its own pins and parameters.
  const displayInterface = display ? display.interface : ''
  if (display && !['qspi', 'rgb', 'mipi-dsi'].includes(displayInterface)) {
    throw new Error(`chips.display.interface '${displayInterface}' is not supported by the ${base} base. Supported values: qspi, rgb, mipi-dsi.`)
  }
  const spiHost = display && displayInterface === 'qspi' ? String(display.spiHost ?? 'spi2').toLowerCase() : 'spi2'
  // MIPI-DSI is the P4's own panel interface (the S3 and S31 have no DSI).
  const supportedDisplayInterfaces = p4 ? ['rgb', 'mipi-dsi'] : ['qspi', 'rgb']
  if (display && !supportedDisplayInterfaces.includes(displayInterface)) throw new Error(`chips.display.interface '${displayInterface}' is not supported by the ${base} base. Supported values: ${supportedDisplayInterfaces.join(', ')}.`)
  if (display && displayInterface === 'qspi' && !['spi2', 'spi3'].includes(spiHost)) throw new Error("chips.display.spiHost must be 'spi2' or 'spi3'.")
  // Glass mounted upside down. The binding turns the panel's memory around and
  // display.cpp uploads bottom-up, so the write still runs with the scan.
  const displayRotation = displayInterface === 'qspi' ? Number(display.rotation ?? 0) : 0
  if (![0, 180].includes(displayRotation)) throw new Error(`chips.display.rotation must be 0 or 180, not '${display.rotation}'.`)
  if (displayRotation && display.driver !== 'gc9b72') throw new Error('chips.display.rotation currently requires the gc9b72 binding.')
  if (displayInterface === 'qspi' && !absent(displayPins.backlight) && display.driver !== 'gc9b72') {
    throw new Error('chips.display.pins.backlight on a QSPI display currently requires the gc9b72 binding.')
  }
  const expanderOutputs = expander ? (absent(expander.outputs) ? {} : object(expander.outputs, 'chips.expander.outputs')) : null
  const expanderMaxPin = ['tca9554', 'pca9557', 'elecrow_board_control'].includes(expander?.driver) ? 7 : expander?.driver === 'ch422g' ? 11 : expander?.driver === 'm5ioe1' ? 13 : 15
  // Most expanders are 8 lines wide; the M5IOE1 has 14, so its masks are 14 bits.
  const expanderMaskMax = expander?.driver === 'm5ioe1' ? 0x3fff : 255
  const expanderPin = (value, label) => (absent(value) ? -1 : integer(value, label, { min: 0, max: expanderMaxPin }))
  const audioExpanderLines = audio && !audioHasCodec && !absent(audio.expander) ? object(audio.expander, 'chips.audio.expander') : {}
  if (Object.keys(audioExpanderLines).length > 0 && !expander) throw new Error('chips.audio.expander names expander lines, but the board has no chips.expander.')
  const audioExpander = {
    shutdown: expanderPin(audioExpanderLines.shutdown, 'chips.audio.expander.shutdown'),
    mute: expanderPin(audioExpanderLines.mute, 'chips.audio.expander.mute')
  }

  // Flash size and the partition table are board geometry, not app policy: a
  // module with 16MB of flash cannot borrow its base's 32MB layout, and every
  // app built for it would otherwise inherit a table that does not fit. Both
  // stay optional — a board whose flash matches its base needs neither.
  const flashSize = absent(definition.flashSize) ? '' : text(definition.flashSize, 'flashSize')
  if (flashSize && !/^\d+MB$/i.test(flashSize)) throw new Error(`flashSize must look like '16MB', not '${flashSize}'.`)
  // How the flash chip is wired: a module with all four data lines routed
  // (most WROOM parts) runs QIO, which fetches code twice as fast as DIO.
  const flashModes = ['qio', 'qout', 'dio', 'dout']
  const flashMode = absent(definition.flashMode) ? '' : text(definition.flashMode, 'flashMode').toLowerCase()
  if (flashMode && !flashModes.includes(flashMode)) throw new Error(`flashMode must be one of ${flashModes.join(', ')}, not '${flashMode}'.`)
  // The flash clock in MHz. Optional: a board leaves it to its base unless
  // its PSRAM clock needs a flash clock that divides the shared MSPI core.
  const flashFreqs = [20, 26, 40, 80, 120]
  const flashFreq = absent(definition.flashFreq) ? 0 : Number(definition.flashFreq)
  if (flashFreq && !flashFreqs.includes(flashFreq)) throw new Error(`flashFreq must be one of ${flashFreqs.join(', ')}, not '${definition.flashFreq}'.`)
  const partitions = absent(definition.partitions) ? null : object(definition.partitions, 'partitions')
  // The P4's silicon revision, by major version. ESP-IDF builds either for
  // revisions below 3.0 or for 3.0 and later, never both, and the bootloader
  // of one refuses the other chip. The base defaults to the v1.x boards.
  const chipRevision = absent(definition.chipRevision) ? 0 : Number(definition.chipRevision)
  if (chipRevision && !p4) throw new Error('chipRevision is only meaningful on the esp32-p4 base.')
  if (chipRevision && ![1, 3].includes(chipRevision)) throw new Error(`chipRevision must be 1 (v1.x) or 3 (v3.x), not '${definition.chipRevision}'.`)
  // A v1.x board whose core supply cannot hold the default 360 MHz runs the
  // CPU at 320 MHz. ESP-IDF has no such choice; the P4 layer sets it at boot.
  const cpuFreq = absent(definition.cpuFreq) ? 0 : Number(definition.cpuFreq)
  if (cpuFreq && !(p4 && chipRevision === 1)) throw new Error('cpuFreq is only meaningful on the esp32-p4 base with chipRevision 1.')
  if (cpuFreq && cpuFreq !== 320) throw new Error(`cpuFreq must be 320 or left out for the default 360, not '${definition.cpuFreq}'.`)

  // Which physical port the log comes out of is the module's wiring, not the
  // base's. A devkit reached through a USB-UART bridge and one with its native
  // USB-Serial/JTAG plugged in are different boards, and inheriting the wrong
  // one produces firmware that runs perfectly while appearing completely dead.
  const console = absent(definition.console) ? null : object(definition.console, 'console')
  const consoleTransports = ['usb-serial-jtag', 'uart', 'none']
  const consoleTransport = console && !absent(console.transport) ? text(console.transport, 'console.transport').toLowerCase() : ''
  if (consoleTransport && !consoleTransports.includes(consoleTransport)) {
    throw new Error(`console.transport must be one of ${consoleTransports.join(', ')}, not '${consoleTransport}'.`)
  }
  const consoleBaud = console && !absent(console.baud) ? integer(console.baud, 'console.baud', { min: 9600, max: 921600 }) : 0
  const consoleUart = console && !absent(console.uart) ? integer(console.uart, 'console.uart', { min: 0, max: 2 }) : 0

  // PSRAM wiring is the module's too, and getting it wrong is worse than the
  // console: octal settings on a quad-wired part do not fail cleanly, they
  // bring up a device that reports the wrong size and corrupts under load.
  const psram = absent(definition.psram) ? null : object(definition.psram, 'psram')
  // The P4's PSRAM is in the package (16-line HEX, 200MHz), not a module
  // choice: the base configures it, and the S3's octal/quad knobs mean nothing.
  // Running code from it (xip) is still the board's call.
  if (psram && p4 && Object.keys(psram).some((key) => key !== 'xip' && !key.startsWith('_'))) {
    throw new Error('psram on the esp32-p4 base takes only xip: its PSRAM is in-package and the base sets it up.')
  }
  // The S31's octal PSRAM runs from its own MSPI clock (250MHz) with dedicated
  // pins; the S3's speed and mode choices do not apply, and the base sets it up.
  if (psram && s31) throw new Error('psram is not configurable on the esp32-s31 base: the base sets up its octal PSRAM.')
  const psramModes = ['octal', 'quad', 'none']
  const psramMode = psram && !absent(psram.mode) ? text(psram.mode, 'psram.mode').toLowerCase() : ''
  if (psramMode && !psramModes.includes(psramMode)) {
    throw new Error(`psram.mode must be one of ${psramModes.join(', ')}, not '${psramMode}'.`)
  }
  const psramSpeed = psram && !absent(psram.speed) ? integer(psram.speed, 'psram.speed', { min: 40, max: 120 }) : 0
  // Run code and read-only data from PSRAM instead of flash. Flash and PSRAM
  // share one bus on the S3, so an instruction-cache miss holds PSRAM off; a
  // parallel RGB panel's scanout (which reads PSRAM in real time) then drifts.
  if (psram && !absent(psram.xip) && typeof psram.xip !== 'boolean') throw new Error('psram.xip must be true or false.')
  const psramXip = Boolean(psram?.xip)
  if (psramSpeed && ![40, 80, 120].includes(psramSpeed)) {
    throw new Error(`psram.speed must be 40, 80 or 120 MHz, not ${psramSpeed}.`)
  }

  // The P4's L2 cache: the vendor firmware's size and line length (IDF's
  // default is 128 KB with 64-byte lines). A board whose frames and display
  // lists live in PSRAM is measured faster on the larger cache, but a panel
  // that scans PSRAM in real time can underrun on 128-byte lines (the
  // CrowPanel 5.0), so it is the board's setting, not the base's.
  const cache = absent(definition.cache) ? null : object(definition.cache, 'cache')
  if (cache && !p4) throw new Error('cache is only configurable on the esp32-p4 base.')
  const l2SizeKb = cache && !absent(cache.l2SizeKb) ? integer(cache.l2SizeKb, 'cache.l2SizeKb', { min: 128, max: 512 }) : 0
  if (l2SizeKb && ![128, 256, 512].includes(l2SizeKb)) throw new Error(`cache.l2SizeKb must be 128, 256 or 512, not ${l2SizeKb}.`)
  const l2LineBytes = cache && !absent(cache.l2LineBytes) ? integer(cache.l2LineBytes, 'cache.l2LineBytes', { min: 64, max: 128 }) : 0
  if (l2LineBytes && ![64, 128].includes(l2LineBytes)) throw new Error(`cache.l2LineBytes must be 64 or 128, not ${l2LineBytes}.`)

  const panel = displayInterface === 'qspi' && !absent(display.panel) ? object(display.panel, 'chips.display.panel') : null
  if (panel && !['co5300', 'sh8601'].includes(display.driver)) throw new Error('Panel startup settings currently support co5300 and sh8601 bindings.')
  if (displayInterface !== 'qspi' && display?.panel !== undefined) throw new Error('Panel startup settings require a QSPI display.')
  const panelConfig = panel ? {
    ...(panel.minChunkRows === undefined ? {} : { minChunkRows: integer(panel.minChunkRows, 'panel.minChunkRows', { min: 1, max: 2 }) }),
    ...(panel.transferMode === undefined ? {} : { transferMode: (() => { if (!['bitmap', 'stream', 'cs-held'].includes(panel.transferMode)) throw new Error('panel.transferMode must be bitmap, stream or cs-held.'); return panel.transferMode })() }),
    ...(panel.xGap === undefined ? {} : { xGap: integer(panel.xGap, 'panel.xGap', { min: 0, max: 4095 }) }),
    ...(panel.yGap === undefined ? {} : { yGap: integer(panel.yGap, 'panel.yGap', { min: 0, max: 4095 }) }),
    ...(panel.initCommands === undefined ? {} : { initCommands: (() => {
      if (!Array.isArray(panel.initCommands) || !panel.initCommands.length || panel.initCommands.length > 256) throw new Error('panel.initCommands must contain 1 through 256 commands.')
      return panel.initCommands.map((entry, index) => {
        object(entry, `panel.initCommands[${index}]`)
        const data = entry.data ?? []
        if (!Array.isArray(data) || data.length > 32) throw new Error('Panel command data must contain at most 32 bytes.')
        return { command: integer(entry.command, 'panel command', { min: 0, max: 255 }), data: data.map(value => integer(value, 'panel data', { min: 0, max: 255 })), delayMs: integer(entry.delayMs ?? 0, 'panel delayMs', { min: 0, max: 65535 }) }
      })
    })() })
  } : null

  const controller = display && !absent(display.controller) ? object(display.controller, 'chips.display.controller') : null
  if (controller && (displayInterface !== 'rgb' || !expander)) throw new Error('RGB controller initialization requires an I/O expander.')
  const byte = (value, label) => integer(value, label, { min: 0, max: 255 })
  const controllerConfig = controller ? {
    cs: expanderPin(controller.cs, 'controller.cs'),
    clock: expanderPin(controller.clock, 'controller.clock'),
    data: expanderPin(controller.data, 'controller.data'),
    reset: expanderPin(controller.reset, 'controller.reset'),
    addressSelect: expanderPin(controller.addressSelect, 'controller.addressSelect'),
    commands: Array.isArray(controller.commands) ? controller.commands.map((command, index) => {
      object(command, `controller.commands[${index}]`)
      if (!Array.isArray(command.data) || command.data.length > 32) throw new Error('Controller command data must be an array of at most 32 bytes.')
      return { command: byte(command.command, 'controller command'), data: command.data.map(value => byte(value, 'controller data')), delayMs: integer(command.delayMs ?? 0, 'controller delayMs', { min: 0, max: 1000 }) }
    }) : []
  } : null
  if (controllerConfig && (controllerConfig.cs < 0 || controllerConfig.clock < 0 || controllerConfig.data < 0 || !controllerConfig.commands.length)) throw new Error('Controller requires CS, clock, data and initialization commands.')

  if (controllerConfig) {
    const assigned = new Set()
    for (const [label, value] of Object.entries(controllerConfig)) {
      if (label === 'commands' || value < 0) continue
      if (assigned.has(value)) throw new Error(`Controller control pins overlap at expander pin ${value}.`)
      assigned.add(value)
    }
    for (const [label, value] of Object.entries(expanderOutputs)) {
      if (label.startsWith('_') || absent(value)) continue
      if (assigned.has(value)) throw new Error(`Controller pin overlaps expander.outputs.${label}.`)
    }
  }

  // A P4 has no radio: WiFi/BLE come from an ESP32-C6/C5 coprocessor on
  // SDIO, through esp_hosted. Its bus and reset line are board wiring.
  const wireless = absent(definition.wireless) ? null : object(definition.wireless, 'wireless')
  if (wireless && !p4) throw new Error('wireless (a hosted coprocessor) is only supported by the esp32-p4 base.')
  const wirelessPins = wireless ? object(wireless.pins, 'wireless.pins') : null
  const wirelessConfig = wireless ? (() => {
    exact(wireless.transport ?? 'sdio', 'sdio', 'wireless.transport')
    const stack = text(wireless.stack ?? 'esp-hosted', 'wireless.stack')
    if (!['esp-hosted', 'esp-extconn'].includes(stack)) throw new Error("wireless.stack must be 'esp-hosted' or 'esp-extconn'.")
    // esp-extconn: a plain ESP32 on SDIO that the host boots with Espressif's
    // firmware image and drives with its own WiFi stack (ESP_HOST_WIFI). The
    // host holds the coprocessor's enable line and its boot strap.
    if (stack === 'esp-extconn') {
      return {
        stack,
        coprocessor: text(wireless.coprocessor ?? 'esp32', 'wireless.coprocessor'),
        transport: 'sdio',
        slot: integer(wireless.slot ?? 1, 'wireless.slot', { min: 0, max: 1 }),
        busWidth: 4,
        enableActiveHigh: boolean(wireless.enableActiveHigh, 'wireless.enableActiveHigh', true),
        pins: {
          clk: pin(wirelessPins.clk, 'wireless.pins.clk'),
          cmd: pin(wirelessPins.cmd, 'wireless.pins.cmd'),
          d0: pin(wirelessPins.d0, 'wireless.pins.d0'),
          d1: pin(wirelessPins.d1, 'wireless.pins.d1'),
          d2: pin(wirelessPins.d2, 'wireless.pins.d2'),
          d3: pin(wirelessPins.d3, 'wireless.pins.d3'),
          enable: pin(wirelessPins.enable, 'wireless.pins.enable'),
          boot: pin(wirelessPins.boot, 'wireless.pins.boot')
        }
      }
    }
    const busWidth = integer(wireless.busWidth ?? 4, 'wireless.busWidth', { min: 1, max: 4 })
    if (![1, 4].includes(busWidth)) throw new Error('wireless.busWidth must be 1 or 4.')
    return {
      stack,
      coprocessor: text(wireless.coprocessor ?? 'esp32c6', 'wireless.coprocessor'),
      transport: 'sdio',
      slot: integer(wireless.slot ?? 1, 'wireless.slot', { min: 0, max: 1 }),
      busWidth,
      clockKhz: integer(wireless.clockKhz ?? 40000, 'wireless.clockKhz', { min: 400, max: 50000 }),
      resetActiveHigh: boolean(wireless.resetActiveHigh, 'wireless.resetActiveHigh', true),
      pins: {
        clk: pin(wirelessPins.clk, 'wireless.pins.clk'),
        cmd: pin(wirelessPins.cmd, 'wireless.pins.cmd'),
        d0: pin(wirelessPins.d0, 'wireless.pins.d0'),
        d1: busWidth === 4 ? pin(wirelessPins.d1, 'wireless.pins.d1') : -1,
        d2: busWidth === 4 ? pin(wirelessPins.d2, 'wireless.pins.d2') : -1,
        d3: busWidth === 4 ? pin(wirelessPins.d3, 'wireless.pins.d3') : -1,
        reset: pin(wirelessPins.reset, 'wireless.pins.reset', { optional: true })
      }
    }
  })() : null
  // Wired Ethernet on the chip's own MAC: an RMII PHY, its management bus
  // (MDC/MDIO), the 50MHz reference clock the PHY feeds back, and its reset.
  const ethernet = absent(definition.ethernet) ? null : object(definition.ethernet, 'ethernet')
  if (ethernet && !p4) throw new Error('ethernet (the internal MAC with an RMII PHY) is only supported by the esp32-p4 base.')
  const ethernetConfig = ethernet ? (() => {
    exact(ethernet.interface ?? 'rmii', 'rmii', 'ethernet.interface')
    const phy = text(ethernet.phy ?? 'generic', 'ethernet.phy').toLowerCase()
    if (!/^[a-z0-9]+$/.test(phy)) throw new Error(`ethernet.phy must be a PHY name such as ip101 or lan8720, not '${phy}'.`)
    const ethernetPins = object(ethernet.pins, 'ethernet.pins')
    return {
      phy,
      phyAddress: integer(ethernet.phyAddress ?? 1, 'ethernet.phyAddress', { min: 0, max: 31 }),
      pins: {
        mdc: pin(ethernetPins.mdc, 'ethernet.pins.mdc'),
        mdio: pin(ethernetPins.mdio, 'ethernet.pins.mdio'),
        refClock: pin(ethernetPins.refClock, 'ethernet.pins.refClock'),
        txEnable: pin(ethernetPins.txEnable, 'ethernet.pins.txEnable'),
        txd0: pin(ethernetPins.txd0, 'ethernet.pins.txd0'),
        txd1: pin(ethernetPins.txd1, 'ethernet.pins.txd1'),
        crsDv: pin(ethernetPins.crsDv, 'ethernet.pins.crsDv'),
        rxd0: pin(ethernetPins.rxd0, 'ethernet.pins.rxd0'),
        rxd1: pin(ethernetPins.rxd1, 'ethernet.pins.rxd1'),
        reset: pin(ethernetPins.reset, 'ethernet.pins.reset', { optional: true })
      }
    }
  })() : null
  // A MIPI-CSI camera: the sensor (an esp_cam_sensor driver), its mode, and
  // its SCCB control bus. Reset may be a GPIO or a board-control line.
  const camera = absent(definition.camera) ? null : object(definition.camera, 'camera')
  if (camera && !p4) throw new Error('camera is only supported by the esp32-p4 base.')
  const cameraConfig = camera ? (() => {
    exact(camera.interface ?? 'mipi-csi', 'mipi-csi', 'camera.interface')
    const sensor = text(camera.sensor, 'camera.sensor').toLowerCase()
    if (!/^[a-z0-9]+$/.test(sensor)) throw new Error(`camera.sensor must be an esp_cam_sensor name such as sc2336 or ov5647, not '${sensor}'.`)
    // Spelled exactly as the sensor's Kconfig spells it (the resolution keeps its lowercase x).
    const mode = absent(camera.mode) ? '' : text(camera.mode, 'camera.mode')
    if (mode && !/^[A-Za-z0-9_]+$/.test(mode)) throw new Error(`camera.mode must be the sensor's Kconfig mode name such as MIPI_RAW8_1024x600_30FPS, not '${mode}'.`)
    const sccb = object(camera.sccb, 'camera.sccb')
    const reset = absent(camera.reset) ? {} : object(camera.reset, 'camera.reset')
    if (!absent(reset.expander) && !expander) throw new Error('camera.reset.expander names an expander line, but the board has no chips.expander.')
    return {
      sensor,
      mode,
      width: integer(camera.width, 'camera.width', { min: 1, max: 4096 }),
      height: integer(camera.height, 'camera.height', { min: 1, max: 4096 }),
      // Sensor mounting relative to the panel, degrees counter-clockwise.
      rotation: (() => {
        const value = integer(camera.rotation ?? 0, 'camera.rotation', { min: 0, max: 270 })
        if (value % 90) throw new Error('camera.rotation must be 0, 90, 180 or 270.')
        return value
      })(),
      sccb: { sda: pin(sccb.sda, 'camera.sccb.sda'), scl: pin(sccb.scl, 'camera.sccb.scl') },
      reset: { pin: pin(reset.pin, 'camera.reset.pin', { optional: true }), expander: expanderPin(reset.expander, 'camera.reset.expander') }
    }
  })() : null

  // The USB-C socket's device port, apart from the one that flashes the board.
  const usb = absent(definition.usb) ? null : object(definition.usb, 'usb')
  if (usb && !s31) throw new Error('usb.device is only supported by the esp32-s31 base.')
  const usbConfig = usb ? { device: exact(usb.device, 'high-speed', 'usb.device') } : null

  // A board's own code beside its definition: a folder, named relative to the
  // definition, that the base builds with the board (see customTargetExtension).
  const extension = absent(definition.extension) ? '' : text(definition.extension, 'extension')
  if (extension && (path.isAbsolute(extension) || extension.split(/[\\/]/).includes('..'))) {
    throw new Error(`extension must name a folder beside the definition, not '${extension}'.`)
  }
  // A CST9220 answers to the CST9217 binding but speaks another protocol.
  const touchVariant = touch && !absent(touch.variant) ? text(touch.variant, 'chips.touch.variant').toLowerCase() : ''
  if (touchVariant && !(touch.driver === 'cst9217' && touchVariant === 'cst9220')) {
    throw new Error(`chips.touch.variant '${touchVariant}' is not known; the cst9217 binding takes 'cst9220'.`)
  }
  const i2cAddress = (chip, label) => (chip && !absent(chip.address) ? integer(chip.address, `${label}.address`, { min: 8, max: 119 }) : 0)
  const imuAddress = i2cAddress(imu, 'chips.imu')
  if (imuAddress && imu.driver !== 'bmi270') throw new Error('chips.imu.address requires the bmi270 binding.')
  const audioAddress = audioHasCodec ? i2cAddress(audio, 'chips.audio') : 0

  const microSD4Bit = microSD !== null && String(microSD.interface).toLowerCase() === 'sdmmc-4bit'
  if (microSD4Bit && !s31) throw new Error("storage.microSD.interface 'sdmmc-4bit' is only supported by the esp32-s31 base.")

  const target = {
    id,
    extends: base,
    adapter,
    mcu,
    flashSize: flashSize.toUpperCase(),
    flashMode,
    flashFreq,
    chipRevision,
    cpuFreq,
    partitions,
    extension,
    // Peripherals a board multiplexes onto the same GPIOs with a hardware
    // switch (a DIP switch or analog mux the firmware does not drive): only
    // one of each listed group is connected at a time, so their pins may
    // coincide. Anything not listed still has to own its pins outright.
    pinSharing: absent(definition.pinSharing) ? [] : array(definition.pinSharing, 'pinSharing').map((group, index) => {
      const roles = array(group, `pinSharing[${index}]`).map((role) => text(role, `pinSharing[${index}]`))
      for (const role of roles) {
        if (!pinRoles.includes(role)) throw new Error(`pinSharing[${index}] names '${role}'; the shareable roles are ${pinRoles.join(', ')}.`)
      }
      if (roles.length < 2) throw new Error(`pinSharing[${index}] needs at least two roles.`)
      return roles
    }),
    console: consoleTransport ? { transport: consoleTransport, baud: consoleBaud, uart: consoleUart } : null,
    wireless: wirelessConfig,
    ethernet: ethernetConfig,
    usb: usbConfig,
    camera: cameraConfig,
    psram: psramMode ? { mode: psramMode, speed: psramSpeed, xip: psramXip } : p4 && psramXip ? { mode: 'in-package', speed: 0, xip: true } : null,
    cache: l2SizeKb || l2LineBytes ? { l2SizeKb, l2LineBytes } : null,
    buses: {
      i2c: i2c === null ? null : {
        sda: pin(i2c.sda, 'buses.i2c.sda'),
        scl: pin(i2c.scl, 'buses.i2c.scl')
      }
    },
    // No panel: the board draws into an offscreen canvas and transmits nothing.
    canvas: display ? null : headlessCanvas(definition),
    chips: {
      display: display === null ? null : displayInterface === 'rgb' ? {
        driver: display.driver,
        interface: 'rgb',
        width: integer(display.width, 'chips.display.width', { min: 1, max: 4096 }),
        height: integer(display.height, 'chips.display.height', { min: 1, max: 4096 }),
        corners: corners(display.corners, 'chips.display.corners'),
        pclkHz: integer(display.pclkHz ?? 16000000, 'chips.display.pclkHz', { min: 1000000, max: 40000000 }),
        hsyncPulseWidth: integer(display.hsyncPulseWidth ?? 4, 'chips.display.hsyncPulseWidth', { min: 1, max: 1024 }),
        hsyncBackPorch: integer(display.hsyncBackPorch ?? 8, 'chips.display.hsyncBackPorch', { min: 0, max: 1024 }),
        hsyncFrontPorch: integer(display.hsyncFrontPorch ?? 8, 'chips.display.hsyncFrontPorch', { min: 0, max: 1024 }),
        vsyncPulseWidth: integer(display.vsyncPulseWidth ?? 4, 'chips.display.vsyncPulseWidth', { min: 1, max: 1024 }),
        vsyncBackPorch: integer(display.vsyncBackPorch ?? 8, 'chips.display.vsyncBackPorch', { min: 0, max: 1024 }),
        vsyncFrontPorch: integer(display.vsyncFrontPorch ?? 8, 'chips.display.vsyncFrontPorch', { min: 0, max: 1024 }),
        pclkActiveNeg: boolean(display.pclkActiveNeg, 'chips.display.pclkActiveNeg', true),
        // PCLK's level between lines; some panels sample garbage unless it idles high.
        pclkIdleHigh: boolean(display.pclkIdleHigh, 'chips.display.pclkIdleHigh', false),
        scanFramebuffers: integer(display.scanFramebuffers ?? 3, 'chips.display.scanFramebuffers', { min: 1, max: 3 }),
        backlightActiveLow: boolean(display.backlightActiveLow, 'chips.display.backlightActiveLow', false),
        driverBounce: boolean(display.driverBounce, 'chips.display.driverBounce', false),
        bounceRows: integer(display.bounceRows ?? 0, 'chips.display.bounceRows', { min: 0, max: 120 }),
        // Restart the DMA at every VSYNC (CONFIG_LCD_RGB_RESTART_IN_VSYNC; see build.mjs).
        restartInVsync: boolean(display.restartInVsync, 'chips.display.restartInVsync', true),
        controller: controllerConfig,
        nativeSources: display.nativeSources,
        bindingSources: display.bindingSources,
        requires: display.requires,
        pins: {
          de: pin(displayPins.de, 'chips.display.pins.de'),
          hsync: pin(displayPins.hsync, 'chips.display.pins.hsync'),
          vsync: pin(displayPins.vsync, 'chips.display.pins.vsync'),
          pclk: pin(displayPins.pclk, 'chips.display.pins.pclk'),
          data: Array.from({ length: 16 }, (_, index) => pin(displayPins[`data${index}`], `chips.display.pins.data${index}`)),
          disp: pin(displayPins.disp, 'chips.display.pins.disp', { optional: true }),
          backlight: pin(displayPins.backlight, 'chips.display.pins.backlight', { optional: true })
        }
      } : displayInterface === 'mipi-dsi' ? {
        // A MIPI-DSI panel in video mode: the DPI bridge scans the framebuffers
        // with these timings (pclkHz is the DPI clock), and the controller is
        // brought up with the board's DCS init commands.
        driver: display.driver,
        interface: 'mipi-dsi',
        width: integer(display.width, 'chips.display.width', { min: 1, max: 4096 }),
        height: integer(display.height, 'chips.display.height', { min: 1, max: 4096 }),
        corners: corners(display.corners, 'chips.display.corners'),
        pclkHz: integer(display.pclkHz, 'chips.display.pclkHz', { min: 1000000, max: 200000000 }),
        hsyncPulseWidth: integer(display.hsyncPulseWidth ?? 4, 'chips.display.hsyncPulseWidth', { min: 1, max: 1024 }),
        hsyncBackPorch: integer(display.hsyncBackPorch ?? 8, 'chips.display.hsyncBackPorch', { min: 0, max: 1024 }),
        hsyncFrontPorch: integer(display.hsyncFrontPorch ?? 8, 'chips.display.hsyncFrontPorch', { min: 0, max: 1024 }),
        vsyncPulseWidth: integer(display.vsyncPulseWidth ?? 4, 'chips.display.vsyncPulseWidth', { min: 1, max: 1024 }),
        vsyncBackPorch: integer(display.vsyncBackPorch ?? 8, 'chips.display.vsyncBackPorch', { min: 0, max: 1024 }),
        vsyncFrontPorch: integer(display.vsyncFrontPorch ?? 8, 'chips.display.vsyncFrontPorch', { min: 0, max: 1024 }),
        lanes: integer(display.lanes ?? 2, 'chips.display.lanes', { min: 1, max: 2 }),
        laneBitRateMbps: integer(display.laneBitRateMbps, 'chips.display.laneBitRateMbps', { min: 80, max: 1500 }),
        // The LDO channel that powers the DSI PHY (VDD_MIPI_DPHY), -1 when the board supplies it.
        phyLdo: (() => {
          if (absent(display.phyLdo)) return { channel: -1, voltageMv: 0 }
          const ldo = object(display.phyLdo, 'chips.display.phyLdo')
          return {
            channel: integer(ldo.channel, 'chips.display.phyLdo.channel', { min: 1, max: 4 }),
            voltageMv: integer(ldo.voltageMv ?? 2500, 'chips.display.phyLdo.voltageMv', { min: 500, max: 3300 })
          }
        })(),
        resetActiveHigh: boolean(display.resetActiveHigh, 'chips.display.resetActiveHigh', false),
        scanFramebuffers: integer(display.scanFramebuffers ?? 3, 'chips.display.scanFramebuffers', { min: 1, max: 3 }),
        // Some controllers (the ST7102) take their init table only once the
        // DPI video stream is running; the default sends it in command mode,
        // before the stream starts.
        powerSequence: array(display.powerSequence ?? [], 'chips.display.powerSequence').map((step, i) => {
          const label = `chips.display.powerSequence[${i}]`
          object(step, label)
          return { pin: pin(step.pin, label + '.pin'), delayMs: integer(step.delayMs ?? 0, label + '.delayMs', { min: 0, max: 1000 }) }
        }),
        commandsInVideoMode: boolean(display.commandsInVideoMode, 'chips.display.commandsInVideoMode', false),
        // A panel whose gate scan can only run bottom-up (the ST7102 needs
        // MADCTL bit 0 set) shows rows mirrored; the framebuffer then stores
        // them flipped (GEA_EMBEDDED_DISPLAY_FLIP_ROWS) so the picture is upright.
        flipRows: boolean(display.flipRows, 'chips.display.flipRows', false),
        initCommands: (() => {
          // A DSI controller wakes up asleep with its display off: at least
          // sleep-out (0x11) and display-on (0x29) are always needed.
          const commands = array(display.initCommands, 'chips.display.initCommands')
          if (commands.length === 0 || commands.length > 256) throw new Error('chips.display.initCommands must hold 1 through 256 commands.')
          return commands.map((entry, index) => {
            object(entry, `chips.display.initCommands[${index}]`)
            const data = entry.data ?? []
            if (!Array.isArray(data) || data.length > 64) throw new Error(`chips.display.initCommands[${index}].data must hold at most 64 bytes.`)
            return { command: byte(entry.command, `chips.display.initCommands[${index}].command`), data: data.map(value => byte(value, `chips.display.initCommands[${index}].data`)), delayMs: integer(entry.delayMs ?? 0, `chips.display.initCommands[${index}].delayMs`, { min: 0, max: 1000 }) }
          })
        })(),
        nativeSources: display.nativeSources,
        bindingSources: display.bindingSources,
        requires: display.requires,
        pins: {
          backlight: pin(displayPins.backlight, 'chips.display.pins.backlight', { optional: true }),
          reset: pin(displayPins.reset, 'chips.display.pins.reset', { optional: true })
        }
      } : {
        driver: display.driver,
        interface: 'qspi',
        panel: panelConfig,
        pclkHz: display.pclkHz === undefined ? null : integer(display.pclkHz, 'chips.display.pclkHz', { min: 1000000, max: 80000000 }),
        width: integer(display.width, 'chips.display.width', { min: 1, max: 4096 }),
        height: integer(display.height, 'chips.display.height', { min: 1, max: 4096 }),
        corners: corners(display.corners, 'chips.display.corners'),
        // CSS pixels to panel pixels, for a panel dense enough that 1:1 text is
        // too small to read. An app's own setting outranks it.
        devicePixelRatio: absent(display.devicePixelRatio) ? null : (() => {
          const ratio = Number(display.devicePixelRatio)
          if (!(ratio >= 1 && ratio <= 4)) throw new Error('chips.display.devicePixelRatio must be a number from 1 through 4.')
          return ratio
        })(),
        spiHost,
        rotation: displayRotation,
        // The panel leaves its tearing-effect line floating between pulses.
        tePullUp: boolean(display.tePullUp, 'chips.display.tePullUp', false),
        backlightPwmHz: absent(display.backlightPwmHz) ? null : integer(display.backlightPwmHz, 'chips.display.backlightPwmHz', { min: 100, max: 100000 }),
        nativeSources: display.nativeSources,
        bindingSources: display.bindingSources,
        requires: display.requires,
        pins: {
          cs: pin(displayPins.cs, 'chips.display.pins.cs'),
          pclk: pin(displayPins.pclk, 'chips.display.pins.pclk'),
          data0: pin(displayPins.data0, 'chips.display.pins.data0'),
          data1: pin(displayPins.data1, 'chips.display.pins.data1'),
          data2: pin(displayPins.data2, 'chips.display.pins.data2'),
          data3: pin(displayPins.data3, 'chips.display.pins.data3'),
          reset: pin(displayPins.reset, 'chips.display.pins.reset'),
          te: pin(displayPins.te, 'chips.display.pins.te', { optional: true }),
          backlight: pin(displayPins.backlight, 'chips.display.pins.backlight', { optional: true })
        }
      },
      touch: touch === null ? null : {
        driver: touch.driver,
        ...(absent(touch.i2cHz) ? {} : { i2cHz: integer(touch.i2cHz, 'chips.touch.i2cHz', { min: 10000, max: 400000 }) }),
        interface: exact(touch.interface, 'i2c', 'chips.touch.interface'),
        variant: touchVariant,
        nativeSources: touch.nativeSources,
        bindingSources: touch.bindingSources,
        requires: touch.requires,
        // Both lines are optional: a board may route reset through its I/O
        // expander and leave INT unwired, in which case the binding polls.
        pins: {
          reset: pin(touchPins.reset, 'chips.touch.pins.reset', { optional: true }),
          interrupt: pin(touchPins.interrupt, 'chips.touch.pins.interrupt', { optional: true })
        },
        // How the touch panel's axes sit against the display's.
        swapXy: boolean(touch.swapXy, 'chips.touch.swapXy', false),
        mirrorX: boolean(touch.mirrorX, 'chips.touch.mirrorX', false),
        mirrorY: boolean(touch.mirrorY, 'chips.touch.mirrorY', false)
      },
      expander: expander === null ? null : {
        driver: expander.driver,
        interface: exact(expander.interface, 'i2c', 'chips.expander.interface'),
        nativeSources: expander.nativeSources,
        bindingSources: expander.bindingSources,
        requires: expander.requires,
        address: integer(expander.address ?? 32, 'chips.expander.address', { min: 8, max: 119 }),
        initialDirections: integer(expander.initialDirections ?? expanderMaskMax, 'chips.expander.initialDirections', { min: 0, max: expanderMaskMax }),
        initialOutputs: integer(expander.initialOutputs ?? 255, 'chips.expander.initialOutputs', { min: 0, max: expanderMaskMax }),
        outputs: {
          powerAmplifier: expanderPin(expanderOutputs.powerAmplifier, 'chips.expander.outputs.powerAmplifier'),
          backlight: expanderPin(expanderOutputs.backlight, 'chips.expander.outputs.backlight'),
          touchReset: expanderPin(expanderOutputs.touchReset, 'chips.expander.outputs.touchReset'),
          displayReset: expanderPin(expanderOutputs.displayReset, 'chips.expander.outputs.displayReset')
        }
      },
      // An 'adc' power chip is no chip at all: the battery behind a divider on an ADC pin.
      power: power === null ? null : {
        driver: power.driver,
        interface: power.interface === 'adc' ? 'adc' : exact(power.interface, 'i2c', 'chips.power.interface'),
        ...(power.interface === 'adc' ? {
          pins: { sense: pin(object(power.pins, 'chips.power.pins').sense, 'chips.power.pins.sense') },
          dividerMilli: integer(power.dividerMilli ?? 2000, 'chips.power.dividerMilli', { min: 1000, max: 20000 })
        } : {}),
        nativeSources: power.nativeSources,
        bindingSources: power.bindingSources,
        requires: power.requires
      },
      imu: imu === null ? null : {
        driver: imu.driver,
        interface: exact(imu.interface, 'i2c', 'chips.imu.interface'),
        address: imuAddress,
        nativeSources: imu.nativeSources,
        bindingSources: imu.bindingSources,
        requires: imu.requires
      },
      rtc: rtc === null ? null : {
        driver: rtc.driver,
        interface: exact(rtc.interface, 'i2c', 'chips.rtc.interface'),
        nativeSources: rtc.nativeSources,
        bindingSources: rtc.bindingSources,
        requires: rtc.requires
      },
      audio: audio === null ? null : audioHasCodec ? {
        driver: audio.driver,
        kind: 'codec',
        interface: exact(audio.interface, 'i2s', 'chips.audio.interface'),
        es7210Address: integer(audio.es7210Address ?? 0, 'chips.audio.es7210Address', { min: 0, max: 119 }),
        // The codec's own 7-bit address, where the board straps it away from the default.
        address: audioAddress,
        // The codec's own control bus, or null when it shares the board's.
        i2c: audioI2c === null ? null : { sda: pin(audioI2c.sda, 'chips.audio.i2c.sda'), scl: pin(audioI2c.scl, 'chips.audio.i2c.scl') },
        // MCLK is routed, but the codec clocks itself from BCLK: the pin is held low.
        mclkUnused: boolean(audio.mclkUnused, 'chips.audio.mclkUnused', false),
        micGainDb: absent(audio.micGainDb) ? null : integer(audio.micGainDb, 'chips.audio.micGainDb', { min: 0, max: 42 }),
        nativeSources: audio.nativeSources,
        bindingSources: audio.bindingSources,
        requires: audio.requires,
        pins: {
          mclk: pin(audioPins.mclk, 'chips.audio.pins.mclk'),
          bclk: pin(audioPins.bclk, 'chips.audio.pins.bclk'),
          ws: pin(audioPins.ws, 'chips.audio.pins.ws'),
          dout: pin(audioPins.dout, 'chips.audio.pins.dout'),
          din: pin(audioPins.din, 'chips.audio.pins.din'),
          powerAmplifier: pin(audioPins.powerAmplifier, 'chips.audio.pins.powerAmplifier', { optional: true })
        }
      } : {
        // An I2S amplifier: the S3 is the I2S master and sends PCM straight to
        // it. A separate I2S MEMS microphone, when the board has one, runs on
        // its own pins and controller. The amplifier's shutdown and mute lines
        // may sit on the I/O expander.
        driver: audio.driver,
        kind: 'i2s-amplifier',
        interface: exact(audio.interface, 'i2s', 'chips.audio.interface'),
        nativeSources: audio.nativeSources,
        bindingSources: audio.bindingSources,
        requires: audio.requires,
        pins: {
          mclk: -1,
          bclk: pin(audioPins.bclk, 'chips.audio.pins.bclk'),
          ws: pin(audioPins.ws, 'chips.audio.pins.ws'),
          dout: pin(audioPins.dout, 'chips.audio.pins.dout'),
          din: -1,
          powerAmplifier: pin(audioPins.powerAmplifier, 'chips.audio.pins.powerAmplifier', { optional: true }),
          micBclk: pin(audioPins.micBclk, 'chips.audio.pins.micBclk', { optional: true }),
          micWs: pin(audioPins.micWs, 'chips.audio.pins.micWs', { optional: true }),
          micDin: pin(audioPins.micDin, 'chips.audio.pins.micDin', { optional: true })
        },
        // 'i2s' (a standard-I2S MEMS mic on micBclk/micWs/micDin), 'pdm' (clock
        // on micBclk, data on micDin), or 'auto': chosen at boot from the board
        // controller the expander binding found, for boards whose revisions
        // differ only in that part.
        microphone: (() => {
          const value = absent(audio.microphone) ? 'i2s' : text(audio.microphone, 'chips.audio.microphone').toLowerCase()
          if (!['i2s', 'pdm', 'auto'].includes(value)) throw new Error(`chips.audio.microphone must be i2s, pdm or auto, not '${value}'.`)
          if (value === 'auto' && !expander) throw new Error("chips.audio.microphone 'auto' needs a chips.expander to ask.")
          return value
        })(),
        expander: audioExpander
      }
    },
    storage: {
      // SD_MMC 1-bit, or SPI for a slot wired as one: SPI's chip select may be
      // hard-wired (-1), which SD_MMC cannot use, since DAT3 low at CMD0 drops
      // the card into SPI mode.
      microSD: microSD === null ? null : text(microSD.interface, 'storage.microSD.interface').toLowerCase() === 'spi' ? {
        interface: 'spi',
        exfat: boolean(microSD.exfat, 'storage.microSD.exfat', false),
        pins: {
          clk: -1,
          cmd: -1,
          data0: -1,
          sck: pin(storagePins.sck, 'storage.microSD.pins.sck'),
          mosi: pin(storagePins.mosi, 'storage.microSD.pins.mosi'),
          miso: pin(storagePins.miso, 'storage.microSD.pins.miso'),
          cs: pin(storagePins.cs, 'storage.microSD.pins.cs', { optional: true })
        }
      } : {
        interface: microSD4Bit ? 'sdmmc-4bit' : exact(microSD.interface, 'sdmmc-1bit', 'storage.microSD.interface'),
        pins: {
          ...(microSD4Bit ? {
            data1: pin(storagePins.data1, 'storage.microSD.pins.data1'),
            data2: pin(storagePins.data2, 'storage.microSD.pins.data2'),
            data3: pin(storagePins.data3, 'storage.microSD.pins.data3')
          } : {}),
          clk: pin(storagePins.clk, 'storage.microSD.pins.clk', { optional: true }),
          cmd: pin(storagePins.cmd, 'storage.microSD.pins.cmd', { optional: true }),
          data0: pin(storagePins.data0, 'storage.microSD.pins.data0', { optional: true }),
          // A slot whose supply a GPIO switches, and the level that turns it on.
          power: pin(storagePins.power, 'storage.microSD.pins.power', { optional: true }),
          powerActiveLevel: integer(storagePins.powerActiveLevel ?? 1, 'storage.microSD.pins.powerActiveLevel', { min: 0, max: 1 })
        }
      }
    },
    controls: {
      launcherButton: launcherButton === null ? null : {
        ...sharedWs2812(launcherButton.sharedWs2812),
        pin: pin(launcherButton.pin, 'controls.launcherButton.pin', { optional: true }),
        activeLevel: integer(launcherButton.activeLevel, 'controls.launcherButton.activeLevel', { min: 0, max: 1 })
      },
      knob: knob === null ? null : {
        kind: exact(knob.kind ?? 'detent-switches', 'detent-switches', 'controls.knob.kind'),
        clockwise: pin(knob.clockwise, 'controls.knob.clockwise'),
        counterClockwise: pin(knob.counterClockwise, 'controls.knob.counterClockwise'),
        // How long a switch level must hold before it counts (contact bounce).
        settleUs: integer(knob.settleUs ?? 2000, 'controls.knob.settleUs', { min: 100, max: 20000 })
      },
      haptics: haptics === null ? null : {
        driver: exact(haptics.driver, 'drv8837', 'controls.haptics.driver'),
        in1: pin(haptics.in1, 'controls.haptics.in1'),
        in2: pin(haptics.in2, 'controls.haptics.in2'),
        // The longest single pulse the motor is driven for.
        maxOnMs: integer(haptics.maxOnMs ?? 1000, 'controls.haptics.maxOnMs', { min: 10, max: 5000 }),
        // Keep the P4's system timer from jumping back while the motor runs
        // (Waveshare's P4 knob: the motor's noise resets the chip otherwise).
        systimerGuard: boolean(haptics.systimerGuard, 'controls.haptics.systimerGuard', false)
      }
    }
  }
  validatePinAssignments(target)
  return target
}

// WS2812s whose data line is the button's pin. `true` is one LED on a line with
// its own pull-up, driven open-drain; a longer chain or a weaker pull-up needs
// { count, drive: 'push-pull' }.
function sharedWs2812(value) {
  const label = 'controls.launcherButton.sharedWs2812'
  if (value === null || typeof value !== 'object') return boolean(value, label, false) ? { sharedWs2812: true } : {}
  const leds = object(value, label)
  const drive = absent(leds.drive) ? 'open-drain' : text(leds.drive, `${label}.drive`).toLowerCase()
  if (!['open-drain', 'push-pull'].includes(drive)) throw new Error(`${label}.drive must be open-drain or push-pull, not '${drive}'.`)
  return { sharedWs2812: { count: integer(leds.count ?? 1, `${label}.count`, { min: 1, max: 64 }), drive } }
}

const pinRoles = ['i2c', 'display', 'touch', 'audio', 'microphone', 'microSD', 'launcherButton', 'knob', 'haptics', 'wireless', 'ethernet', 'camera', 'battery']

function pinRoleOf(label) {
  if (label.startsWith('I2C ')) return 'i2c'
  if (label.startsWith('display ')) return 'display'
  if (label.startsWith('touch ')) return 'touch'
  if (label.startsWith('audio ')) return 'audio'
  if (label.startsWith('battery ')) return 'battery'
  if (label.startsWith('microphone ')) return 'microphone'
  if (label.startsWith('microSD ')) return 'microSD'
  if (label.startsWith('wireless ')) return 'wireless'
  if (label.startsWith('ethernet ')) return 'ethernet'
  if (label.startsWith('camera ')) return 'camera'
  if (label.startsWith('knob ')) return 'knob'
  if (label.startsWith('haptics ')) return 'haptics'
  return 'launcherButton'
}

function validatePinAssignments(target) {
  const { display, touch, audio, power } = target.chips
  const { i2c } = target.buses
  if (display?.driverBounce && (!display.bounceRows || display.height % display.bounceRows || display.restartInVsync)) {
    throw new Error('driverBounce requires bounceRows dividing the panel height and restartInVsync disabled.')
  }
  const sd = target.storage.microSD
  const launcher = target.controls.launcherButton
  if (launcher?.sharedWs2812 && (launcher.pin < 0 || launcher.activeLevel !== 0)) {
    throw new Error('A shared WS2812 requires an active-low launcher button with a GPIO.')
  }
  const { knob, haptics } = target.controls
  // Only the peripherals this board actually has contribute pins; an absent
  // role owns no GPIO and so can never collide with one.
  const pins = [
    ...(i2c ? [['I2C SDA', i2c.sda, 'i2c'], ['I2C SCL', i2c.scl, 'i2c']] : []),
    ...(display && display.interface === 'rgb' ? [
      ['display DE', display.pins.de],
      ['display HSYNC', display.pins.hsync],
      ['display VSYNC', display.pins.vsync],
      ['display PCLK', display.pins.pclk],
      ...display.pins.data.map((value, index) => [`display DATA${index}`, value]),
      ['display DISP', display.pins.disp],
      ['display backlight', display.pins.backlight]
    ] : []),
    ...(display && display.interface === 'qspi' ? [
      ['display CS', display.pins.cs],
      ['display PCLK', display.pins.pclk],
      ['display DATA0', display.pins.data0],
      ['display DATA1', display.pins.data1],
      ['display DATA2', display.pins.data2],
      ['display DATA3', display.pins.data3],
      ['display reset', display.pins.reset],
      ['display TE', display.pins.te],
      ['display backlight', display.pins.backlight]
    ] : []),
    ...(display && display.interface === 'mipi-dsi' ? [
      ['display reset', display.pins.reset],
      ['display backlight', display.pins.backlight],
      ...display.powerSequence.map((step, i) => ['display power ' + i, step.pin])
    ] : []),
    ...(touch ? [
      ['touch reset', touch.pins.reset],
      ['touch interrupt', touch.pins.interrupt]
    ] : []),
    ...(power?.interface === 'adc' ? [['battery sense', power.pins.sense]] : []),
    ...(audio?.i2c ? [['audio control SDA', audio.i2c.sda], ['audio control SCL', audio.i2c.scl]] : []),
    ...(audio ? [
      ['audio MCLK', audio.pins.mclk],
      ['audio BCLK', audio.pins.bclk],
      ['audio WS', audio.pins.ws],
      ['audio DOUT', audio.pins.dout],
      ['audio DIN', audio.pins.din],
      ['audio amplifier', audio.pins.powerAmplifier],
      ...(audio.kind === 'i2s-amplifier' ? [
        ['microphone BCLK', audio.pins.micBclk],
        ['microphone WS', audio.pins.micWs],
        ['microphone DIN', audio.pins.micDin]
      ] : [])
    ] : []),
    ...(sd ? [
      ['microSD CLK', sd.pins.clk],
      ['microSD CMD', sd.pins.cmd],
      ['microSD DATA0', sd.pins.data0],
      ...(sd.interface === 'sdmmc-4bit' ? [
        ['microSD DATA1', sd.pins.data1],
        ['microSD DATA2', sd.pins.data2],
        ['microSD DATA3', sd.pins.data3]
      ] : []),
      ['microSD power', sd.pins.power ?? -1],
      ...(sd.interface === 'spi' ? [
        ['microSD SCK', sd.pins.sck],
        ['microSD MOSI', sd.pins.mosi],
        ['microSD MISO', sd.pins.miso],
        ['microSD CS', sd.pins.cs]
      ] : [])
    ] : []),
    ...(launcher ? [['launcher button', launcher.pin]] : []),
    ...(knob ? [['knob clockwise', knob.clockwise], ['knob counter-clockwise', knob.counterClockwise]] : []),
    ...(haptics ? [['haptics IN1', haptics.in1], ['haptics IN2', haptics.in2]] : []),
    ...(target.wireless ? Object.entries(target.wireless.pins).map(([name, value]) => [`wireless ${name.toUpperCase()}`, value]) : []),
    ...(target.ethernet ? Object.entries(target.ethernet.pins).map(([name, value]) => [`ethernet ${name}`, value]) : []),
    ...(target.camera ? [
      ['camera SCCB SDA', target.camera.sccb.sda],
      ['camera SCCB SCL', target.camera.sccb.scl],
      ['camera reset', target.camera.reset.pin]
    ] : [])
  ]
  const shared = (a, b) => a !== b && target.pinSharing.some((group) => group.includes(a) && group.includes(b))
  const used = new Map()
  for (const [label, value] of pins) {
    if (value < 0) continue
    const role = pinRoleOf(label)
    const previous = used.get(value)
    if (previous && !shared(previous.role, role)) throw new Error(`GPIO ${value} is assigned to both ${previous.label} and ${label}.`)
    if (!previous) used.set(value, { label, role })
  }
}

function gpio(value) {
  return value < 0 ? 'GPIO_NUM_NC' : `GPIO_NUM_${value}`
}

// Absent roles still get their board.h constant, wired to GPIO_NUM_NC. The
// board-local sources (i2c.cpp, touch.cpp, launcher_button.cpp, sdcard_mount.cpp)
// compile on every board and check GEA_BOARD_HAS_* to decide whether to bring the
// peripheral up, so the constant has to exist even when the hardware does not.
const noPins = new Proxy({}, { get: () => -1 })

export function renderBoardHeader(target, { extensionHeader = false } = {}) {
  const i2c = target.buses.i2c || noPins
  const { display, touch, audio, expander } = target.chips
  const adcBattery = target.chips.power?.interface === 'adc' ? target.chips.power : null
  const sd4Bit = target.storage.microSD?.interface === 'sdmmc-4bit'
  const rgb = display && display.interface === 'rgb' ? display : null
  const qspi = display && display.interface === 'qspi' ? display : null
  const dsi = display && display.interface === 'mipi-dsi' ? display : null
  const { knob, haptics } = target.controls
  const displayPins = display ? display.pins : noPins
  const touchPins = touch ? touch.pins : noPins
  const audioPins = audio ? audio.pins : noPins
  const sdPins = target.storage.microSD ? target.storage.microSD.pins : noPins
  const launcher = target.controls.launcherButton || { pin: -1, activeLevel: 0 }
  // Only the drivers this board uses are included. `driver/i2s_types.h` lives in
  // the esp_driver_i2s component, which is not linked when no codec is selected,
  // so including it unconditionally fails the build of a board with no audio —
  // before anything has even looked at a pin.
  const includes = [
    '#include "driver/gpio.h"',
    audio ? '#include "driver/i2s_types.h"' : '',
    qspi ? '#include "driver/spi_master.h"' : ''
  ].filter(Boolean).join('\n')
  return `#pragma once

${includes}

// Which roles this board actually populates. A source that touches a peripheral
// guards on these rather than assuming the five-chip AMOLED shape.
#define GEA_BOARD_HAS_I2C ${target.buses.i2c ? 1 : 0}
#define GEA_BOARD_HAS_DISPLAY ${display ? 1 : 0}
#define GEA_BOARD_HAS_TOUCH ${touch ? 1 : 0}${touch?.i2cHz ? '\n#define GEA_BOARD_TOUCH_I2C_HZ ' + touch.i2cHz : ''}
#define GEA_BOARD_HAS_POWER ${target.chips.power ? 1 : 0}
#define GEA_BOARD_HAS_IMU ${target.chips.imu ? 1 : 0}
#define GEA_BOARD_HAS_RTC ${target.chips.rtc ? 1 : 0}
#define GEA_BOARD_HAS_AUDIO ${audio ? 1 : 0}${audio?.i2c ? '\n#define GEA_BOARD_HAS_AUX_I2C 1' : ''}
#define GEA_BOARD_HAS_MICROSD ${target.storage.microSD ? 1 : 0}
#define GEA_BOARD_MICROSD_SPI ${target.storage.microSD?.interface === 'spi' ? 1 : 0}${sd4Bit ? '\n#define GEA_BOARD_MICROSD_4BIT 1' : ''}
#define GEA_BOARD_HAS_USB_DEVICE ${target.usb ? 1 : 0}
#define GEA_BOARD_HAS_LAUNCHER_BUTTON ${target.controls.launcherButton ? 1 : 0}
#define GEA_BOARD_HAS_EXPANDER ${expander ? 1 : 0}
#define GEA_BOARD_HAS_RGB_CONTROLLER ${rgb?.controller ? 1 : 0}
#define GEA_BOARD_HAS_CAMERA ${target.camera ? 1 : 0}
#define GEA_BOARD_HAS_HOSTED_WIRELESS ${target.wireless?.stack === 'esp-hosted' ? 1 : 0}
#define GEA_BOARD_HAS_EXTCONN_WIRELESS ${target.wireless?.stack === 'esp-extconn' ? 1 : 0}
#define GEA_BOARD_HAS_ETHERNET ${target.ethernet ? 1 : 0}
#define GEA_BOARD_HAS_KNOB ${knob ? 1 : 0}
#define GEA_BOARD_HAS_HAPTICS ${haptics ? 1 : 0}

namespace gea::platform::board {

// The I2C bus, the card slot and the launcher button are declared on every
// board: i2c.cpp, sdcard_mount.cpp and launcher_button.cpp compile everywhere
// and already decline a GPIO_NUM_NC peripheral at runtime, so the constants have
// to exist even when the hardware does not. A display, touch or audio constant
// is only read by that chip's binding, which is not compiled when the chip is
// absent — so those are emitted only when the board really has one.
struct I2cBusConfig { gpio_num_t sda; gpio_num_t scl; };
struct SdMmcConfig { gpio_num_t clk; gpio_num_t cmd; gpio_num_t data0; gpio_num_t power; int powerActiveLevel;${sd4Bit ? ' gpio_num_t data1; gpio_num_t data2; gpio_num_t data3;' : ''} };
struct LauncherButtonConfig { gpio_num_t pin; int activeLevel; };
${qspi ? 'struct Co5300DisplayConfig { spi_host_device_t spiHost; gpio_num_t cs; gpio_num_t pclk; gpio_num_t data0; gpio_num_t data1; gpio_num_t data2; gpio_num_t data3; gpio_num_t reset; gpio_num_t te; };' : ''}${rgb ? `// A bare parallel RGB panel: no controller, the LCD peripheral scans the
// framebuffer out with these timings. data[0..4] are blue, [5..10] green,
// [11..15] red (RGB565 lane order). backlight is a PWM-capable GPIO, or
// GPIO_NUM_NC when the expander drives it.
struct RgbPanelDisplayConfig { gpio_num_t de; gpio_num_t hsync; gpio_num_t vsync; gpio_num_t pclk; gpio_num_t disp; gpio_num_t backlight; gpio_num_t data[16]; int pclkHz; int hsyncPulseWidth; int hsyncBackPorch; int hsyncFrontPorch; int vsyncPulseWidth; int vsyncBackPorch; int vsyncFrontPorch; bool pclkActiveNeg; int scanFramebuffers; bool backlightActiveLow; int bounceRows; };` : ''}${dsi ? `// A MIPI-DSI panel in video mode: the DPI bridge scans the framebuffers with
// these timings (pclkHz is the DPI clock). Brightness is the controller's DCS
// 0x51 unless the I/O expander carries a backlight line (an LCD's PWM
// backlight, as on the M5Stack CoreP4X). phyLdoChannel is -1 when the board powers
// the DSI PHY itself.
struct DsiPanelDisplayConfig { gpio_num_t reset; bool resetActiveHigh; gpio_num_t backlight; bool backlightActiveLow; int pclkHz; int hsyncPulseWidth; int hsyncBackPorch; int hsyncFrontPorch; int vsyncPulseWidth; int vsyncBackPorch; int vsyncFrontPorch; int scanFramebuffers; int bounceRows; int lanes; int laneBitRateMbps; int phyLdoChannel; int phyLdoMv; bool commandsInVideoMode; };
struct DsiPanelCommand { unsigned char command; unsigned char data[64]; int length; int delayMs; };` : ''}${touch ? '\nstruct Ft3168TouchConfig { gpio_num_t reset; gpio_num_t interrupt; bool swapXy; bool mirrorX; bool mirrorY; };' : ''}${knob ? '\n// A knob whose detents pull one of two switches low, one per direction.\nstruct DetentKnobConfig { gpio_num_t clockwise; gpio_num_t counterClockwise; int settleUs; };' : ''}${haptics ? '\n// A vibration motor on a DRV8837 H-bridge: IN1 high drives it, both high brakes it.\nstruct HapticsConfig { gpio_num_t in1; gpio_num_t in2; int maxOnMs; bool systimerGuard; };' : ''}${expander ? '\n// Expander pin numbers (0-based, the chip\'s own), -1 where a line is not routed through it.\nstruct IoExpanderConfig { int initialOutputs; int backlight; int touchReset; int displayReset; int address; int initialDirections; int powerAmplifier; };' : ''}${audio?.kind === 'codec' ? '\nstruct Es8311AudioConfig { int i2sPort; gpio_num_t mclk; gpio_num_t bclk; gpio_num_t ws; gpio_num_t dout; gpio_num_t din; gpio_num_t powerAmplifier; int es7210Address;' + (audio.i2c ? ' gpio_num_t controlSda; gpio_num_t controlScl;' : '') + (audio.mclkUnused ? ' bool mclkUnused;' : '') + (audio.micGainDb === null ? '' : ' int micGainDb;') + ' };' : ''}${audio?.kind === 'i2s-amplifier' ? '\n// An I2S amplifier and an optional separate I2S microphone; expander lines are -1 when not routed through it.\nstruct I2sAmplifierAudioConfig { gpio_num_t bclk; gpio_num_t ws; gpio_num_t dout; gpio_num_t micBclk; gpio_num_t micWs; gpio_num_t micDin; int expanderShutdown; int expanderMute; int micFormat; };\n// micFormat: 0 standard I2S, 1 PDM, 2 decided at boot by the board controller.' : ''}

inline constexpr I2cBusConfig i2c{ .sda = ${gpio(i2c.sda)}, .scl = ${gpio(i2c.scl)} };${audio?.i2c ? `
// The second bus: the audio codec's control lines.
inline constexpr I2cBusConfig auxiliaryI2c{ .sda = ${gpio(audio.i2c.sda)}, .scl = ${gpio(audio.i2c.scl)} };` : ''}
inline constexpr SdMmcConfig storage{ .clk = ${gpio(sdPins.clk)}, .cmd = ${gpio(sdPins.cmd)}, .data0 = ${gpio(sdPins.data0)}, .power = ${gpio(sdPins.power ?? -1)}, .powerActiveLevel = ${sdPins.powerActiveLevel === 0 ? 0 : 1}${sd4Bit ? `, .data1 = ${gpio(sdPins.data1)}, .data2 = ${gpio(sdPins.data2)}, .data3 = ${gpio(sdPins.data3)}` : ''} };${target.storage.microSD?.interface === 'spi' ? `
// The card slot is wired for SPI; cs is GPIO_NUM_NC when chip select is hard-wired.
struct SdSpiConfig { gpio_num_t sck; gpio_num_t mosi; gpio_num_t miso; gpio_num_t cs; };
inline constexpr SdSpiConfig storageSpi{ .sck = ${gpio(sdPins.sck)}, .mosi = ${gpio(sdPins.mosi)}, .miso = ${gpio(sdPins.miso)}, .cs = ${gpio(sdPins.cs)} };` : ''}
${adcBattery ? `// The battery behind a divider on an ADC pin: volts = pin volts * dividerMilli / 1000.
struct AdcBatteryConfig { gpio_num_t sense; int dividerMilli; };
inline constexpr AdcBatteryConfig battery{ .sense = ${gpio(adcBattery.pins.sense)}, .dividerMilli = ${adcBattery.dividerMilli} };
` : ''}inline constexpr LauncherButtonConfig launcherButton{ .pin = ${gpio(launcher.pin)}, .activeLevel = ${launcher.activeLevel} };
${rgb ? `inline constexpr RgbPanelDisplayConfig display{
  .de = ${gpio(rgb.pins.de)}, .hsync = ${gpio(rgb.pins.hsync)}, .vsync = ${gpio(rgb.pins.vsync)}, .pclk = ${gpio(rgb.pins.pclk)},
  .disp = ${gpio(rgb.pins.disp)}, .backlight = ${gpio(rgb.pins.backlight)},
  .data = { ${rgb.pins.data.map(gpio).join(', ')} },
  .pclkHz = ${rgb.pclkHz},
  .hsyncPulseWidth = ${rgb.hsyncPulseWidth}, .hsyncBackPorch = ${rgb.hsyncBackPorch}, .hsyncFrontPorch = ${rgb.hsyncFrontPorch},
  .vsyncPulseWidth = ${rgb.vsyncPulseWidth}, .vsyncBackPorch = ${rgb.vsyncBackPorch}, .vsyncFrontPorch = ${rgb.vsyncFrontPorch},
  .pclkActiveNeg = ${rgb.pclkActiveNeg ? 'true' : 'false'},
  .scanFramebuffers = ${rgb.scanFramebuffers},
  .backlightActiveLow = ${rgb.backlightActiveLow ? 'true' : 'false'},
  .bounceRows = ${rgb.bounceRows}
};` : ''}${qspi ? `inline constexpr Co5300DisplayConfig display{
  .spiHost = ${display.spiHost === 'spi3' ? 'SPI3_HOST' : 'SPI2_HOST'}, .cs = ${gpio(displayPins.cs)}, .pclk = ${gpio(displayPins.pclk)},
  .data0 = ${gpio(displayPins.data0)}, .data1 = ${gpio(displayPins.data1)},
  .data2 = ${gpio(displayPins.data2)}, .data3 = ${gpio(displayPins.data3)},
  .reset = ${gpio(displayPins.reset)}, .te = ${gpio(displayPins.te)}
};` : ''}${dsi ? `inline constexpr DsiPanelDisplayConfig display{
  .reset = ${gpio(dsi.pins.reset)}, .resetActiveHigh = ${dsi.resetActiveHigh ? 'true' : 'false'},
  .backlight = ${gpio(dsi.pins.backlight)}, .backlightActiveLow = false,
  .pclkHz = ${dsi.pclkHz},
  .hsyncPulseWidth = ${dsi.hsyncPulseWidth}, .hsyncBackPorch = ${dsi.hsyncBackPorch}, .hsyncFrontPorch = ${dsi.hsyncFrontPorch},
  .vsyncPulseWidth = ${dsi.vsyncPulseWidth}, .vsyncBackPorch = ${dsi.vsyncBackPorch}, .vsyncFrontPorch = ${dsi.vsyncFrontPorch},
  .scanFramebuffers = ${dsi.scanFramebuffers}, .bounceRows = 0,
  .lanes = ${dsi.lanes}, .laneBitRateMbps = ${dsi.laneBitRateMbps},
  .phyLdoChannel = ${dsi.phyLdo.channel}, .phyLdoMv = ${dsi.phyLdo.voltageMv},
  .commandsInVideoMode = ${dsi.commandsInVideoMode ? 'true' : 'false'}
};
${dsi.powerSequence.length ? `#define GEA_DSI_POWER_SEQUENCE 1
struct DsiPowerStep { gpio_num_t pin; int delayMs; };
inline constexpr DsiPowerStep dsiPowerSequence[] = {
${dsi.powerSequence.map(step => `  { ${gpio(step.pin)}, ${step.delayMs} },`).join('\n')}
};
` : ''}inline constexpr DsiPanelCommand dsiInitCommands[] = {
${dsi.initCommands.map(command => `  { ${command.command}, { ${command.data.join(', ')} }, ${command.data.length}, ${command.delayMs} },`).join('\n')}
};` : ''}${touch ? `
inline constexpr Ft3168TouchConfig touch{ .reset = ${gpio(touchPins.reset)}, .interrupt = ${gpio(touchPins.interrupt)}, .swapXy = ${touch.swapXy ? 'true' : 'false'}, .mirrorX = ${touch.mirrorX ? 'true' : 'false'}, .mirrorY = ${touch.mirrorY ? 'true' : 'false'} };` : ''}${knob ? `
inline constexpr DetentKnobConfig knob{ .clockwise = ${gpio(knob.clockwise)}, .counterClockwise = ${gpio(knob.counterClockwise)}, .settleUs = ${knob.settleUs} };` : ''}${haptics ? `
inline constexpr HapticsConfig haptics{ .in1 = ${gpio(haptics.in1)}, .in2 = ${gpio(haptics.in2)}, .maxOnMs = ${haptics.maxOnMs}, .systimerGuard = ${haptics.systimerGuard ? 'true' : 'false'} };` : ''}${expander ? `
inline constexpr IoExpanderConfig expander{ .initialOutputs = ${expander.initialOutputs}, .backlight = ${expander.outputs.backlight}, .touchReset = ${expander.outputs.touchReset}, .displayReset = ${expander.outputs.displayReset}, .address = ${expander.address}, .initialDirections = ${expander.initialDirections}, .powerAmplifier = ${expander.outputs.powerAmplifier} };` : ''}${audio?.kind === 'i2s-amplifier' ? `
inline constexpr I2sAmplifierAudioConfig audio{
  .bclk = ${gpio(audioPins.bclk)}, .ws = ${gpio(audioPins.ws)}, .dout = ${gpio(audioPins.dout)},
  .micBclk = ${gpio(audioPins.micBclk)}, .micWs = ${gpio(audioPins.micWs)}, .micDin = ${gpio(audioPins.micDin)},
  .expanderShutdown = ${audio.expander.shutdown}, .expanderMute = ${audio.expander.mute},
  .micFormat = ${{ i2s: 0, pdm: 1, auto: 2 }[audio.microphone]}
};` : ''}${audio?.kind === 'codec' ? `
inline constexpr Es8311AudioConfig audio{
  .i2sPort = I2S_NUM_AUTO, .mclk = ${gpio(audioPins.mclk)}, .bclk = ${gpio(audioPins.bclk)},
  .ws = ${gpio(audioPins.ws)}, .dout = ${gpio(audioPins.dout)}, .din = ${gpio(audioPins.din)},
  .powerAmplifier = ${gpio(audioPins.powerAmplifier)}, .es7210Address = ${audio.es7210Address}${audio.i2c ? `,
  .controlSda = ${gpio(audio.i2c.sda)}, .controlScl = ${gpio(audio.i2c.scl)}` : ''}${audio.mclkUnused ? ',\n  .mclkUnused = true' : ''}${audio.micGainDb === null ? '' : `,
  .micGainDb = ${audio.micGainDb}`}
};` : ''}
${target.ethernet ? `
// Wired Ethernet: the RMII PHY behind the chip's MAC (GPIO_NUM_NC reset where the board has none).
struct EthernetConfig { const char *phy; int phyAddress; gpio_num_t mdc; gpio_num_t mdio; gpio_num_t refClock; gpio_num_t txEnable; gpio_num_t txd0; gpio_num_t txd1; gpio_num_t crsDv; gpio_num_t rxd0; gpio_num_t rxd1; gpio_num_t reset; };
inline constexpr EthernetConfig ethernet{ .phy = "${target.ethernet.phy}", .phyAddress = ${target.ethernet.phyAddress}, .mdc = ${gpio(target.ethernet.pins.mdc)}, .mdio = ${gpio(target.ethernet.pins.mdio)}, .refClock = ${gpio(target.ethernet.pins.refClock)}, .txEnable = ${gpio(target.ethernet.pins.txEnable)}, .txd0 = ${gpio(target.ethernet.pins.txd0)}, .txd1 = ${gpio(target.ethernet.pins.txd1)}, .crsDv = ${gpio(target.ethernet.pins.crsDv)}, .rxd0 = ${gpio(target.ethernet.pins.rxd0)}, .rxd1 = ${gpio(target.ethernet.pins.rxd1)}, .reset = ${gpio(target.ethernet.pins.reset)} };` : ''}
${target.camera ? `
// The MIPI-CSI camera's SCCB bus and reset: a GPIO, or a board-control line (-1 where neither).
struct CameraConfig { const char *name; gpio_num_t sccbSda; gpio_num_t sccbScl; gpio_num_t reset; int expanderReset; int width; int height; int rotateCcw; };
inline constexpr CameraConfig camera{ .name = "mipi-csi-${target.camera.sensor}", .sccbSda = ${gpio(target.camera.sccb.sda)}, .sccbScl = ${gpio(target.camera.sccb.scl)}, .reset = ${gpio(target.camera.reset.pin)}, .expanderReset = ${target.camera.reset.expander}, .width = ${target.camera.width}, .height = ${target.camera.height}, .rotateCcw = ${target.camera.rotation / 90} };` : ''}${target.wireless?.stack === 'esp-hosted' ? `
// The hosted WiFi/BLE coprocessor's SDIO bus (esp_hosted reads the same pins from sdkconfig).
struct HostedConfig { gpio_num_t clk; gpio_num_t cmd; gpio_num_t d0; gpio_num_t d1; gpio_num_t d2; gpio_num_t d3; gpio_num_t reset; };
inline constexpr HostedConfig hosted{ .clk = ${gpio(target.wireless.pins.clk)}, .cmd = ${gpio(target.wireless.pins.cmd)}, .d0 = ${gpio(target.wireless.pins.d0)}, .d1 = ${gpio(target.wireless.pins.d1)}, .d2 = ${gpio(target.wireless.pins.d2)}, .d3 = ${gpio(target.wireless.pins.d3)}, .reset = ${gpio(target.wireless.pins.reset)} };` : ''}

${rgb?.controller ? `struct RgbControllerConfig { int cs; int clock; int data; int reset; int addressSelect; };
inline constexpr RgbControllerConfig rgbController{ ${rgb.controller.cs}, ${rgb.controller.clock}, ${rgb.controller.data}, ${rgb.controller.reset}, ${rgb.controller.addressSelect} };
struct RgbControllerCommand { unsigned char command; unsigned char data[32]; int length; int delayMs; };
inline constexpr RgbControllerCommand rgbControllerCommands[] = {
${rgb.controller.commands.map(command => `  { ${command.command}, { ${command.data.join(', ')} }, ${command.data.length}, ${command.delayMs} },`).join('\n')}
};` : ''}
}  // namespace gea::platform::board
${extensionHeader ? `
// What the board's own code adds to this description (its extension's include/board_extension.h).
#include "board_extension.h"
` : ''}`
}

// The bindings instantiate the same command list with their component's command type.
export function renderQspiPanelHeader(target) {
  const panel = target.chips.display?.panel
  const commands = panel?.initCommands
  return `#pragma once
#include <array>
#include <cstdint>
${panel?.xGap === undefined ? '' : `#define GEA_QSPI_PANEL_X_GAP ${panel.xGap}`}
${panel?.yGap === undefined ? '' : `#define GEA_QSPI_PANEL_Y_GAP ${panel.yGap}`}
${commands ? `#define GEA_QSPI_PANEL_HAS_INIT_COMMANDS 1
namespace gea::platform::custom_panel {
${commands.map((entry, i) => entry.data.length ? `inline constexpr std::uint8_t data${i}[] = { ${entry.data.join(', ')} };` : '').join('\n')}
template<class Command> inline auto initCommands() {
  return std::array<Command, ${commands.length}>{{
${commands.map((entry, i) => `    { ${entry.command}, ${entry.data.length ? `data${i}` : 'nullptr'}, ${entry.data.length}, ${entry.delayMs} },`).join('\n')}
  }};
}
}
` : ''}`
}

function cmakeQuote(value) {
  return `"${String(value).replace(/\\/g, '/').replace(/"/g, '\\"')}"`
}

export function renderTargetCmake(target, includeDir, appDefines = new Set(), extensionDir = '') {
  const { display, touch, power, imu, audio, expander, rtc } = target.chips
  const chipSource = (source) => `    "\${GEA_CHIPS}/${source}"`
  const bindingSource = (source) => `    "\${GEA_EMBEDDED_ROOT}/targets/esp32/${source}"`
  const sourcesFor = (chip) => (chip ? [...chip.nativeSources.map(chipSource), ...chip.bindingSources.map(bindingSource)] : [])
  // No panel: the base swaps the QSPI display layer for the headless one, which
  // keeps the canvas but transmits nothing. The canvas still needs dimensions —
  // display.h's 410x502 default would silently reserve a panel-sized framebuffer.
  const displaySources = display
    ? sourcesFor(display)
    : ['    "${GEA_EMBEDDED_ROOT}/targets/esp32/display_headless.cpp"']
  // An absent peripheral still needs its symbols: the framework calls Power,
  // Accelerometer and Touchscreen unconditionally, so a board without the chip
  // gets a backend that answers honestly instead of one that fails to link.
  const absentBinding = (file) => [`    "\${GEA_EMBEDDED_ROOT}/targets/esp32/${file}"`]
  const peripheralSources = [
    ...(power ? sourcesFor(power) : absentBinding('power_absent.cpp')),
    ...(imu ? sourcesFor(imu) : absentBinding('imu_absent.cpp')),
    ...(touch ? sourcesFor(touch) : absentBinding('touch_absent.cpp')),
    ...(audio?.kind === 'codec' ? sourcesFor(audio) : []),
    ...sourcesFor(expander),
    ...sourcesFor(rtc),
    ...(target.controls.knob ? [bindingSource('chip_bindings/input/detent_knob.cpp')] : []),
    ...(target.controls.haptics ? [bindingSource('chip_bindings/haptics/drv8837.cpp')] : [])
  ]
  const requires = [...new Set([
    ...[display, touch, power, imu, audio, expander, rtc].flatMap((chip) => (chip ? chip.requires : [])),
    // The motor guard polls SYSTIMER from a GPTimer interrupt. IDF 6.1
    // exposes the low-level counter access through esp_hal_systimer.
    ...(target.controls.haptics ? ['esp_driver_gptimer', 'esp_hal_systimer'] : [])
  ])]
  // Panels whose DMA reads the framebuffer as-is store native RGB565; the QSPI
  // panels take it byte-swapped over the wire.
  const nativePixelOrder = display && ['rgb', 'mipi-dsi'].includes(display.interface)
  const surface = display || target.canvas
  const hasSurface = Boolean(surface)
  // An app that declares a display size has said something more specific than
  // the board's default canvas, and the two arriving together on one command
  // line is a redefinition error rather than a disagreement anyone can see. The
  // app wins, exactly as it does for sdkconfig, so the board stays quiet about
  // what the app has already answered.
  const boardDefine = (name, value) => (appDefines.has(name) ? '' : `\n    ${name}=${value}`)
  const displayDefines = [
    // With no surface there is nothing to size, and display.h's own defaults
    // keep the geometry constants compiling for code that still mentions them.
    hasSurface ? boardDefine('GEA_EMBEDDED_DISPLAY_WIDTH', surface.width) : '',
    hasSurface ? boardDefine('GEA_EMBEDDED_DISPLAY_HEIGHT', surface.height) : '',
    display || !hasSurface ? '' : boardDefine('GEA_EMBEDDED_DISPLAY_HEADLESS', 1),
    hasSurface ? '' : boardDefine('GEA_EMBEDDED_NO_DISPLAY', 1),
    // An app may configure a chip the framework only abstracts -- a PMIC's
    // current limits, say -- and that code cannot compile, let alone link, on a
    // module that has no such chip. board.h says the same thing, but only board
    // sources include it; this reaches the app's own sources, which is where
    // the board-specific configuration actually lives.
    audio?.kind === 'i2s-amplifier' && audio.pins.powerAmplifier >= 0 ? boardDefine('GEA_I2S_AMP_ENABLE_PIN', audio.pins.powerAmplifier) : '',
    target.controls.launcherButton?.sharedWs2812 ? boardDefine('GEA_BUTTON_WS2812_PIN', target.controls.launcherButton.pin) : '',
    target.controls.launcherButton?.sharedWs2812?.count > 1 ? boardDefine('GEA_BUTTON_WS2812_COUNT', target.controls.launcherButton.sharedWs2812.count) : '',
    target.controls.launcherButton?.sharedWs2812?.drive === 'push-pull' ? boardDefine('GEA_BUTTON_WS2812_PUSH_PULL', 1) : '',
    target.cpuFreq ? boardDefine('GEA_P4_CPU_MHZ', target.cpuFreq) : '',
    boardDefine('GEA_BOARD_HAS_POWER', power ? 1 : 0),
    // app_main restores the system clock from the RTC before anything reads it.
    boardDefine('GEA_BOARD_HAS_RTC', rtc ? 1 : 0),
    // The QSPI panels take byte-swapped RGB565 over the wire and the base
    // stores it that way; an RGB panel's DMA reads the framebuffer as-is, so
    // it stores native order -- exactly what the Elecrow rotary target does.
    display?.panel ? boardDefine('GEA_CUSTOM_QSPI_PANEL_CONFIG', 1) : '',
    display?.interface === 'qspi' && display.pins.backlight >= 0 ? boardDefine('GEA_BOARD_BACKLIGHT_PIN', display.pins.backlight) : '',
    display?.backlightPwmHz ? boardDefine('GEA_BOARD_BACKLIGHT_PWM_HZ', display.backlightPwmHz) : '',
    display?.rotation === 180 ? boardDefine('GEA_EMBEDDED_DISPLAY_UPLOAD_BOTTOM_UP', 1) : '',
    display?.tePullUp ? boardDefine('GEA_BOARD_DISPLAY_TE_PULLUP', 1) : '',
    display?.panel?.minChunkRows ? boardDefine('GEA_EMBEDDED_DISPLAY_FLUSH_CHUNK_MIN', display.panel.minChunkRows) : '',
    nativePixelOrder ? boardDefine('GEA_EMBEDDED_PIXEL_PANEL_ENDIAN', 0) : '',
    display?.pclkIdleHigh ? boardDefine('GEA_EMBEDDED_DISPLAY_RGB_PCLK_IDLE_HIGH', 1) : '',
    // With driver-owned framebuffers IDF also owns any bounce refills.
    // S3 boards opt in when they need the vendor's continuous DMA path.
    display && display.interface === 'rgb' && ['esp32p4', 'esp32s31'].includes(target.mcu) ? boardDefine('GEA_EMBEDDED_DISPLAY_RGB_BOUNCE', 0) : '',
    // A MIPI-DSI panel runs on rgb_panel.cpp's direct-scanout path too.
    display?.driverBounce && target.mcu === 'esp32s3' ? boardDefine('GEA_RGB_IDF_POSITION', 1) : '',
    display?.interface === 'mipi-dsi' ? boardDefine('GEA_EMBEDDED_DISPLAY_RGB_BOUNCE', 0) + boardDefine('GEA_EMBEDDED_DISPLAY_DSI', 1) : '',
    display?.flipRows ? boardDefine('GEA_EMBEDDED_DISPLAY_FLIP_ROWS', 1) : '',
    // The panel's outline, for app code that keeps clear of its edges.
    touch?.variant === 'cst9220' ? boardDefine('GEA_BOARD_TOUCH_CST9220', 1) : '',
    imu?.address ? boardDefine('GEA_BOARD_BMI270_I2C_ADDRESS', imu.address) : '',
    audio?.address ? boardDefine('GEA_BOARD_ES8311_I2C_ADDRESS', audio.address) : '',
    display?.corners === 'round' ? boardDefine('GEA_EMBEDDED_DISPLAY_ROUND', 1) : '',
    Number.isInteger(display?.corners) ? boardDefine('GEA_EMBEDDED_DISPLAY_CORNER_RADIUS', display.corners) : ''
  ].join('')
  // The board's own identity and pixel order reach geatsc too: the base project
  // is another board's, and its defaults (name, viewport, byte-swapped RGB565)
  // would otherwise decide how this board's fonts and colour literals are baked.
  return `set(GEA_CUSTOM_TARGET_ACTIVE 1)
set(GEA_CUSTOM_TARGET_BOARD_ID "${target.id}")
set(GEA_CUSTOM_TARGET_PIXEL_PANEL_ENDIAN ${nativePixelOrder ? 0 : 1})
set(GEA_CUSTOM_TARGET_VIEWPORT_WIDTH "${hasSurface ? surface.width : ''}")
set(GEA_CUSTOM_TARGET_VIEWPORT_HEIGHT "${hasSurface ? surface.height : ''}")
${display?.panel?.transferMode ? `set(GEA_CUSTOM_QSPI_TRANSFER_MODE \"${display.panel.transferMode}\")` : ''}
${display?.interface === 'qspi' && display.pclkHz ? `set(GEA_CUSTOM_QSPI_PCLK_HZ ${display.pclkHz})` : ''}
${display?.devicePixelRatio ? `set(GEA_CUSTOM_TARGET_CSS_DEVICE_PIXEL_RATIO "${display.devicePixelRatio}")` : ''}
set(GEA_CUSTOM_TARGET_INCLUDE_DIR ${cmakeQuote(includeDir)})
set(GEA_CUSTOM_TARGET_EXTENSION_DIR ${cmakeQuote(extensionDir)})
set(GEA_CUSTOM_TARGET_HAS_DISPLAY ${display ? 1 : 0})
set(GEA_CUSTOM_TARGET_HAS_TOUCH ${touch ? 1 : 0})
set(GEA_CUSTOM_TARGET_DISPLAY_INTERFACE "${display ? display.interface : ''}")
set(GEA_CUSTOM_TARGET_TOUCH_DRIVER "${touch ? touch.driver : ''}")
set(GEA_CUSTOM_TARGET_HAS_EXPANDER ${expander ? 1 : 0})
set(GEA_CUSTOM_TARGET_HAS_MICROSD ${target.storage.microSD ? 1 : 0})${target.storage.microSD?.exfat ? '\nset(GEA_CUSTOM_TARGET_EXFAT 1)' : ''}
set(GEA_CUSTOM_TARGET_AUDIO_DRIVER "${audio ? audio.driver : ''}")
set(GEA_CUSTOM_TARGET_HAS_CAMERA ${target.camera ? 1 : 0})
set(GEA_CUSTOM_TARGET_CAMERA_SENSOR "${target.camera ? target.camera.sensor : ''}")
set(GEA_CUSTOM_TARGET_HAS_HOSTED_WIRELESS ${target.wireless?.stack === 'esp-hosted' ? 1 : 0})
set(GEA_CUSTOM_TARGET_HAS_EXTCONN_WIRELESS ${target.wireless?.stack === 'esp-extconn' ? 1 : 0})
set(GEA_CUSTOM_TARGET_HAS_ETHERNET ${target.ethernet ? 1 : 0})
set(GEA_CUSTOM_TARGET_AUDIO_SOURCES
${audio?.kind === 'i2s-amplifier' ? sourcesFor(audio).join('\n') : ''}
)
set(GEA_CUSTOM_TARGET_DISPLAY_SOURCES
${displaySources.join('\n')}
)
set(GEA_CUSTOM_TARGET_PERIPHERAL_SOURCES
${peripheralSources.join('\n')}
)
set(GEA_CUSTOM_TARGET_REQUIRES${requires.map((name) => ` ${name}`).join('')})
set(GEA_CUSTOM_TARGET_COMPILE_DEFINITIONS${displayDefines}
)
`
}

// A board's own code: the folder its definition names in `extension`, beside
// the definition. The base builds it with the board, and everything in it is
// optional:
//   board.cmake                the base's main component includes it before it
//                              registers, with its source, requirement and
//                              definition lists set, so the board adds to them
//                              or takes entries out; a gea_board_extension_finish
//                              function it defines runs after registration
//   include/                   on the include path; include/board_extension.h
//                              is included at the end of the generated board.h
//   sdkconfig.defaults         read after the base's, so it wins
//   gea-dependencies.json      SDK components, in the base's format; `always`
//                              in `when` selects one for every app
// Returns '' for a definition with no extension.
export function customTargetExtension(definitionPath, definition) {
  if (!definitionPath || absent(definition?.extension)) return ''
  const directory = path.resolve(path.dirname(definitionPath), String(definition.extension))
  if (!existsSync(directory)) throw new Error(`The board's extension folder was not found: ${directory}`)
  return directory
}

export function writeCustomTarget({ definitionPath, outDir, catalog, appDefines = new Set() }) {
  const raw = JSON.parse(readFileSync(definitionPath, 'utf8'))
  const target = normalizeCustomTarget(raw, catalog)
  const extensionDir = customTargetExtension(definitionPath, raw)
  mkdirSync(outDir, { recursive: true })
  const headerPath = path.join(outDir, 'board.h')
  const cmakePath = path.join(outDir, 'target.cmake')
  writeIfChanged(headerPath, renderBoardHeader(target, { extensionHeader: Boolean(extensionDir) && existsSync(path.join(extensionDir, 'include', 'board_extension.h')) }))
  writeIfChanged(path.join(outDir, 'gea_qspi_panel_config.h'), renderQspiPanelHeader(target))
  writeIfChanged(cmakePath, renderTargetCmake(target, outDir, appDefines, extensionDir))
  let partitionCsv = ''
  if (target.partitions) {
    const { file, payloads } = writePartitionTable({
      table: target.partitions,
      appRoot: path.dirname(definitionPath),
      outDir: path.join(outDir, 'partitions'),
      source: `the board definition ${path.basename(definitionPath)}`
    })
    // A payload is an app's data being flashed into a partition. A board
    // describes where partitions are, not what an app puts in them.
    if (payloads.length > 0) throw new Error('A board definition\'s partitions cannot carry `data` payloads; declare those in the app manifest.')
    partitionCsv = file
  }
  return { target, headerPath, cmakePath, partitionCsv, extensionDir }
}

function writeIfChanged(file, contents) {
  if (existsSync(file) && readFileSync(file, 'utf8') === contents) return
  writeFileSync(file, contents)
}
