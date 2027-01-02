import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { customTargetExtension, loadChipCatalogFromDir, normalizeCustomTarget, renderQspiPanelHeader, renderBoardHeader, renderTargetCmake, writeCustomTarget } from '../src/boards/custom-target.mjs'
import { resolveBoardSelection } from '../src/boards/resolve.mjs'
import { resolvePicotoolSelection, resolveUsbSerialPort } from '../src/boards/usb.mjs'
import { createFixture } from './helpers/fixture.mjs'

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/custom-target')

const targets = {
  'esp32-s3': { adapter: 'esp32-idf', targetDir: '/pkg/targets/esp32-s3-touch-amoled-2.06', flashSize: '32MB', appPlatform: 'esp32', idfTarget: 'esp32s3', esptoolChip: 'esp32s3', ipcTaskStackSize: '4096' },
  'esp32-s3-touch-amoled-2.06': { adapter: 'esp32-idf', targetDir: '/pkg/targets/esp32-s3-touch-amoled-2.06', flashSize: '16MB', appPlatform: 'esp32', idfTarget: 'esp32s3', esptoolChip: 'esp32s3' },
  'esp32-s3-elecrow-rotary-2.1': { adapter: 'esp32-idf', targetDir: '/pkg/targets/esp32-s3-elecrow-rotary-2.1', flashSize: '16MB', appPlatform: 'esp32', idfTarget: 'esp32s3', esptoolChip: 'esp32s3' },
  'esp32-p4-waveshare-touch-lcd-7': { adapter: 'esp32-idf', targetDir: '/pkg/targets/esp32-p4-waveshare-touch-lcd-7', flashSize: '32MB', appPlatform: 'esp32', idfTarget: 'esp32p4', esptoolChip: 'esp32p4', ipcTaskStackSize: '4096' },
  'rp2350-waveshare-touch-amoled-2.41': { adapter: 'rp2350-pico', targetDir: '/pkg/targets/rp2350-waveshare-touch-amoled-2.41', flashSize: '16MB', appPlatform: 'rp2350' },
  'rp2350-tufty-2350': { adapter: 'rp2350-pico', targetDir: '/pkg/targets/rp2350-tufty-2350', flashSize: '16MB', appPlatform: 'rp2350', compatibleAppPlatforms: ['esp32'] },
  geaos: { adapter: 'geaos-linux', targetDir: '/geaos/targets/geaos', appPlatform: 'geaos' },
  'lokmat-applpmax': { adapter: 'geaos-arm64', targetDir: '/geaos/targets/geaos', appPlatform: 'geaos' }
}

const config = {
  amoled: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: { usbSerial: { serial: '14:C1:9F:26:65:08' }, ota: { host: '192.168.1.42' } } },
  rotary: { target: 'esp32-s3-elecrow-rotary-2.1', adapter: 'esp32-idf', transports: { usbSerial: { serial: '30:ED:A0:E3:23:9C', restartAfterFlash: 'manual' } } },
  linux: { target: 'geaos', adapter: 'geaos-linux', transports: { telnet: { host: '192.168.7.2', port: 2323 }, fastboot: { serial: 'GEAOSFASTBOOT' } } },
  lokmat: { target: 'lokmat-applpmax', adapter: 'geaos-arm64', transports: { usbSerial: { serial: 'LOKMAT1' }, mtk: { workdir: '/w', bootSlot: 'boot_a', method: 'rbl', monitorGlob: '/dev/cu.usbmodem*' } } },
  tufty: { target: 'rp2350-tufty-2350', adapter: 'rp2350-pico', transports: { usbSerial: { serial: 'fa59949adbb4802f' } } },
  noUsb: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: {} },
  legacyPath: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: { usbSerial: { path: '/dev/cu.usbmodem1' } } }
}

const neverTouchHardware = () => {
  throw new Error('Build must not access hardware')
}

test('target metadata replaces one-script-per-board wrappers', () => {
  const rotary = resolveBoardSelection({ targetName: 'esp32-s3-elecrow-rotary-2.1', targets, config, usbSerialResolver: neverTouchHardware })
  assert.equal(rotary.adapter, 'esp32-idf')
  assert.equal(rotary.targetDir, '/pkg/targets/esp32-s3-elecrow-rotary-2.1')
  assert.equal(rotary.flashSize, '16MB')
  assert.equal(rotary.idfTarget, 'esp32s3')
  assert.equal(rotary.port, '')

  const p4 = resolveBoardSelection({ targetName: 'esp32-p4-waveshare-touch-lcd-7', targets, config, usbSerialResolver: neverTouchHardware })
  assert.equal(p4.esptoolChip, 'esp32p4')
  assert.equal(p4.ipcTaskStackSize, '4096')

  const tufty = resolveBoardSelection({ targetName: 'rp2350-tufty-2350', targets, config, usbSerialResolver: neverTouchHardware })
  assert.equal(tufty.adapter, 'rp2350-pico')
  assert.deepEqual(tufty.compatibleAppPlatforms, ['esp32'])

  const lokmat = resolveBoardSelection({ boardName: 'lokmat', targets, config, usbSerialResolver: neverTouchHardware })
  assert.equal(lokmat.adapter, 'geaos-arm64')
  assert.equal(lokmat.mtkWorkdir, '/w')
  assert.equal(lokmat.mtkBootSlot, 'boot_a')
  assert.equal(lokmat.mtkMethod, 'rbl')
})

test('a build never resolves hardware; flash resolves the USB serial to a port', () => {
  const build = resolveBoardSelection({ boardName: 'amoled', targets, config, usbSerialResolver: neverTouchHardware })
  assert.equal(build.usbSerial, '14:C1:9F:26:65:08')
  assert.equal(build.port, '')
  assert.equal(build.otaHost, '192.168.1.42')

  const flash = resolveBoardSelection({
    boardName: 'amoled',
    targets,
    config,
    needs: { usbPort: true },
    usbSerialResolver({ serial }) {
      assert.equal(serial, '14:C1:9F:26:65:08')
      return '/dev/selected-com'
    }
  })
  assert.equal(flash.port, '/dev/selected-com')

  const deferred = resolveBoardSelection({ boardName: 'amoled', targets, config, needs: { usbPort: true }, deferUsbPort: true, usbSerialResolver: neverTouchHardware })
  assert.equal(deferred.port, '')

  const explicit = resolveBoardSelection({ boardName: 'amoled', targets, config, needs: { usbPort: true }, requestedPort: '/dev/explicit', usbSerialResolver: neverTouchHardware })
  assert.equal(explicit.port, '/dev/explicit')

  const rotary = resolveBoardSelection({ boardName: 'rotary', targets, config, usbSerialResolver: neverTouchHardware })
  assert.equal(rotary.usbRestartAfterFlash, 'manual')
})

test('OTA needs a host from the board or the command line', () => {
  const ota = resolveBoardSelection({ boardName: 'amoled', targets, config, needs: { otaHost: true }, usbSerialResolver: neverTouchHardware })
  assert.equal(ota.host, '192.168.1.42')
  const override = resolveBoardSelection({ boardName: 'amoled', targets, config, needs: { otaHost: true }, requestedHost: '10.0.0.9', usbSerialResolver: neverTouchHardware })
  assert.equal(override.host, '10.0.0.9')
  assert.throws(() => resolveBoardSelection({ boardName: 'noUsb', targets, config, needs: { otaHost: true } }), /transports\.ota\.host/)
})

