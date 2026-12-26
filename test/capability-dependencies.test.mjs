import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { capabilitiesFromAnalysis, withBoardPeripherals } from '../src/esp32/capabilities.mjs'
import { prepareCapabilityDependencies, selectDependencies } from '../src/esp32/dependencies.mjs'
import { Sdkconfig, layerSdkconfigDefaults } from '../src/esp32/sdkconfig.mjs'
import { renderBuildCmake, resolveBuildConfig } from '../src/build-config.mjs'

test('camera and AEC are inferred independently of ordinary audio playback', () => {
  const app = { packageJson: {} }
  const voice = capabilitiesFromAnalysis(app, {
    bindings: ['audio', 'camera', 'websocket'], features: ['audio-capture', 'audio-playback'],
  })
  assert.equal(voice.camera, true)
  assert.equal(voice.aec, true)
  assert.equal(voice.network, true)
  const playback = capabilitiesFromAnalysis(app, { bindings: ['audio'], features: ['audio-playback'] })
  assert.equal(playback.aec, false)
  assert.equal(playback.camera, false)
  const resolved = resolveBuildConfig({ app: { manifest: {} }, platform: 'esp32', capabilities: voice })
  assert.equal(resolved.capabilities.aec, true)
  assert.ok(resolved.defines.includes('GEA_AUDIO_ECHO_CANCELLATION=1'))
  assert.ok(resolved.defines.includes('GEA_AUDIO_FULL_DUPLEX=1'))
})

test('microphone capture with echoCancellation: false does not turn on AEC', () => {
  const app = { packageJson: {} }
  const analyzer = features => capabilitiesFromAnalysis(app, { bindings: ['audio'], features: ['audio-capture', 'audio-playback', ...features] })
  const spectrum = analyzer(['audio-capture-without-echo-cancellation'])
  assert.equal(spectrum.aec, false)
  const resolved = resolveBuildConfig({ app: { manifest: {} }, platform: 'esp32', capabilities: spectrum })
  assert.ok(!resolved.defines.some(define => define.startsWith('GEA_AUDIO_ECHO_CANCELLATION=')))
  // One request that keeps echo cancellation is enough to need it.
  assert.equal(analyzer(['audio-capture-without-echo-cancellation', 'audio-capture-echo-cancellation']).aec, true)
  assert.equal(analyzer(['audio-capture-echo-cancellation']).aec, true)
})

test('the S31 radios and the USB drive are built only for a board that has them', () => {
  const app = { packageJson: {} }
  const knob = { mcu: 'esp32s31', chips: { audio: { driver: 'es8311' } }, storage: { microSD: {} }, usb: { device: 'high-speed' } }
  const built = (bindings, definition) => {
    const { ieee802154, usb_drive, bluetooth_speaker, audio } = withBoardPeripherals(capabilitiesFromAnalysis(app, { bindings, features: [] }), definition)
    return { ieee802154, usb_drive, bluetooth_speaker, audio }
  }
  const none = { ieee802154: false, usb_drive: false, bluetooth_speaker: false, audio: false }
  assert.deepEqual(built([], knob), none)
  assert.deepEqual(built(['ieee802154', 'usb-drive'], knob), { ...none, ieee802154: true, usb_drive: true })
  assert.deepEqual(built(['bluetooth-speaker'], knob), { ...none, bluetooth_speaker: true, audio: true })
  assert.deepEqual(built(['usb-drive'], { ...knob, usb: undefined }), none)
  assert.deepEqual(built(['bluetooth-speaker'], { ...knob, chips: {} }), none)
  const all = ['ieee802154', 'usb-drive', 'bluetooth-speaker']
  assert.deepEqual(built(all, { ...knob, mcu: 'esp32s3' }), none)
  assert.deepEqual(built(all, null), none)
  assert.equal(withBoardPeripherals(capabilitiesFromAnalysis(app, { bindings: ['espnow'], features: [] }), null).espnow, true)
  assert.throws(() => built(['bluetooth-speaker', 'ble'], knob), /one Bluetooth stack per firmware/)
  assert.equal(built(['bluetooth-speaker', 'ble'], null).bluetooth_speaker, false)
})

test('a Bluetooth speaker plays at 44.1 kHz unless the app chose a rate', () => {
  const capabilities = { bluetooth_speaker: true, audio: true }
  const rates = (defines) => resolveBuildConfig({ app: { manifest: {}, defines }, platform: 'esp32', capabilities })
    .defines.filter(define => define.startsWith('GEA_AUDIO_DEVICE_SAMPLE_RATE='))
  assert.deepEqual(rates([]), ['GEA_AUDIO_DEVICE_SAMPLE_RATE=44100'])
  assert.deepEqual(rates(['GEA_AUDIO_DEVICE_SAMPLE_RATE=48000']), ['GEA_AUDIO_DEVICE_SAMPLE_RATE=48000'])
})

test('dependency selection excludes unused SDKs without reading environment variables', () => {
  const catalog = {
    camera_sdk: { when: ['camera'], dependency: { version: '1' } },
    esp_sr: { when: ['aec'], dependency: { version: '2' } },
  }
  assert.deepEqual(selectDependencies(catalog, {}), {})
  assert.deepEqual(selectDependencies(catalog, { camera: true }), { camera_sdk: { version: '1', require: 'public' } })
  assert.deepEqual(selectDependencies(catalog, { aec: true }), { esp_sr: { version: '2', require: 'public' } })
})

