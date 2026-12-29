import assert from 'node:assert/strict'
import test from 'node:test'
import { compactXtensaSymbols, prepareXtensaObject } from '../src/esp32/xtensa-geapp.mjs'

// A relocatable object with one weak function, a COMDAT group containing
// code and literals, and an unrelated data section.
function object({ alias = false, info = 0x22, visibility = 0, comdat = 1 } = {}) {
  const b = Buffer.alloc(512)
  b.set([0x7f, 69, 76, 70, 1, 1])
  b.writeUInt16LE(1, 16)
  b.writeUInt16LE(94, 18)
  b.writeUInt32LE(52, 32)
  b.writeUInt16LE(40, 46)
  b.writeUInt16LE(7, 48)
  function section(i, type, offset, size, link, first) {
    const at = 52 + i * 40
    for (const [pos, value] of [[4, type], [16, offset], [20, size], [24, link], [28, first]]) b.writeUInt32LE(value, at + pos)
  }
  section(1, 2, 336, 48, 2, 1)
  section(2, 3, 384, 32, 0, 0)
  section(3, 17, 416, 12, 1, 1)
  for (const i of [4, 5, 6]) section(i, 1, 432 + i * 4, 4, 0, 0)
  b.write('\0_Z3foov\0data\0', 384)
  b.set([1, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, info, visibility, 4, 0], 352)
  b.set([9, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0x11, 0, alias ? 4 : 6, 0], 368)
  b.set([comdat, 0, 0, 0, 4, 0, 0, 0, 5, 0, 0, 0], 416)
  return b
}

test('live Home calls become required imports and only their own sections are excluded', () => {
  const b = object()
  const visible = new Set()
  assert.equal(prepareXtensaObject(b, new Set(['_Z3foov', 'data']), visible, []), true)
  assert.deepEqual([...visible], ['data'])
  assert.equal(b.readUInt16LE(366), 0)
  assert.equal(b[364], 0x12)
  assert.equal(b.readBigUInt64LE(356), 0n)
  for (const i of [4, 5, 6]) assert.equal(b.readUInt32LE(52 + i * 40 + 8), i === 6 ? 0 : 0x80000000)
})

test('retain aliases, hooks, strong symbols, hidden symbols and app-only code', () => {
  for (const [options, exports, hooks, prefixes] of [
    [{ alias: true }], [{ info: 0x12 }], [{ visibility: 2 }], [{ comdat: 0 }],
    [{}, []], [{}, undefined, ['_Z3foov']], [{}, undefined, [], ['_Z3']]
  ]) {
    const b = object(options)
    const original = Buffer.from(b)
    assert.equal(prepareXtensaObject(b, new Set(exports ?? ['_Z3foov']), new Set(hooks), prefixes ?? []), false)
    assert.deepEqual(b, original)
  }
  assert.throws(() => prepareXtensaObject(Buffer.alloc(52)), /Xtensa/)
})

// Two LOADs. The first is a SysV hash, three symbols, their names and
// two relocation tables. The second includes the dynamic directory.
function image() {
  const b = Buffer.alloc(832)
  b.set([0x7f, 69, 76, 70, 1, 1])
  b.writeUInt16LE(3, 16)
  b.writeUInt16LE(94, 18)
  b.writeUInt32LE(52, 28)
  b.writeUInt16LE(32, 42)
  b.writeUInt16LE(3, 44)
  const words = (pos, values) => values.forEach((value, i) => b.writeUInt32LE(value, pos + i * 4))
  words(52, [1, 0, 0, 0, 508, 508, 4, 128])
  words(84, [1, 512, 512, 512, 256, 320, 6, 128])
  words(116, [2, 544, 544, 544, 80, 80, 6, 4])
  words(148, [1, 3, 1, 0, 2, 0])
  words(188, [1, 0, 0, 0x12])
  words(204, [7, 4, 8, 0x10016])
  b.write('\0start\0tls\0', 220)
  words(484, [680, 0x101, 2, 684, 0x202, 3])
  words(544, [4, 148, 5, 220, 6, 172, 10, 264, 11, 16, 7, 484, 8, 12, 23, 496, 2, 12, 0, 0])
  b.write('program bytes', 688)
  return b
}

