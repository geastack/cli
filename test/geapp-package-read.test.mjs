import test from 'node:test'
import assert from 'node:assert/strict'

import { readGeapp, writeGeapp } from '../src/geapp-package.mjs'

const sample = () => writeGeapp([
  ['manifest.json', '{"id":"demo"}'],
  ['program/esp32-xtensa-s3', Buffer.from([1, 2, 3, 4])]
])

test('a written package reads back entry for entry', () => {
  const entries = readGeapp(sample())
  assert.deepEqual(entries.map((e) => e.name), ['manifest.json', 'program/esp32-xtensa-s3'])
  assert.equal(entries[0].data.toString(), '{"id":"demo"}')
  assert.deepEqual([...entries[1].data], [1, 2, 3, 4])
})

test('a damaged package is refused', () => {
  assert.throws(() => readGeapp(Buffer.from('nope')), /not a \.geapp/)
  const flipped = sample()
  flipped[flipped.length - 1] ^= 0xff
  assert.throws(() => readGeapp(flipped), /corrupt/)
  const index = sample()
  index[40] ^= 0xff
  assert.throws(() => readGeapp(index), /index is corrupt/)
  assert.throws(() => readGeapp(sample().subarray(0, 60)), /past the end|truncated/)
})
