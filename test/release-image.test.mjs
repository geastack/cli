import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { releaseBuildDefines } from '../src/esp32/build.mjs'
import { assertReleaseSdkconfig, mergeBinArgs, releaseImageDir, releaseParts, writeReleaseImage } from '../src/esp32/release-image.mjs'
import { wifiConfigContents } from '../src/esp32/wifi-config.mjs'

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gea-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A build directory the way ESP-IDF leaves it after `idf.py build`.
function fakeBuild(dir) {
  const files = {
    'bootloader/bootloader.bin': Buffer.alloc(0x5430, 1),
    'partition_table/partition-table.bin': Buffer.alloc(0xc00, 2),
    'ota_data_initial.bin': Buffer.alloc(0x2000, 0xff),
    'gea_embedded.bin': Buffer.alloc(0x4000, 3)
  }
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), bytes)
  }
  writeFileSync(path.join(dir, 'flasher_args.json'), JSON.stringify({
    flash_settings: { flash_mode: 'dio', flash_size: '32MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partition_table/partition-table.bin', '0x0': 'bootloader/bootloader.bin', '0xf000': 'ota_data_initial.bin', '0x20000': 'gea_embedded.bin' },
    'partition-table': { offset: '0x8000', file: 'partition_table/partition-table.bin', encrypted: 'false' },
    bootloader: { offset: '0x0', file: 'bootloader/bootloader.bin', encrypted: 'false' },
    otadata: { offset: '0xf000', file: 'ota_data_initial.bin', encrypted: 'false' },
    app: { offset: '0x20000', file: 'gea_embedded.bin', encrypted: 'false' },
    extra_esptool_args: { after: 'hard-reset', before: 'default-reset', stub: true, chip: 'esp32s3' }
  }))
  return files
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('the release parts are what idf.py flash writes, named and in offset order', (t) => {
  const dir = tempDir(t)
  fakeBuild(dir)
  const { parts, chip, flash } = releaseParts(dir, { targetDir: dir })
  assert.deepEqual(parts.map((part) => [part.name, part.offset]), [['bootloader', 0], ['partition-table', 0x8000], ['ota-data', 0xf000], ['app', 0x20000]])
  assert.equal(chip, 'esp32s3')
  assert.deepEqual(flash, { mode: 'dio', frequency: '80m', size: '32MB' })
  const args = mergeBinArgs({ chip, flash, output: 'out.bin', parts })
  assert.deepEqual(args.slice(0, 11), ['--chip', 'esp32s3', 'merge-bin', '--output', 'out.bin', '--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', '32MB'])
  assert.ok(!args.includes('--pad-to-size') && !args.includes('--fill-flash-size'), 'the image is not padded to the flash size')
  assert.deepEqual(args.slice(11).filter((_, i) => i % 2 === 0), ['0x0', '0x8000', '0xf000', '0x20000'])
})

test('a data partition payload outside the build directory is read from its own path', (t) => {
  const root = tempDir(t)
  const dir = path.join(root, 'build')
  fakeBuild(dir)
  const model = path.join(root, 'app', 'model.bin')
  mkdirSync(path.dirname(model), { recursive: true })
  writeFileSync(model, 'model')
  const file = path.join(dir, 'flasher_args.json')
  const args = JSON.parse(readFileSync(file, 'utf8'))
  args.flash_files['0x40000'] = model
  args.model = { offset: '0x40000', file: model, encrypted: 'false' }
  writeFileSync(file, JSON.stringify(args))
  const { parts } = releaseParts(dir, { targetDir: dir })
  assert.deepEqual(parts.at(-1), { name: 'model', offset: 0x40000, source: model })
})