test('boards without a USB serial fail clearly and point at the wireless path', () => {
  assert.throws(
    () => resolveBoardSelection({ boardName: 'noUsb', targets, config, needs: { usbPort: true } }),
    /defines neither transports\.usbSerial\.serial nor transports\.usbSerial\.port/
  )
  assert.throws(() => resolveBoardSelection({ boardName: 'legacyPath', targets, config }), /transports\.usbSerial\.path.*no longer supported/)
  assert.throws(() => resolveBoardSelection({ boardName: 'missing', targets, config }), /Unknown board 'missing'/)
  assert.throws(() => resolveBoardSelection({ targets, config }), /No board selected/)
  const wifiOnly = { ...config, wifi: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: { ota: { host: '10.0.0.1' } } } }
  assert.throws(() => resolveBoardSelection({ boardName: 'wifi', targets, config: wifiOnly, needs: { usbPort: true } }), /gea logs --board wifi/)
})

test('geaos boards carry their telnet and fastboot transports', () => {
  const linux = resolveBoardSelection({ boardName: 'linux', targets, config, needs: { usbPort: true }, usbSerialResolver: neverTouchHardware })
  assert.equal(linux.adapter, 'geaos-linux')
  assert.equal(linux.telnetHost, '192.168.7.2')
  assert.equal(linux.telnetPort, '2323')
  assert.equal(linux.fastbootSerial, 'GEAOSFASTBOOT')
  assert.equal(linux.targetDir, '/geaos/targets/geaos')
})

test('picotool selection prefers bus/address on macOS and the serial elsewhere', () => {
  const ioreg = () => JSON.stringify([{ IORegistryEntryChildren: [{ 'USB Serial Number': 'fa59949adbb4802f', USBBusNumber: 2, 'USB Address': 5, locationID: 0x14200000, IORegistryEntryChildren: [] }] }])
  assert.deepEqual(resolvePicotoolSelection({ serial: 'fa59949adbb4802f' }, { platform: 'linux' }), ['--ser', 'fa59949adbb4802f'])
  const mac = resolvePicotoolSelection({ serial: 'fa59949adbb4802f' }, { platform: 'darwin', ioreg })
  assert.ok(mac.includes('--ser') || mac.includes('--bus'), `expected a picotool selector, got ${mac.join(' ')}`)
})

test('USB serial resolution requires a serial and never a path', () => {
  assert.throws(() => resolveUsbSerialPort({ serial: '' }, { platform: 'linux' }), /serial/i)
})

test('custom targets compose from the chip catalog', (t) => {
  const definitionPath = path.join(fixtureDir, 'manual-amoled.json')
  const definition = JSON.parse(readFileSync(definitionPath, 'utf8'))
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const target = normalizeCustomTarget(definition, catalog)

  assert.equal(target.id, 'manual-amoled')
  assert.equal(target.chips.display.driver, 'co5300')
  assert.equal(target.chips.touch.pins.interrupt, 38)

  const header = renderBoardHeader(target)
  assert.match(header, /\.sda = GPIO_NUM_15/)
  assert.match(header, /\.cs = GPIO_NUM_12/)
  assert.match(header, /\.powerAmplifier = GPIO_NUM_46/)
  assert.match(header, /\.activeLevel = 0/)

  const cmake = renderTargetCmake(target, '/project/.gea/build/manual-amoled/gea-custom-target')
  assert.match(cmake, /\$\{GEA_CHIPS\}\/displays\/co5300\/co5300\.cpp/)
  assert.match(cmake, /chip_bindings\/touch\/ft3168\.cpp/)
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_WIDTH=410/)
  // Square corners are the default and say nothing.
  assert.doesNotMatch(cmake, /GEA_EMBEDDED_DISPLAY_(ROUND|CORNER_RADIUS)/)
  const withCorners = (value) => renderTargetCmake(
    normalizeCustomTarget({ ...definition, chips: { ...definition.chips, display: { ...definition.chips.display, corners: value } } }, catalog),
    '/project/.gea/build/manual-amoled/gea-custom-target'
  )
  assert.match(withCorners('round'), /GEA_EMBEDDED_DISPLAY_ROUND=1/)
  assert.match(withCorners(70), /GEA_EMBEDDED_DISPLAY_CORNER_RADIUS=70/)
  assert.doesNotMatch(withCorners('square'), /GEA_EMBEDDED_DISPLAY_(ROUND|CORNER_RADIUS)/)
  assert.throws(() => withCorners('oval'), /chips\.display\.corners must be/)

  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...definition.chips, display: { ...definition.chips.display, driver: 'unknown-panel' } } }, catalog),
    /has no esp32-idf binding/
  )
  assert.throws(
    () => normalizeCustomTarget({
      ...definition,
      chips: { ...definition.chips, touch: { ...definition.chips.touch, pins: { ...definition.chips.touch.pins, reset: definition.chips.display.pins.reset } } }
    }, catalog),
    /GPIO 8 is assigned to both display reset and touch reset/
  )

  const fixture = createFixture(t)
  const outDir = path.join(fixture.root, 'generated')
  const written = writeCustomTarget({ definitionPath, outDir, catalog })
  assert.equal(written.headerPath, path.join(outDir, 'board.h'))
  assert.equal(written.cmakePath, path.join(outDir, 'target.cmake'))
  assert.match(readFileSync(written.cmakePath, 'utf8'), /GEA_EMBEDDED_DISPLAY_WIDTH=410/)

  const selection = resolveBoardSelection({
    boardName: 'manual-amoled',
    targets,
    configDir: fixtureDir,
    config: { 'manual-amoled': { target: 'manual-amoled', targetDefinition: 'manual-amoled.json', appPlatform: 'esp32' } }
  })
  assert.equal(selection.target, 'manual-amoled')
  assert.equal(selection.targetDefinition, definitionPath)
  assert.equal(selection.targetDir, '/pkg/targets/esp32-s3-touch-amoled-2.06')
  assert.equal(selection.adapter, 'esp32-idf')
  assert.equal(selection.idfTarget, 'esp32s3')
})