test('each build keeps its own managed components behind the project link', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readlinkSync, lstatSync, rmSync } = await import('node:fs')
  const path = (await import('node:path')).default
  const os = (await import('node:os')).default
  const { bindManagedComponents } = await import('../src/esp32/dependencies.mjs')
  const root = mkdtempSync(path.join(os.tmpdir(), 'gea-managed-'))
  try {
    const target = path.join(root, 'target')
    const home = path.join(root, 'build-home')
    const other = path.join(root, 'build-other')
    // A shared folder from before: the first build adopts it.
    mkdirSync(path.join(target, 'managed_components', 'espressif__mdns'), { recursive: true })
    bindManagedComponents(target, home)
    assert.ok(lstatSync(path.join(target, 'managed_components')).isSymbolicLink())
    assert.ok(existsSync(path.join(home, 'managed_components', 'espressif__mdns')))
    // Another build gets an empty folder of its own; what it prunes is its own.
    bindManagedComponents(target, other)
    assert.equal(path.resolve(readlinkSync(path.join(target, 'managed_components'))), path.resolve(other, 'managed_components'))
    assert.equal(existsSync(path.join(target, 'managed_components', 'espressif__mdns')), false)
    writeFileSync(path.join(other, 'managed_components', 'x'), '')
    // Back to Home: its components are still there.
    bindManagedComponents(target, home)
    assert.ok(existsSync(path.join(target, 'managed_components', 'espressif__mdns')))
    assert.ok(existsSync(path.join(other, 'managed_components', 'x')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('either radio binding selects RadioLib independently of the app ID', () => {
  const catalog = { RadioLib: { when: ['lora'], dependency: { version: 'pinned' } } }
  for (const [id, bindings, enabled] of [
    ['radio-check', ['display'], false],
    ['renamed', ['lora'], true],
    ['another', ['lorawan'], true],
    ['both', ['lora', 'lorawan'], true],
  ]) {
    const app = { id, manifest: {}, packageJson: {} }
    const capabilities = capabilitiesFromAnalysis(app, { bindings, features: [] })
    const config = resolveBuildConfig({ app, platform: 'esp32', capabilities })
    assert.equal(config.capabilities.lora, enabled)
    assert.equal(Boolean(selectDependencies(catalog, config.capabilities).RadioLib), enabled)
    assert.ok(renderBuildCmake(config).includes('GEA_EMBEDDED_CAPABILITY_LORA ' + Number(enabled)))
  }
})

test('native RadioLib consumers retain the board driver without a TypeScript import', () => {
  const app = { manifest: { targets: { esp32: { componentRequires: ['RadioLib'] } } } }
  const config = resolveBuildConfig({ app, platform: 'esp32', capabilities: { bindings: [] } })
  assert.equal(config.capabilities.lora, true)
})

test("a composed board's own SDK components and defaults are read after the base's", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gea-board-extension-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, 'base')
  const build = path.join(root, 'build')
  mkdirSync(path.join(target, 'main'), { recursive: true })
  writeFileSync(path.join(target, 'main', 'gea-dependencies.json'), JSON.stringify({
    'espressif/esp_codec_dev': { when: ['audio'], dependency: { version: '==1.6.2' } },
    'espressif/esp_tinyusb': { when: ['usb_drive'], dependency: { version: '==2.3.0' } },
    'espressif/esp_lcd_touch_cst9220': { when: ['chip:cst9220'], dependency: { version: '==0.1.1' } }
  }))
  const board = path.join(root, 'board.json')
  writeFileSync(board, JSON.stringify({
    'espressif/esp_tinyusb': { when: ['always'], dependency: { version: '==2.3.0' } },
    'espressif/bq27220': { when: ['always'], dependency: { version: '==0.1.3' } }
  }))
  const solved = (capabilities, catalog = '') => Object.keys(JSON.parse(readFileSync(
    path.join(prepareCapabilityDependencies(target, build, capabilities, catalog), 'idf_component.yml'), 'utf8')).dependencies).sort()
  assert.deepEqual(solved({}), [])
  assert.deepEqual(solved({ audio: true, 'chip:cst9220': true }), ['espressif/esp_codec_dev', 'espressif/esp_lcd_touch_cst9220'])
  assert.deepEqual(solved({}, board), ['espressif/bq27220', 'espressif/esp_tinyusb'])
  assert.deepEqual(solved({ audio: true }, board), ['espressif/bq27220', 'espressif/esp_codec_dev', 'espressif/esp_tinyusb'])

  const base = 'CONFIG_A=y\nCONFIG_XIP=y\n# CONFIG_IRAM is not set\nCONFIG_KEPT=1\n'
  const layered = layerSdkconfigDefaults(base, '# a comment\n# CONFIG_XIP is not set\nCONFIG_IRAM=y\nCONFIG_NEW=2\n')
  assert.match(layered, /^# CONFIG_XIP is not set$/m)
  assert.match(layered, /^CONFIG_IRAM=y$/m)
  assert.match(layered, /^CONFIG_NEW=2$/m)
  assert.match(layered, /^CONFIG_A=y$/m)
  assert.match(layered, /^CONFIG_KEPT=1$/m)
  assert.doesNotMatch(layered, /^CONFIG_XIP=y$/m)
  assert.doesNotMatch(layered, /^# CONFIG_IRAM is not set$/m)

  const defaults = path.join(root, 'sdkconfig.defaults')
  const boardDefaults = path.join(root, 'board.defaults')
  writeFileSync(defaults, base)
  writeFileSync(boardDefaults, '# CONFIG_XIP is not set\n')
  assert.match(new Sdkconfig(path.join(root, 'sdkconfig'), defaults, '', boardDefaults).defaults, /^# CONFIG_XIP is not set$/m)
  assert.match(new Sdkconfig(path.join(root, 'sdkconfig'), defaults).defaults, /^CONFIG_XIP=y$/m)
})
