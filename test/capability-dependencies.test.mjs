import assert from 'node:assert/strict'
import test from 'node:test'
import { capabilitiesFromAnalysis, withBoardPeripherals } from '../src/esp32/capabilities.mjs'
import { selectDependencies } from '../src/esp32/dependencies.mjs'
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