test('a bare module composes with no peripherals at all', (t) => {
  // A headless devkit has no panel, no touch, no PMIC, no IMU, no codec and no
  // card slot. Every chip role is optional, so the definition describes the
  // hardware rather than filling in a five-chip shape it does not have.
  const definitionPath = path.join(fixtureDir, 'bare-module.json')
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const target = normalizeCustomTarget(JSON.parse(readFileSync(definitionPath, 'utf8')), catalog)

  assert.equal(target.chips.display, null)
  assert.equal(target.chips.touch, null)
  assert.equal(target.chips.power, null)
  assert.equal(target.chips.imu, null)
  assert.equal(target.chips.audio, null)
  assert.equal(target.buses.i2c, null)
  assert.equal(target.storage.microSD, null)
  assert.equal(target.flashSize, '16MB')
  // Console transport is the module's wiring: this one is reached over a
  // USB-UART bridge, not the base's native USB-Serial/JTAG port.
  assert.deepEqual(target.console, { transport: 'uart', uart: 0, baud: 115200 })
  // PSRAM wiring likewise: octal settings on a quad-wired part bring the device
  // up wrong rather than failing, so the module declares its own.
  assert.deepEqual(target.psram, { mode: 'octal', speed: 80, xip: false })

  const header = renderBoardHeader(target)
  assert.match(header, /#define GEA_BOARD_HAS_DISPLAY 0/)
  assert.match(header, /#define GEA_BOARD_HAS_TOUCH 0/)
  assert.match(header, /#define GEA_BOARD_HAS_LAUNCHER_BUTTON 1/)
  // The constants still exist so the NC-tolerant board sources keep compiling.
  assert.match(header, /\.sda = GPIO_NUM_NC/)
  assert.doesNotMatch(header, /Co5300DisplayConfig/)
  assert.match(header, /\.pin = GPIO_NUM_0/)

  const cmake = renderTargetCmake(target, '/project/.gea/build/bare-module/gea-custom-target')
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_HAS_DISPLAY 0\)/)
  assert.match(cmake, /targets\/esp32\/display_headless\.cpp/)
  assert.doesNotMatch(cmake, /displays\/co5300/)
  // An absent peripheral still has to link: the framework calls Power,
  // Accelerometer and Touchscreen whether or not the chip is on the board.
  assert.match(cmake, /targets\/esp32\/power_absent\.cpp/)
  assert.match(cmake, /targets\/esp32\/imu_absent\.cpp/)
  assert.match(cmake, /targets\/esp32\/touch_absent\.cpp/)
  // The canvas sizes the offscreen surface; without it display.h's 410x502
  // default would reserve a framebuffer for a panel that is not there.
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_WIDTH=240/)
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_HEADLESS=1/)

  const fixture = createFixture(t)
  const outDir = path.join(fixture.root, 'generated')
  const written = writeCustomTarget({ definitionPath, outDir, catalog })
  assert.match(readFileSync(written.partitionCsv, 'utf8'), /^factory, app, factory, 0x10000, 0x600000/m)

  // The module's own 16MB outranks the 32MB of the base whose stack it borrows.
  const selection = resolveBoardSelection({
    boardName: 'bare-module',
    targets,
    configDir: fixtureDir,
    config: { 'bare-module': { target: 'bare-module', targetDefinition: 'bare-module.json', appPlatform: 'esp32' } }
  })
  assert.equal(selection.flashSize, '16MB')
  assert.equal(selection.idfTarget, 'esp32s3')
})

test('GT911 bus speed and shared BOOT LED are explicit board wiring choices', () => {
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const definition = JSON.parse(readFileSync(path.join(fixtureDir, 'rgb-panel-board.json'), 'utf8'))
  const compose = () => normalizeCustomTarget(definition, catalog)
  assert.doesNotMatch(renderBoardHeader(compose()), /GEA_BOARD_TOUCH_I2C_HZ/)
  assert.doesNotMatch(renderTargetCmake(compose(), '/out'), /GEA_BUTTON_WS2812_PIN/)
  definition.chips.touch.i2cHz = 100000
  definition.chips.display.pins.data6 = 6
  definition.controls = { launcherButton: { pin: 0, activeLevel: 0, sharedWs2812: true } }
  assert.match(renderBoardHeader(compose()), /#define GEA_BOARD_TOUCH_I2C_HZ 100000/)
  assert.match(renderTargetCmake(compose(), '/out'), /GEA_BUTTON_WS2812_PIN=0/)
  definition.controls.launcherButton.activeLevel = 1
  assert.throws(compose, /active-low/)
  definition.controls.launcherButton.activeLevel = 0
  definition.chips.touch.i2cHz = 400001
  assert.throws(compose, /chips.touch.i2cHz/)
})

test('S3 driver-owned RGB scanout keeps whole bands and does not restart on every VSYNC', (t) => {
  const definition = JSON.parse(readFileSync(path.join(fixtureDir, 'rgb-panel-board.json'), 'utf8'))
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const compose = () => normalizeCustomTarget(definition, catalog)
  const display = definition.chips.display
  display.driverBounce = true
  display.restartInVsync = false
  display.bounceRows = 7
  assert.throws(compose, /driverBounce/)
  display.bounceRows = 8
  display.restartInVsync = true
  assert.throws(compose, /driverBounce/)
  display.restartInVsync = false
  definition.storage = { microSD: { interface: 'spi', exfat: true, pins: { sck: 11, mosi: 12, miso: 13, cs: 15 } } }
  const cmake = renderTargetCmake(compose(), '/out')
  assert.match(cmake, /GEA_RGB_IDF_POSITION=1/)
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_EXFAT 1\)/)
  const fixture = createFixture(t)
  definition.mainTaskStackSize = 12288
  const targetDefinition = path.join(fixture.root, 'board.json')
  writeFileSync(targetDefinition, JSON.stringify(definition))
  const board = { target: definition.id, targetDefinition }
  const select = () => resolveBoardSelection({ boardName: 'rgb', targets, config: { rgb: board } })
  assert.equal(select().mainTaskStackSize, 12288)
  board.mainTaskStackSize = 16384
  assert.equal(select().mainTaskStackSize, 16384)
})

test('a parallel RGB panel board composes with a GT911 and an I/O expander', (t) => {
  // The Waveshare 7" shape: no panel controller (the LCD peripheral scans a
  // PSRAM framebuffer out), touch reset and backlight on a CH422G, INT on a
  // GPIO. None of that fits the QSPI display block, so the RGB kind carries
  // its own timings and pins, and the expander is a role of its own.
  const definitionPath = path.join(fixtureDir, 'rgb-panel-board.json')
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const definition = JSON.parse(readFileSync(definitionPath, 'utf8'))
  const target = normalizeCustomTarget(definition, catalog)

  assert.equal(target.chips.display.interface, 'rgb')
  assert.equal(target.chips.display.pclkActiveNeg, true)
  assert.deepEqual(target.chips.display.pins.data.slice(0, 3), [14, 38, 18])
  assert.equal(target.chips.display.pins.backlight, -1)
  // Touch lines are optional: reset goes through the expander here.
  assert.equal(target.chips.touch.pins.reset, -1)
  assert.equal(target.chips.touch.pins.interrupt, 4)
  assert.deepEqual(target.chips.expander.outputs, { backlight: 2, touchReset: 1, displayReset: 3, powerAmplifier: -1 })
  assert.equal(target.chips.expander.initialOutputs, 30)

  const header = renderBoardHeader(target)
  assert.match(header, /#define GEA_BOARD_HAS_EXPANDER 1/)
  assert.match(header, /RgbPanelDisplayConfig display\{/)
  assert.match(header, /\.data = \{ GPIO_NUM_14, GPIO_NUM_38/)
  assert.match(header, /\.pclkActiveNeg = true/)
  assert.match(header, /\.backlight = GPIO_NUM_NC/)
  assert.match(header, /IoExpanderConfig expander\{ \.initialOutputs = 30, \.backlight = 2, \.touchReset = 1, \.displayReset = 3, \.address = 32, \.initialDirections = 255, \.powerAmplifier = -1 \}/)
  assert.doesNotMatch(header, /Co5300DisplayConfig/)
  assert.doesNotMatch(header, /spi_master\.h/)

  const cmake = renderTargetCmake(target, '/out')
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_DISPLAY_INTERFACE "rgb"\)/)
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_TOUCH_DRIVER "gt911"\)/)
  assert.match(cmake, /chip_bindings\/displays\/rgb_panel\.cpp/)
  assert.match(cmake, /\$\{GEA_CHIPS\}\/touch\/gt911\/gt911\.cpp/)
  assert.match(cmake, /chip_bindings\/expanders\/ch422g\.cpp/)
  assert.doesNotMatch(cmake, /touch_absent/)
  // The RGB framebuffer scans out native-order RGB565; the base's swapped
  // (panel-endian) default must not be applied on top of it.
  assert.match(cmake, /GEA_EMBEDDED_PIXEL_PANEL_ENDIAN=0/)
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_WIDTH=800/)
  // geatsc bakes colour literals and fonts for this board, not the base's.
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_PIXEL_PANEL_ENDIAN 0\)/)
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_VIEWPORT_WIDTH "800"\)/)

  // A QSPI board is untouched by any of this.
  const amoled = normalizeCustomTarget(JSON.parse(readFileSync(path.join(fixtureDir, 'manual-amoled.json'), 'utf8')), catalog)
  const amoledCmake = renderTargetCmake(amoled, '/out')
  assert.match(amoledCmake, /set\(GEA_CUSTOM_TARGET_DISPLAY_INTERFACE "qspi"\)/)
  assert.match(amoledCmake, /set\(GEA_CUSTOM_TARGET_TOUCH_DRIVER "ft3168"\)/)
  assert.doesNotMatch(amoledCmake, /GEA_EMBEDDED_PIXEL_PANEL_ENDIAN=/)
  assert.match(amoledCmake, /set\(GEA_CUSTOM_TARGET_PIXEL_PANEL_ENDIAN 1\)/)
  assert.match(amoledCmake, /set\(GEA_CUSTOM_TARGET_BOARD_ID "manual-amoled"\)/)
  assert.equal(amoled.chips.expander, null)

  // The expander sits on the I2C bus, so a board that has one must wire it.
  assert.throws(
    () => normalizeCustomTarget({ ...definition, buses: {} }, catalog),
    /buses\.i2c is required because .*chips\.expander/
  )
  // A GPIO can only carry one RGB lane.
  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...definition.chips, display: { ...definition.chips.display, pins: { ...definition.chips.display.pins, data15: 14 } } } }, catalog),
    /GPIO 14 is assigned to both display DATA0 and display DATA15/
  )
  // A display chip cannot fill the expander role.
  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...definition.chips, expander: { driver: 'co5300', interface: 'i2c' } } }, catalog),
    /Chip 'co5300' is a display, so it cannot fill the expander role/
  )

  const fixture = createFixture(t)
  const written = writeCustomTarget({ definitionPath, outDir: path.join(fixture.root, 'generated'), catalog })
  assert.match(readFileSync(written.headerPath, 'utf8'), /GEA_BOARD_HAS_EXPANDER 1/)
})

