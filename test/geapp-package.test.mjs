import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isSafeEntryName, manifestVersion, programEntryName, writeGeapp } from '../src/geapp-package.mjs'

// The same package core's C++ writer must produce byte for byte
// (core/packages/core/test/test_geaos_app_model.cpp, "golden package").
const GOLDEN =
  '474541504b471a0001000200200000003e00000099ebeade00000000000000000d006d616e69666573742e6a736f6e5e000000170000001' +
  '8f7d2d7150070726f6772616d2f65737033322d726973637633327500000007000000c50f58517b226964223a2264656d6f222c22616269223a2278227d7f454c46010203'

test('writeGeapp matches the C++ writer byte for byte', () => {
  const bytes = writeGeapp([
    ['manifest.json', '{"id":"demo","abi":"x"}'],
    [programEntryName('esp32-riscv32'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3])]
  ])
  assert.equal(bytes.toString('hex'), GOLDEN)
})

test('writeGeapp writes an empty package', () => {
  const bytes = writeGeapp([])
  assert.equal(bytes.length, 32)
  assert.equal(bytes.subarray(0, 8).toString('latin1'), 'GEAPKG\x1a\0')
  assert.equal(bytes.readUInt16LE(10), 0)
})

test('writeGeapp refuses unsafe and duplicate names', () => {
  for (const name of ['', '/abs', '../x', 'a/../b', 'a//b', 'a\\b', './a', 'a/.', 'x\0y', 'a'.repeat(256)]) {
    assert.throws(() => writeGeapp([[name, 'x']]), /unsafe/, name)
  }
  assert.throws(() => writeGeapp([['a', '1'], ['a', '2']]), /duplicate/)
})

test('isSafeEntryName accepts nested relative paths', () => {
  assert.ok(isSafeEntryName('assets/fonts/a.ttf'))
  assert.ok(isSafeEntryName('a'.repeat(255)))
  assert.ok(isSafeEntryName('..a/b..'))
})

test('manifestVersion keeps up to three numeric parts', () => {
  assert.equal(manifestVersion('1.2.3'), '1.2.3')
  assert.equal(manifestVersion('1.2.3-beta.4'), '1.2.3')
  assert.equal(manifestVersion('2'), '2')
  assert.equal(manifestVersion('2.5'), '2.5')
  assert.equal(manifestVersion(undefined), '0.0.0')
  assert.equal(manifestVersion('v1.0'), '0.0.0')
  assert.equal(manifestVersion('01.2'), '0.0.0')
})
