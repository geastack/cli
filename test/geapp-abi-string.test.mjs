import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { geappAbi } from '../src/esp32/build.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const epoch = (n) => path.join(here, 'fixtures', 'geapp-abi', `epoch-${n}.json`)
const abi = (overrides = {}) => geappAbi({ board: 'esp32-s31-espressif-mosaico', defines: 'A=1;B', idfPath: '', epochFile: epoch(1), ...overrides }).abi

// Home's ABI string covers what a program's own records cannot: the board,
// the defines, the ESP-IDF release and the hand-bumped epoch. Package versions
// and header text are not in it: the device checks the layouts and
// signatures a program was compiled against instead.
test('the ABI string moves with the board, the defines and the epoch', () => {
  const base = abi()
  assert.match(base, /^[0-9a-f]{16}$/)
  assert.equal(abi({ defines: 'B;A=1' }), base, 'define order does not matter')
  assert.notEqual(abi({ defines: 'A=2;B' }), base)
  assert.notEqual(abi({ board: 'esp32-s3-touch-amoled-2.06' }), base)
  assert.notEqual(abi({ epochFile: epoch(2) }), base)
})

test('the ABI string records the ESP-IDF release it was built with', () => {
  const result = geappAbi({ board: 'b', defines: '', idfPath: '', epochFile: epoch(1) })
  assert.deepEqual(result.idf, { version: 'unknown', tools: '' })
  assert.equal(result.epoch, 1)
})