test('a release image writes the merged image, its parts and the fixed manifest', async (t) => {
  const root = tempDir(t)
  const build = path.join(root, 'build')
  const files = fakeBuild(build)
  const ctx = { cwd: root, buildRoot: path.join(root, '.gea', 'build') }
  const selection = { target: 'esp32-s3-touch-amoled-2.06', targetDir: build }
  const app = { id: 'recorder', version: '1.2.3' }
  // A stale image from an earlier release must not ship beside the new one.
  const dir = releaseImageDir(ctx, selection, app)
  assert.equal(dir, path.join(root, '.gea', 'build', 'release', 'esp32-s3-touch-amoled-2.06', 'recorder'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'recorder-1.2.2.bin'), 'old')
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ image: { file: 'recorder-1.2.2.bin' }, parts: [{ file: '../outside.bin' }] }))
  // A file the earlier manifest does not name stays: --output may share a directory.
  writeFileSync(path.join(dir, 'notes.bin'), 'mine')
  writeFileSync(path.join(root, '.gea', 'build', 'release', 'esp32-s3-touch-amoled-2.06', 'outside.bin'), 'outside')
  // Stand-in for esptool merge-bin: the parts at their offsets, unpadded.
  const merged = Buffer.alloc(0x20000 + files['gea_embedded.bin'].length, 0xff)
  files['bootloader/bootloader.bin'].copy(merged, 0)
  files['partition_table/partition-table.bin'].copy(merged, 0x8000)
  files['ota_data_initial.bin'].copy(merged, 0xf000)
  files['gea_embedded.bin'].copy(merged, 0x20000)
  let esptoolArgs = null
  const { manifest } = await writeReleaseImage({
    ctx, selection, app, binaryDir: build, stdout: () => {},
    runEsptool: async (args) => {
      esptoolArgs = args
      writeFileSync(args[args.indexOf('--output') + 1], merged)
    }
  })
  assert.equal(esptoolArgs[2], 'merge-bin')
  assert.deepEqual(Object.keys(manifest), ['schema', 'app', 'version', 'chip', 'board', 'flash', 'image', 'parts'])
  assert.deepEqual({ ...manifest, image: undefined, parts: undefined }, {
    schema: 1, app: 'recorder', version: '1.2.3', chip: 'esp32s3', board: 'esp32-s3-touch-amoled-2.06',
    flash: { mode: 'dio', frequency: '80m', size: '32MB' }, image: undefined, parts: undefined
  })
  assert.deepEqual(manifest.image, { file: 'recorder-1.2.3.bin', offset: 0, size: merged.length, sha256: sha256(merged) })
  assert.deepEqual(manifest.parts.map((part) => Object.keys(part)), manifest.parts.map(() => ['name', 'file', 'offset', 'size', 'sha256']))
  assert.deepEqual(manifest.parts[0], { name: 'bootloader', file: 'bootloader.bin', offset: 0, size: 0x5430, sha256: sha256(files['bootloader/bootloader.bin']) })
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')), manifest)
  for (const part of manifest.parts) assert.equal(sha256(readFileSync(path.join(dir, part.file))), part.sha256)
  assert.throws(() => readFileSync(path.join(dir, 'recorder-1.2.2.bin')), /ENOENT/)
  assert.equal(readFileSync(path.join(dir, 'notes.bin'), 'utf8'), 'mine')
  assert.equal(readFileSync(path.join(root, '.gea', 'build', 'release', 'esp32-s3-touch-amoled-2.06', 'outside.bin'), 'utf8'), 'outside')
  assert.equal(releaseImageDir(ctx, selection, app, 'dist/fw'), path.join(root, 'dist', 'fw'))
})

test('a release image refuses virtual eFuses', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'sdkconfig')
  writeFileSync(file, 'CONFIG_NVS_ENCRYPTION=y\n# CONFIG_EFUSE_VIRTUAL is not set\n')
  assertReleaseSdkconfig(file)
  writeFileSync(file, 'CONFIG_EFUSE_VIRTUAL=y\nCONFIG_EFUSE_VIRTUAL_KEEP_IN_FLASH=y\n')
  assert.throws(() => assertReleaseSdkconfig(file), /virtual eFuses/)
})

test('a release build sets the release flag and the release console profile', () => {
  assert.deepEqual(releaseBuildDefines('', false), [])
  assert.deepEqual(releaseBuildDefines('full', false), [])
  assert.deepEqual(releaseBuildDefines('release', false), ['GEA_EMBEDDED_DEVICE_CONSOLE_RELEASE=1'])
  assert.deepEqual(releaseBuildDefines('off', false), ['GEA_EMBEDDED_DEVICE_CONTROL=0'])
  assert.deepEqual(releaseBuildDefines('', true), ['GEA_EMBEDDED_DEVICE_CONSOLE_RELEASE=1', 'GEA_EMBEDDED_RELEASE=1'])
  assert.deepEqual(releaseBuildDefines('full', true), ['GEA_EMBEDDED_DEVICE_CONSOLE_RELEASE=1', 'GEA_EMBEDDED_RELEASE=1'])
  assert.deepEqual(releaseBuildDefines('off', true), ['GEA_EMBEDDED_DEVICE_CONTROL=0', 'GEA_EMBEDDED_RELEASE=1'])
})

test('a release image compiles in no Wi-Fi network', () => {
  assert.match(wifiConfigContents({}), /#define GEA_EMBEDDED_WIFI_SSID ""/)
  assert.match(wifiConfigContents({}), /#define GEA_EMBEDDED_WIFI_EARLY_CONNECT 0/)
})