test('symbol IDs preserve mapped addresses, TLS, code and both relocation tables', () => {
  const b = image()
  const ids = new Map([['', 0n], ['start', 0xfedcba9876543210n], ['tls', 0x1234567887654321n]])
  const out = compactXtensaSymbols(b, name => ids.get(name))
  assert.deepEqual(b, image())
  assert.equal(out.readUInt16LE(16), 0xfe01)
  assert.equal(out.length, 512)
  assert.equal(out.readUInt32LE(88), 256)
  assert.equal(out.readUInt32LE(92), 512)
  assert.equal(out.readUInt32LE(120), 288)
  assert.equal(out.readUInt32LE(152), 3)
  assert.equal(out.readUInt32LE(300), 204)
  assert.equal(out.readUInt32LE(308), 156)
  assert.equal(out.readUInt32LE(316), 24)
  assert.equal(out.readUInt32LE(332), 228)
  assert.equal(out.readUInt32LE(348), 240)
  assert.equal(out.readBigUInt64LE(212), ids.get('start'))
  assert.equal(out.readBigUInt64LE(220), ids.get('tls'))
  assert.deepEqual(out.subarray(192, 204), b.subarray(208, 220))
  assert.deepEqual(out.subarray(228, 252), b.subarray(484, 508))
  assert.deepEqual(out.subarray(432), b.subarray(688, 768))
  assert.equal(compactXtensaSymbols(out, () => 0n), out)
})

test('only a clean initial run of relative relocations becomes offsets on v2 Home', () => {
  const b = image()
  const id = name => BigInt(name.length)
  b.writeUInt32LE(5, 488)
  b.writeUInt32LE(0, 492)
  const legacy = compactXtensaSymbols(b, id)
  const out = compactXtensaSymbols(b, id, true)
  assert.equal(legacy.readUInt16LE(16), 0xfe01)
  assert.equal(out.readUInt16LE(16), 0xfe02)
  assert.equal(out.readUInt32LE(148), 1)
  assert.equal(out.readUInt32LE(228), 680)
  const dyn = out.readUInt32LE(120)
  assert.equal(out.readUInt32LE(dyn + 44), 232)
  assert.equal(out.readUInt32LE(dyn + 52), 0)
  assert.equal(out.readUInt32LE(dyn + 60), 232)
  assert.deepEqual(out.subarray(232, 244), b.subarray(496, 508))
  for (const [at, value] of [[484, 681], [488, 0x105], [492, 1]]) {
    const changed = Buffer.from(b)
    changed.writeUInt32LE(value, at)
    assert.deepEqual(compactXtensaSymbols(changed, id, true), compactXtensaSymbols(changed, id))
  }
})

test('page records retain unreferenced definitions and remap required imports and local TLS', () => {
  const b = image()
  for (const at of [80, 112]) b.writeUInt32LE(4, at)
  b.writeUInt32LE(5, 488)
  b.writeUInt32LE(0, 492)
  b.writeUInt32LE(0x103, 500)
  const id = name => BigInt(name.length)
  const out = compactXtensaSymbols(b, id, true, true)
  assert.equal(out.readUInt16LE(16), 0xfe03)
  const dyn = out.readUInt32LE(120)
  const names = out.readUInt32LE(dyn + 12)
  assert.equal(out.readUInt32LE(152), 3)
  assert.equal(out.readUInt32LE(160), 0x80080004)
  assert.equal(out.readBigUInt64LE(names + 8), id('tls'))
  assert.equal(out.readBigUInt64LE(names + 16), id('start'))
  const run = names + 24
  assert.equal(out.readUInt16LE(run), 0)
  assert.equal(out.readUInt16LE(run + 2), 1)
  assert.equal(out.readUInt16LE(run + 4) * 4, 680)
  assert.equal(out.readUInt32LE(run + 12), 0x203)
  b.writeUInt32LE(0x203, 500)
  const smaller = compactXtensaSymbols(b, id, true, true)
  assert.equal(smaller.readUInt32LE(152), 2)
  assert.equal(smaller.readUInt32LE(run + 4), 0x103)
  b.writeUInt32LE(0x10000, 208)
  assert.deepEqual(compactXtensaSymbols(b, id, true, true), compactXtensaSymbols(b, id, true))
})