test('the CrowPanel Advance 7.0 composes: revision-probing board control, BM8563, NS4168, SPI microSD', (t) => {
  // Elecrow's 7" HMI: backlight, touch reset and amplifier lines behind a
  // PCA9557 (V1.0-V1.2) or an STC8H board MCU (V1.3+), probed at boot; the
  // GT911's INT on GPIO1; a battery-backed BM8563 on the same I2C bus.
  const definitionPath = path.join(fixtureDir, 'crowpanel-advance-7.json')
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const definition = JSON.parse(readFileSync(definitionPath, 'utf8'))
  const target = normalizeCustomTarget(definition, catalog)

  assert.equal(target.chips.expander.driver, 'elecrow_board_control')
  assert.equal(target.chips.expander.address, 0x18)
  assert.deepEqual(target.chips.expander.outputs, { backlight: 1, touchReset: 2, displayReset: -1, powerAmplifier: -1 })
  assert.equal(target.chips.touch.pins.interrupt, 1)
  assert.equal(target.chips.rtc.driver, 'bm8563')
  assert.deepEqual(target.chips.display.pins.data, [21, 47, 48, 45, 38, 9, 10, 11, 12, 13, 14, 7, 17, 18, 3, 46])
  assert.deepEqual(target.console, { transport: 'uart', baud: 115200, uart: 0 })

  const header = renderBoardHeader(target)
  assert.match(header, /#define GEA_BOARD_HAS_RTC 1/)
  assert.match(header, /IoExpanderConfig expander\{ \.initialOutputs = 20, \.backlight = 1, \.touchReset = 2, \.displayReset = -1, \.address = 24, \.initialDirections = 225, \.powerAmplifier = -1 \}/)

  const cmake = renderTargetCmake(target, '/out')
  assert.match(cmake, /chip_bindings\/expanders\/elecrow_board_control\.cpp/)
  assert.match(cmake, /\$\{GEA_CHIPS\}\/rtc\/bm8563\/bm8563\.cpp/)
  assert.match(cmake, /chip_bindings\/rtc\/bm8563\.cpp/)
  assert.match(cmake, /GEA_BOARD_HAS_RTC=1/)

  // A bare I2S amplifier: no codec, so no I2C requirement and no ES8311 shape.
  assert.equal(target.chips.audio.kind, 'i2s-amplifier')
  assert.deepEqual(target.chips.audio.expander, { shutdown: 4, mute: 3 })
  assert.match(header, /I2sAmplifierAudioConfig audio\{/)
  assert.match(header, /\.micBclk = GPIO_NUM_19, \.micWs = GPIO_NUM_2, \.micDin = GPIO_NUM_20/)
  assert.match(header, /\.expanderShutdown = 4, \.expanderMute = 3,\n  \.micFormat = 2/)
  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...definition.chips, audio: { ...definition.chips.audio, microphone: 'analog' } } }, catalog),
    /chips\.audio\.microphone must be i2s, pdm or auto/
  )
  assert.doesNotMatch(header, /Es8311AudioConfig/)
  // Its binding is compiled only when the app uses audio, so it is not a peripheral source.
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_AUDIO_DRIVER "ns4168"\)/)
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_AUDIO_SOURCES\n.*chip_bindings\/audio\/ns4168\.cpp/)
  assert.doesNotMatch(cmake.split('GEA_CUSTOM_TARGET_PERIPHERAL_SOURCES')[1].split(')')[0], /ns4168/)
  // A microphone pin cannot double as a display lane.
  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...definition.chips, audio: { ...definition.chips.audio, pins: { ...definition.chips.audio.pins, micDin: 21 } } } }, catalog),
    /GPIO 21 is assigned to both display DATA0 and microphone DIN/
  )
  // Expander lines need an expander.
  const { expander: _expander, ...noExpander } = definition.chips
  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...noExpander, display: { ...definition.chips.display } } }, catalog),
    /chips\.audio\.expander names expander lines, but the board has no chips\.expander/
  )

  // A board without an RTC says so, so app_main does not reach for one.
  assert.match(renderBoardHeader(normalizeCustomTarget(JSON.parse(readFileSync(path.join(fixtureDir, 'rgb-panel-board.json'), 'utf8')), catalog)), /#define GEA_BOARD_HAS_RTC 0/)
  // The board control has eight lines.
  assert.throws(
    () => normalizeCustomTarget({ ...definition, chips: { ...definition.chips, expander: { ...definition.chips.expander, outputs: { backlight: 8 } } } }, catalog),
    /chips\.expander\.outputs\.backlight/
  )
  // An RTC on the I2C bus needs the bus.
  const { expander, touch, ...rtcOnly } = definition.chips
  assert.throws(() => normalizeCustomTarget({ ...definition, chips: rtcOnly, buses: {} }, catalog), /buses\.i2c is required because chips\.rtc/)

  const fixture = createFixture(t)
  const written = writeCustomTarget({ definitionPath, outDir: path.join(fixture.root, 'generated'), catalog })
  assert.match(readFileSync(written.headerPath, 'utf8'), /GEA_BOARD_HAS_RTC 1/)
})

