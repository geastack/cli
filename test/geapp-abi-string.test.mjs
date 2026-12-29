import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createHash } from 'node:crypto'
import { firmwareBuildId, geappAbi } from '../src/esp32/build.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const epoch = (n) => path.join(here, 'fixtures', 'geapp-abi', `epoch-${n}.json`)
const abi = (overrides = {}) => geappAbi({ idfTarget: 'esp32s3', board: 'esp32-s3-m5stack-stopwatch', defines: 'A=1;B', idfPath: '', epochFile: epoch(1), ...overrides }).abi

test('the ABI follows chip, program defines and epoch across board names', () => {
  const base = abi()
  assert.match(base, /^[0-9a-f]{16}$/)
  assert.equal(abi({ defines: 'B;A=1' }), base, 'define order does not matter')
  assert.notEqual(abi({ defines: 'A=2;B' }), base)
  assert.equal(abi({ board: 'esp32-s3-touch-amoled-2.06' }), base)
  assert.notEqual(abi({ idfTarget: 'esp32p4' }), base)
  assert.notEqual(abi({ epochFile: epoch(2) }), base)
})

test('the ABI string records the ESP-IDF release it was built with', () => {
  const result = geappAbi({ idfTarget: 'esp32p4', defines: '', idfPath: '', epochFile: epoch(1) })
  assert.deepEqual(result.idf, { version: 'unknown', tools: '' })
  assert.equal(result.epoch, 1)
})

test('the ABI uses effective native layout and pixel flags, independent of firmware metadata or transfer tuning', () => {
  const base = abi()
  for (const name of ['GEA_EMBEDDED_RARE_STYLE_INLINE', 'GEA_EMBEDDED_PIXEL_PANEL_ENDIAN', 'GEA_NUMBER_FLOAT',
    'GEA_EMBEDDED_SHARED_STYLES', 'GEA_RUNTIME_REALMS', 'GEA_EMBEDDED_PIXEL_FORMAT']) {
    assert.notEqual(abi({ flags: ['-D' + name + '=1'] }), base, name)
    assert.equal(abi({ flags: ['-D' + name + '=0'] }), base, name)
    assert.equal(abi({ defines: 'A=1;B;' + name + '=1' }), abi({ flags: ['-D' + name + '=1'] }))
  }
  assert.equal(abi({ defines: 'A=1;B;GEA_EMBEDDED_DISPLAY_FLUSH_CHUNK_MAX=8', flags: ['-DGEA_EMBEDDED_BOARD_ID=watch', '-DGEA_GEAPP_VERSION=0.3.2'] }), base)
  assert.equal(abi({ defines: 'A=1;B;GEA_EMBEDDED_DISPLAY_CO5300_PRESENT_CS_HELD_STREAM=1;GEA_EMBEDDED_BROAD_DIRTY_BBOX=1;GEA_EMBEDDED_FLUSH_ADAPTIVE_COALESCE=1' }), base)
  assert.equal(abi({ version: '0.3.2', build: '761c200b7f7c' }), base)
})

test('the SDK build ID is the linked ELF digest in the IDF image', () => {
  const image = Buffer.alloc(288)
  image[0] = 0xe9
  image.writeUInt32LE(0xabcd5432, 32)
  const ids = ['first build', 'second build'].map(text => {
    const elf = Buffer.from(text)
    const digest = createHash('sha256').update(elf).digest()
    digest.copy(image, 32 + 144)
    const id = firmwareBuildId(image, elf)
    assert.equal(id, digest.toString('hex').slice(0, 12))
    return id
  })
  assert.notEqual(ids[0], ids[1])
  assert.throws(() => firmwareBuildId(image, Buffer.from('different ELF')), /differ/)
  assert.throws(() => firmwareBuildId(image.subarray(0, 200), Buffer.alloc(0)), /descriptor/)
})