test('retain unknown layouts and reject ambiguous or invalid IDs', () => {
  const b = image()
  b.writeUInt32LE(480, 588)
  assert.equal(compactXtensaSymbols(b, () => 0n), b)
  assert.throws(() => compactXtensaSymbols(image(), () => 1n), /collision/)
  const invalid = image()
  invalid.writeUInt32LE(265, 188)
  assert.throws(() => compactXtensaSymbols(invalid, () => 1n), /symbol name/)
})

test('omit the optional exception search index and retain the frame at its linked address', () => {
  const b = Buffer.alloc(1408)
  const original = image()
  original.copy(b, 0, 0, 148)
  original.copy(b, 244, 148, 508)
  original.copy(b, 1024, 512, 768)
  b.writeUInt16LE(6, 44)
  const words = (pos, values) => values.forEach((value, i) => b.writeUInt32LE(value, pos + i * 4))
  words(52, [1, 0, 0, 0, 604, 604, 4, 128])
  words(84, [1, 1024, 1024, 1024, 256, 320, 6, 128])
  words(116, [2, 1056, 1056, 1056, 80, 80, 6, 4])
  words(148, [1, 640, 640, 640, 384, 384, 4, 128])
  words(180, [0x6474e550, 688, 688, 688, 268, 268, 4, 4])
  words(212, [0x6474e551, 0, 0, 0, 0, 0, 6, 16])
  words(688, [0x3b031b01, 264, 32])
  b.fill(0x55, 956, 1024)
  for (const at of [1060, 1068, 1076, 1100, 1116]) b.writeUInt32LE(b.readUInt32LE(at) + 96, at)
  const id = name => BigInt(name.length)
  const v1 = compactXtensaSymbols(b, id)
  const v2 = compactXtensaSymbols(b, id, true)
  assert.equal(v1.length - v2.length, 256)
  assert.equal(v2.readUInt32LE(196), 8)
  assert.equal(v2.readUInt32LE(212), 1)
  assert.equal(v2.readUInt32LE(220), 956)
  const frame = v2.readUInt32LE(216)
  assert.deepEqual(v2.subarray(frame, frame + 68), b.subarray(956, 1024))
  assert.equal(v2.readUInt32LE(v2.readUInt32LE(184)), 0xffff1b01)
  const got = Buffer.from(b)
  got.writeUInt32LE(96, 132)
  got.writeUInt32LE(96, 136)
  got.writeUInt32LE(1200, 580)
  got.writeUInt32LE(1204, 592)
  ;[0x70000000, 648, 0x70000001, 5, 0, 0].forEach((value, i) => got.writeUInt32LE(value, 1128 + 4 * i))
  const trimmed = compactXtensaSymbols(got, id, true, true)
  assert.equal(trimmed.readUInt32LE(188), 648)
  const header = trimmed.readUInt32LE(184)
  assert.equal(trimmed.readInt32LE(header + 4) + 648 + 4, 956)
  assert.equal(trimmed.readUInt32LE(trimmed.readUInt32LE(120) + 76), 0)
  got.writeUInt32LE(680, 580)
  assert.equal(compactXtensaSymbols(got, id, true, true).readUInt32LE(188), 688)
  b.writeUInt32LE(33, 696)
  assert.deepEqual(compactXtensaSymbols(b, id, true), compactXtensaSymbols(b, id))
})

test('import every weak alias of a shared body together, even with a distinct group signature', () => {
  const aliases = () => {
    const b = object({ alias: true })
    b.write('_Z3barv\0', 393)
    b.copy(b, 372, 356, 368)
    b.writeUInt32LE(0, 52 + 3 * 40 + 28)
    return b
  }
  const both = new Set(['_Z3foov', '_Z3barv'])
  const b = aliases()
  assert.equal(prepareXtensaObject(b, both, new Set(), []), true)
  for (const at of [352, 368]) {
    assert.equal(b.readUInt16LE(at + 14), 0)
    assert.equal(b[at + 12], 0x12)
  }
  for (const [exports, hooks, offset, value] of [
    [new Set(['_Z3foov']), new Set()], [both, new Set(['_Z3barv'])],
    [both, new Set(), 381, 2], [both, new Set(), 380, 0x12],
    [both, new Set(), 372, 4], [both, new Set(), 376, 8]
  ]) {
    const retained = aliases()
    if (offset) retained[offset] = value
    const original = Buffer.from(retained)
    assert.equal(prepareXtensaObject(retained, exports, hooks, []), false)
    assert.deepEqual(retained, original)
  }
})