test('the CrowPanel Advanced 5.0 composes on the esp32-p4 base: hosted C6, SC2336 camera, STC8H1K17 board control', () => {
  // The shipped definition against the shipped catalog: the P4 base takes the
  // same JSON shape as the S3, plus the P4's own hosted radio and MIPI camera.
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const catalog = loadChipCatalogFromDir(path.join(repo, 'core/packages/chips'))
  const definition = JSON.parse(readFileSync(path.join(repo, 'targets/targets/esp32-p4/elecrow/crowpanel-advanced-5.0.json'), 'utf8'))
  const target = normalizeCustomTarget(definition, catalog)

  assert.equal(target.extends, 'esp32-p4')
  assert.equal(target.mcu, 'esp32p4')
  // GPIO49-54 exist on the P4 (the S3 stops at 48).
  assert.deepEqual(target.wireless.pins, { clk: 53, cmd: 54, d0: 52, d1: 51, d2: 50, d3: 49, reset: 20 })
  assert.equal(target.camera.sensor, 'sc2336')
  assert.equal(target.camera.reset.expander, 1)
  // Three scan buffers at 61Hz (Elecrow: two at 42.5Hz), no VSYNC restart.
  assert.equal(target.chips.display.scanFramebuffers, 3)
  assert.equal(target.chips.display.pclkHz, 26000000)
  assert.equal(target.chips.display.restartInVsync, false)
  // QIO 80MHz flash, as in Elecrow's firmware: at DIO 40MHz the PSRAM-scanned panel underran.
  assert.equal(target.flashMode, 'qio')
  assert.equal(target.flashFreq, 80)

  const header = renderBoardHeader(target)
  assert.match(header, /#define GEA_BOARD_HAS_CAMERA 1/)
  assert.match(header, /#define GEA_BOARD_HAS_HOSTED_WIRELESS 1/)
  assert.match(header, /CameraConfig camera\{ \.name = "mipi-csi-sc2336", \.sccbSda = GPIO_NUM_33, \.sccbScl = GPIO_NUM_34, \.reset = GPIO_NUM_NC, \.expanderReset = 1/)
  assert.match(header, /HostedConfig hosted\{ \.clk = GPIO_NUM_53/)

  const cmake = renderTargetCmake(target, '/out')
  assert.match(cmake, /chip_bindings\/expanders\/elecrow_stc8h1k17\.cpp/)
  assert.match(cmake, /chip_bindings\/power\/elecrow_stc8h1k17\.cpp/)
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_RGB_BOUNCE=0/)
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_RGB_PCLK_IDLE_HIGH=1/)

  // The S3-only and P4-only parts stay on their own base.
  assert.throws(() => normalizeCustomTarget({ ...definition, psram: { mode: 'octal' } }, catalog), /psram on the esp32-p4 base takes only xip/)
  // What a P4 board may state: XIP from its in-package PSRAM and the L2 cache.
  const tuned = normalizeCustomTarget({ ...definition, psram: { xip: true }, cache: { l2SizeKb: 256, l2LineBytes: 128 } }, catalog)
  assert.deepEqual(tuned.psram, { mode: 'in-package', speed: 0, xip: true })
  assert.deepEqual(tuned.cache, { l2SizeKb: 256, l2LineBytes: 128 })
  assert.throws(() => normalizeCustomTarget({ ...definition, cache: { l2SizeKb: 300 } }, catalog), /l2SizeKb/)
  assert.throws(() => normalizeCustomTarget({ ...definition, mcu: 'esp32s3' }, catalog), /mcu 'esp32s3' is not supported\. Supported value: esp32p4/)
  assert.throws(() => normalizeCustomTarget({ ...definition, extends: 'esp32-c3' }, catalog), /extends must be one of esp32-s3, esp32-p4, esp32-s31/)
  assert.throws(
    () => normalizeCustomTarget({ ...definition, camera: { ...definition.camera, sccb: { sda: 45, scl: 34 } } }, catalog),
    /GPIO 45 is assigned to both I2C SDA and camera SCCB SDA/
  )
})

test('the Waveshare ESP32-S31-Touch-LCD-4.3C composes on the esp32-s31 base: RGB panel, GT911, switched microSD supply', () => {
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const catalog = loadChipCatalogFromDir(path.join(repo, 'core/packages/chips'))
  const definition = JSON.parse(readFileSync(path.join(repo, 'targets/targets/esp32-s31/waveshare/touch-lcd-4.3c.json'), 'utf8'))
  const target = normalizeCustomTarget(definition, catalog)

  assert.equal(target.extends, 'esp32-s31')
  assert.equal(target.mcu, 'esp32s31')
  // Waveshare's timing at 26MHz; three framebuffers scanned straight from PSRAM
  // (always-swap drawing keeps one hidden while two alternate on the panel).
  assert.equal(target.chips.display.pclkHz, 26000000)
  assert.equal(target.chips.display.scanFramebuffers, 3)
  assert.equal(target.chips.display.backlightActiveLow, true)
  // GPIO49-61 exist on the S31.
  assert.equal(target.storage.microSD.pins.power, 56)
  assert.equal(target.storage.microSD.pins.powerActiveLevel, 0)

  const header = renderBoardHeader(target)
  assert.match(header, /SdMmcConfig storage\{ \.clk = GPIO_NUM_24, \.cmd = GPIO_NUM_25, \.data0 = GPIO_NUM_20, \.power = GPIO_NUM_56, \.powerActiveLevel = 0 \}/)
  assert.match(header, /Ft3168TouchConfig touch\{ \.reset = GPIO_NUM_46, \.interrupt = GPIO_NUM_2, \.swapXy = false, \.mirrorX = false, \.mirrorY = false \}/)

  const cmake = renderTargetCmake(target, '/out')
  assert.match(cmake, /chip_bindings\/displays\/rgb_panel\.cpp/)
  assert.match(cmake, /chip_bindings\/touch\/gt911\.cpp/)
  assert.match(cmake, /GEA_EMBEDDED_DISPLAY_RGB_BOUNCE=0/)

  // The S31 base sets up its own PSRAM; pins stop at GPIO61.
  assert.throws(() => normalizeCustomTarget({ ...definition, psram: { mode: 'octal' } }, catalog), /psram is not configurable on the esp32-s31 base/)
  assert.throws(() => normalizeCustomTarget({ ...definition, storage: { microSD: { ...definition.storage.microSD, pins: { ...definition.storage.microSD.pins, power: 62 } } } }, catalog), /storage\.microSD\.pins\.power must be an integer from 0 through 61/)
})

test('the VIEWE DesKnob composes on the esp32-s31 base: QSPI panel, codec on its own bus, LED ring, ADC battery', () => {
  const repo = path.resolve(import.meta.dirname, '../..')
  const catalog = loadChipCatalogFromDir(path.join(repo, 'core/packages/chips'))
  const read = () => JSON.parse(readFileSync(path.join(repo, 'targets/targets/esp32-s31/viewe/desknob.json'), 'utf8'))
  const compose = (change = () => {}) => {
    const definition = read()
    change(definition)
    return normalizeCustomTarget(definition, catalog)
  }
  const header = renderBoardHeader(compose())
  assert.match(header, /I2cBusConfig i2c\{ \.sda = GPIO_NUM_10, \.scl = GPIO_NUM_9 \}/)
  assert.match(header, /#define GEA_BOARD_HAS_AUX_I2C 1/)
  assert.match(header, /I2cBusConfig auxiliaryI2c\{ \.sda = GPIO_NUM_40, \.scl = GPIO_NUM_35 \}/)
  assert.match(header, /\.controlSda = GPIO_NUM_40, \.controlScl = GPIO_NUM_35,\s+\.mclkUnused = true,\s+\.micGainDb = 24/)
  assert.match(header, /AdcBatteryConfig battery\{ \.sense = GPIO_NUM_51, \.dividerMilli = 2500 \}/)
  assert.match(header, /#define GEA_BOARD_MICROSD_4BIT 1/)
  assert.match(header, /\.data1 = GPIO_NUM_21, \.data2 = GPIO_NUM_22, \.data3 = GPIO_NUM_23/)
  assert.match(header, /DetentKnobConfig knob\{ \.clockwise = GPIO_NUM_2, \.counterClockwise = GPIO_NUM_3/)

  const cmake = renderTargetCmake(compose(), '/out')
  assert.match(cmake, /set\(GEA_CUSTOM_QSPI_PCLK_HZ 60000000\)/)
  for (const define of [
    'GEA_BOARD_BACKLIGHT_PIN=7',
    'GEA_BOARD_BACKLIGHT_PWM_HZ=25000',
    'GEA_EMBEDDED_DISPLAY_UPLOAD_BOTTOM_UP=1',
    'GEA_BOARD_DISPLAY_TE_PULLUP=1',
    'GEA_BUTTON_WS2812_PIN=61',
    'GEA_BUTTON_WS2812_COUNT=12',
    'GEA_BUTTON_WS2812_PUSH_PULL=1'
  ]) assert.ok(cmake.includes(define), define)
  for (const source of ['displays/gc9b72.cpp', 'touch/cst826.cpp', 'power/adc_battery.cpp', 'audio/es8311.cpp', 'input/detent_knob.cpp']) {
    assert.ok(cmake.includes(source), source)
  }

  const upright = renderTargetCmake(compose((d) => { delete d.chips.display.rotation }), '/out')
  assert.doesNotMatch(upright, /UPLOAD_BOTTOM_UP/)
  assert.throws(() => compose((d) => { d.chips.display.rotation = 90 }), /rotation must be 0 or 180/)
  assert.throws(() => compose((d) => { d.controls.launcherButton.sharedWs2812.drive = 'pull-down' }), /open-drain or push-pull/)
  assert.throws(() => compose((d) => { d.controls.launcherButton.sharedWs2812.count = 65 }), /sharedWs2812\.count/)
  assert.throws(() => compose((d) => { d.chips.audio.micGainDb = 43 }), /micGainDb/)
  assert.throws(() => compose((d) => { d.chips.power.pins.sense = 61 }), /GPIO 61 is assigned to both/)
  assert.throws(() => compose((d) => { d.chips.audio.i2c.sda = 10 }), /GPIO 10 is assigned to both/)
  assert.throws(() => compose((d) => { delete d.storage.microSD.pins.data3 }), /data3/)

  assert.match(header, /#define GEA_BOARD_HAS_USB_DEVICE 1/)
  assert.match(renderBoardHeader(compose((d) => { delete d.usb })), /#define GEA_BOARD_HAS_USB_DEVICE 0/)
  assert.throws(() => compose((d) => { d.usb.device = 'full-speed' }), /usb\.device/)
})

test('the ESP-Mosaico composes on the esp32-s31 base and brings its own code as an extension', (t) => {
  const repo = path.resolve(import.meta.dirname, '../..')
  const catalog = loadChipCatalogFromDir(path.join(repo, 'core/packages/chips'))
  const definitionPath = path.join(repo, 'targets/targets/esp32-s31/espressif/mosaico.json')
  const read = () => JSON.parse(readFileSync(definitionPath, 'utf8'))
  const compose = (change = () => {}) => {
    const definition = read()
    change(definition)
    return normalizeCustomTarget(definition, catalog)
  }
  const extension = path.join(path.dirname(definitionPath), 'mosaico')
  assert.equal(customTargetExtension(definitionPath, read()), extension)
  assert.equal(customTargetExtension(definitionPath, { ...read(), extension: undefined }), '')
  assert.throws(() => customTargetExtension(definitionPath, { extension: 'no-such-folder' }), /extension folder was not found/)
  assert.throws(() => compose((d) => { d.extension = '../other-board' }), /extension must name a folder beside the definition/)

  const cmake = renderTargetCmake(compose(), '/out', new Set(), extension)
  assert.ok(cmake.includes(`set(GEA_CUSTOM_TARGET_EXTENSION_DIR "${extension.split(path.sep).join('/')}")`))
  assert.match(cmake, /set\(GEA_CUSTOM_QSPI_PCLK_HZ 80000000\)/)
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_CSS_DEVICE_PIXEL_RATIO "1\.5"\)/)
  for (const define of [
    'GEA_BOARD_TOUCH_CST9220=1',
    'GEA_BOARD_BMI270_I2C_ADDRESS=105',
    'GEA_BOARD_ES8311_I2C_ADDRESS=25',
    'GEA_EMBEDDED_DISPLAY_CORNER_RADIUS=77'
  ]) assert.ok(cmake.includes(define), define)
  for (const source of ['displays/co5300.cpp', 'touch/cst9217.cpp', 'imu/bmi270.cpp', 'audio/es8311.cpp', 'power_absent.cpp']) {
    assert.ok(cmake.includes(source), source)
  }
  // A definition with no extension names none, and its board.h stands alone.
  assert.match(renderTargetCmake(compose(), '/out'), /set\(GEA_CUSTOM_TARGET_EXTENSION_DIR ""\)/)
  assert.doesNotMatch(renderBoardHeader(compose()), /board_extension\.h/)
  assert.throws(() => compose((d) => { d.chips.touch.variant = 'cst816' }), /variant 'cst816' is not known/)
  assert.throws(() => compose((d) => { d.chips.display.devicePixelRatio = 9 }), /devicePixelRatio/)
  assert.throws(() => compose((d) => { d.chips.imu.address = 200 }), /chips\.imu\.address/)

  const outDir = mkdtempSync(path.join(os.tmpdir(), 'gea-mosaico-target-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const written = writeCustomTarget({ definitionPath, outDir, catalog })
  assert.equal(written.extensionDir, extension)
  const header = readFileSync(written.headerPath, 'utf8')
  assert.match(header, /I2cBusConfig i2c\{ \.sda = GPIO_NUM_56, \.scl = GPIO_NUM_3 \}/)
  assert.match(header, /LauncherButtonConfig launcherButton\{ \.pin = GPIO_NUM_7, \.activeLevel = 0 \}/)
  assert.match(header, /\}  \/\/ namespace gea::platform::board\n[\s\S]*#include "board_extension\.h"/)

  // The registry entry builds the base project with this definition, and keeps
  // how the board is flashed.
  const registry = JSON.parse(readFileSync(path.join(repo, 'targets/targets.json'), 'utf8'))['esp32-s31-espressif-mosaico']
  assert.equal(registry.targetPath, 'targets/esp32-s31/base')
  assert.equal(registry.definition, 'targets/esp32-s31/espressif/mosaico.json')
  assert.equal(registry.manualBoot, true)
  assert.equal(registry.usbAppUpdate, 'geadev-ota')
})

test('a composed target shipped by @geastack/targets needs no per-project definition', () => {
  // The whole point of promoting a composed board into the targets package: an
  // alias names the target and nothing else, and every project resolves it the
  // same way. Before this, `targetDefinition` was an alias-only field, so a
  // composed board could only ever live in one project's .gea directory.
  const fixtureDir = path.join(import.meta.dirname, 'fixtures', 'custom-target')
  const shipped = {
    ...targets,
    'bare-module': {
      adapter: 'esp32-idf',
      targetDir: targets['esp32-s3-touch-amoled-2.06'].targetDir,
      definitionPath: path.join(fixtureDir, 'bare-module.json'),
      appPlatform: 'esp32',
      idfTarget: 'esp32s3',
      flashSize: '32MB'
    }
  }

  const selection = resolveBoardSelection({
    boardName: 'bare-module',
    targets: shipped,
    config: { 'bare-module': { target: 'bare-module' } }
  })
  assert.equal(selection.targetDefinition, path.join(fixtureDir, 'bare-module.json'))
  // Read through to the definition: the base it extends supplies the adapter
  // and the project directory, the definition supplies the module's own flash.
  assert.equal(selection.flashSize, '16MB')
  assert.equal(selection.adapter, 'esp32-idf')
  assert.equal(selection.idfTarget, 'esp32s3')

  // An alias that carries its own definition still wins: someone describing the
  // module on their desk outranks the registry's description of it in general.
  const overridden = resolveBoardSelection({
    boardName: 'bare-module',
    targets: shipped,
    configDir: fixtureDir,
    config: { 'bare-module': { target: 'bare-module', targetDefinition: 'bare-module.json' } }
  })
  assert.equal(overridden.targetDefinition, path.join(fixtureDir, 'bare-module.json'))

  // A registry entry that names a definition nobody shipped fails closed.
  const broken = { ...shipped, 'bare-module': { ...shipped['bare-module'], definitionPath: path.join(fixtureDir, 'absent.json') } }
  assert.throws(
    () => resolveBoardSelection({ boardName: 'bare-module', targets: broken, config: { 'bare-module': { target: 'bare-module' } } }),
    /not in @geastack\/targets/
  )
})

test('a board with no USB serial is identified by its recorded port', () => {
  // The ESP32-S3's built-in USB Serial/JTAG publishes no iSerialNumber, so
  // every platform reports an empty serial for it; the port is then the only
  // identity such a board can carry.
  const byPort = { ...config, jtag: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: { usbSerial: { port: 'COM3' } } } }
  const selection = resolveBoardSelection({ boardName: 'jtag', targets, config: byPort, needs: { usbPort: true }, usbSerialResolver: neverTouchHardware })
  assert.equal(selection.port, 'COM3')
})

test('a recorded serial still wins over a recorded port', () => {
  const both = { ...config, dual: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: { usbSerial: { serial: 'ABC123', port: 'COM9' } } } }
  const selection = resolveBoardSelection({ boardName: 'dual', targets, config: both, needs: { usbPort: true }, usbSerialResolver: () => '/dev/resolved-from-serial' })
  assert.equal(selection.port, '/dev/resolved-from-serial')
})

test("an app's own display size silences the board's canvas defines", () => {
  // Both used to reach the compiler on one command line, and a disagreement
  // between them is a redefinition error rather than something a build log
  // explains. An app that declares a display size has said something more
  // specific than the board's default canvas, so the board defers -- the same
  // way it already defers to the app's sdkconfig.
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const target = normalizeCustomTarget(JSON.parse(readFileSync(path.join(fixtureDir, 'bare-module.json'), 'utf8')), catalog)

  const quiet = renderTargetCmake(target, '/out', new Set(['GEA_EMBEDDED_DISPLAY_WIDTH', 'GEA_EMBEDDED_DISPLAY_HEIGHT']))
  assert.doesNotMatch(quiet, /GEA_EMBEDDED_DISPLAY_WIDTH=/)
  assert.doesNotMatch(quiet, /GEA_EMBEDDED_DISPLAY_HEIGHT=/)
  // Whether the board has a panel is the board's own fact, not the app's, so it
  // is still declared -- otherwise a headless board would build the panel path.
  assert.match(quiet, /GEA_EMBEDDED_DISPLAY_HEADLESS=1/)

  // An app that says nothing still gets the board's canvas, unchanged.
  const unchanged = renderTargetCmake(target, '/out')
  assert.match(unchanged, /GEA_EMBEDDED_DISPLAY_WIDTH=240/)
  assert.match(unchanged, /GEA_EMBEDDED_DISPLAY_HEIGHT=240/)
  assert.match(unchanged, /GEA_EMBEDDED_DISPLAY_HEADLESS=1/)
})


test('RGB controller configuration keeps command bytes and active-low backlight', () => {
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const definition = JSON.parse(readFileSync(path.join(fixtureDir, 'rgb-panel-board.json'), 'utf8'))
  definition.chips.expander.outputs = {}
  definition.chips.display.backlightActiveLow = true
  definition.chips.display.controller = {
    cs: 0, clock: 2, data: 1, reset: 5, addressSelect: 6,
    commands: [{ command: 0x11, data: [], delayMs: 120 }, { command: 0x3a, data: [0x66] }]
  }
  const target = normalizeCustomTarget(definition, catalog)
  const header = renderBoardHeader(target)
  assert.match(header, /#define GEA_BOARD_HAS_RGB_CONTROLLER 1/)
  assert.match(header, /\.backlightActiveLow = true/)
  assert.match(header, /RgbControllerConfig rgbController\{ 0, 2, 1, 5, 6 \}/)
  assert.match(header, /\{ 58, \{ 102 \}, 1, 0 \}/)
  definition.chips.display.controller.commands[1].data = [256]
  assert.throws(() => normalizeCustomTarget(definition, catalog), /controller data/)
  definition.chips.display.controller.commands[1].data = [0x66]
  delete definition.chips.expander
  assert.throws(() => normalizeCustomTarget(definition, catalog), /requires an I\/O expander/)
})

test('audio supports a separate microphone ADC and expander amplifier', () => {
  const catalog = loadChipCatalogFromDir(fixtureDir)
  const definition = JSON.parse(readFileSync(path.join(fixtureDir, 'manual-amoled.json'), 'utf8'))
  definition.chips.audio.es7210Address = 0x40
  delete definition.chips.audio.pins.powerAmplifier
  const header = renderBoardHeader(normalizeCustomTarget(definition, catalog))
  assert.match(header, /\.powerAmplifier = GPIO_NUM_NC, \.es7210Address = 64/)
})


test('custom QSPI startup preserves command bytes, empty payloads, delays and both offsets', () => {
  const definition = JSON.parse(readFileSync(path.join(fixtureDir, 'manual-amoled.json'), 'utf8'))
  const catalog = loadChipCatalogFromDir(fixtureDir)
  definition.chips.display.pclkHz = 40000000
  definition.chips.display.panel = { transferMode: 'bitmap', minChunkRows: 2, xGap: 22, yGap: 3, initCommands: [
    { command: 17, delayMs: 120 },
    { command: 196, data: [128] },
    { command: 42, data: [0, 22, 1, 175] }
  ] }
  const target = normalizeCustomTarget(definition, catalog)
  assert.deepEqual(target.chips.display.panel.initCommands[0], { command: 17, data: [], delayMs: 120 })
  const header = renderQspiPanelHeader(target)
  assert.match(renderTargetCmake(target, '/build'), /GEA_CUSTOM_QSPI_TRANSFER_MODE \"bitmap\"/)
  assert.match(header, /GEA_QSPI_PANEL_X_GAP 22/)
  assert.match(header, /GEA_QSPI_PANEL_Y_GAP 3/)
  assert.match(header, /17, nullptr, 0, 120/)
  assert.match(header, /data2\[\] = \{ 0, 22, 1, 175 \}/)
  assert.match(renderTargetCmake(target, '/build'), /GEA_CUSTOM_QSPI_PANEL_CONFIG=1/)
  assert.match(renderTargetCmake(target, '/build'), /GEA_EMBEDDED_DISPLAY_FLUSH_CHUNK_MIN=2/)
  assert.match(renderTargetCmake(target, '/build'), /set\(GEA_CUSTOM_QSPI_PCLK_HZ 40000000\)/)
  for (const panel of [{ minChunkRows: 0 }, { minChunkRows: 3 }, { transferMode: 'unknown' }, { initCommands: [] }, { initCommands: [{ command: 256 }] }, { initCommands: [{ command: 17, data: [256] }] }, { xGap: -1 }, { initCommands: [{ command: 17, delayMs: -1 }] }]) {
    definition.chips.display.panel = panel
    assert.throws(() => normalizeCustomTarget(definition, catalog))
  }
  delete definition.chips.display.panel
  const preset = normalizeCustomTarget(definition, catalog)
  assert.doesNotMatch(renderTargetCmake(preset, '/build'), /GEA_CUSTOM_QSPI_PANEL_CONFIG/)
  assert.doesNotMatch(renderQspiPanelHeader(preset), /#define GEA_QSPI_PANEL/)
})

test('a board with two USB ports lists both serials; the attached one is used', () => {
  const twoPorts = { boards: { p4: { target: 'esp32-p4-waveshare-touch-lcd-7', transports: { usbSerial: { serial: ['80:F1:B2:D0:6C:BF', '5AE6036666'] } } } } }
  const build = resolveBoardSelection({ boardName: 'p4', targets, config: twoPorts, usbSerialResolver: neverTouchHardware })
  assert.equal(build.usbSerial, '80:F1:B2:D0:6C:BF')
  const asked = []
  const flash = resolveBoardSelection({
    boardName: 'p4',
    targets,
    config: twoPorts,
    needs: { usbPort: true },
    usbSerialResolver({ serial }) {
      asked.push(serial)
      if (serial === '5AE6036666') return '/dev/uart-bridge'
      throw new Error('not attached')
    }
  })
  assert.equal(flash.usbSerial, '5AE6036666')
  assert.equal(flash.port, '/dev/uart-bridge')
  assert.deepEqual(flash.usbSerials, ['80:F1:B2:D0:6C:BF', '5AE6036666'])
  assert.deepEqual(asked, ['80:F1:B2:D0:6C:BF', '5AE6036666'], 'each serial is looked up once')
  assert.throws(() => resolveBoardSelection({
    boardName: 'p4',
    targets,
    config: twoPorts,
    needs: { usbPort: true },
    usbSerialResolver: ({ serial }) => `/dev/port-${serial}`
  }), /Several of this board's USB serials are attached at once/)
  // The CLI defers the lookup; the selection still carries every serial.
  const deferred = resolveBoardSelection({ boardName: 'p4', targets, config: twoPorts, needs: { usbPort: true }, deferUsbPort: true, usbSerialResolver: neverTouchHardware })
  assert.equal(deferred.port, '')
  assert.deepEqual(deferred.usbSerials, ['80:F1:B2:D0:6C:BF', '5AE6036666'])
})

test('the Waveshare ESP32-P4 knob drives its plain-ESP32 radio through esp-extconn and keeps time on a PCF85063', () => {
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const catalog = loadChipCatalogFromDir(path.join(repo, 'core/packages/chips'))
  const definition = JSON.parse(readFileSync(path.join(repo, 'targets/targets/esp32-p4/waveshare/knob-touch-amoled-1.75.json'), 'utf8'))
  const target = normalizeCustomTarget(definition, catalog)

  assert.equal(target.wireless.stack, 'esp-extconn')
  assert.equal(target.wireless.coprocessor, 'esp32')
  assert.deepEqual(target.wireless.pins, { clk: 18, cmd: 19, d0: 14, d1: 15, d2: 16, d3: 17, enable: 54, boot: 6 })
  assert.equal(target.chips.rtc.driver, 'pcf85063')

  const header = renderBoardHeader(target)
  assert.match(header, /#define GEA_BOARD_HAS_EXTCONN_WIRELESS 1/)
  assert.match(header, /#define GEA_BOARD_HAS_HOSTED_WIRELESS 0/)
  assert.match(header, /#define GEA_BOARD_HAS_RTC 1/)
  assert.doesNotMatch(header, /HostedConfig/)

  const cmake = renderTargetCmake(target, '/out')
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_HAS_EXTCONN_WIRELESS 1\)/)
  assert.match(cmake, /chip_bindings\/haptics\/drv8837\.cpp/)
  assert.match(cmake, /set\(GEA_CUSTOM_TARGET_REQUIRES [^)]*esp_driver_gptimer esp_hal_systimer\b/)
  assert.match(cmake, /chip_bindings\/rtc\/pcf85063\.cpp/)
})

test('Viewe WBA sequences JD9165 power rails and uses a separate PWM backlight', () => {
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const catalog = loadChipCatalogFromDir(path.join(repo, 'core/packages/chips'))
  const definition = JSON.parse(readFileSync(path.join(repo, 'targets/targets/esp32-p4/viewe/uep4s070h1024v600c-wba.json'), 'utf8'))
  const target = normalizeCustomTarget(definition, catalog)
  const header = renderBoardHeader(target)
  assert.match(header, /GPIO_NUM_4, 30 \},\s*\{ GPIO_NUM_5, 0 \}/)
  assert.match(header, /\.backlight = GPIO_NUM_23/)
  assert.match(renderTargetCmake(target, '/include'), /GEA_I2S_AMP_ENABLE_PIN=31/)
  // Its core supply cannot hold the P4's 360 MHz.
  assert.match(renderTargetCmake(target, '/include'), /GEA_P4_CPU_MHZ=320\n/)
  assert.doesNotMatch(renderTargetCmake(normalizeCustomTarget({ ...definition, cpuFreq: undefined }, catalog), '/include'), /GEA_P4_CPU_MHZ/)
  assert.throws(() => normalizeCustomTarget({ ...definition, cpuFreq: 300 }, catalog), /cpuFreq must be 320/)
  assert.throws(() => normalizeCustomTarget({ ...definition, chipRevision: 3 }, catalog), /cpuFreq is only meaningful/)
  assert.deepEqual(target.chips.display.initCommands.slice(-2), [
    { command: 17, data: [], delayMs: 120 },
    { command: 41, data: [], delayMs: 20 }
  ])
  definition.chips.display.powerSequence[0].pin = 23
  assert.throws(() => normalizeCustomTarget(definition, catalog), /23/)
  definition.chips.display.powerSequence = []
  delete definition.chips.display.pins.backlight
  const withoutRails = renderBoardHeader(normalizeCustomTarget(definition, catalog))
  assert.doesNotMatch(withoutRails, /GEA_DSI_POWER_SEQUENCE/)
  assert.match(withoutRails, /\.backlight = GPIO_NUM_NC/)
})
