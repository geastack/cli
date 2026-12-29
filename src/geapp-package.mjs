// SPDX-License-Identifier: Apache-2.0
// Writes a GeaOS .geapp package: one file carrying an app's manifest, icon
// and the program for one or more targets. The layout is the one
// @geastack/geaos src/geaos.h documents and geaos_package.cpp reads:
//
//   header  "GEAPKG\x1a\0" | u16 format=1 | u16 entryCount | u32 indexOffset |
//           u32 indexSize | u32 indexCrc32 | 8 zero bytes          (32 bytes)
//   index   per entry: u16 nameLength | name | u32 offset | u32 size | u32 crc32
//   data    the entries, in index order
import { crc32 } from 'node:zlib'

const MAGIC = Buffer.from([0x47, 0x45, 0x41, 0x50, 0x4b, 0x47, 0x1a, 0x00])
const HEADER_SIZE = 32
const MAX_ENTRIES = 4096
const MAX_PATH = 255

// A relative path with no empty, "." or ".." parts and no backslash or NUL.
export function isSafeEntryName(name) {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > MAX_PATH) return false
  if (name.startsWith('/') || name.includes('\\') || name.includes('\0')) return false
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

// The program entry for a target key ("program/esp32-riscv32-p4").
export function programEntryName(targetKey) {
  return `program/${targetKey}`
}

// The version a manifest carries: up to three numeric parts, no leading
// zeros, no prerelease tag ("1.2.3-beta.1" -> "1.2.3").
export function manifestVersion(version) {
  const match = /^(0|[1-9]\d{0,8})(?:\.(0|[1-9]\d{0,8}))?(?:\.(0|[1-9]\d{0,8}))?(?!\d)/.exec(String(version || ''))
  return match ? match[0] : '0.0.0'
}

// entries: [[name, Buffer|string], ...] in the order they are written.
export function writeGeapp(entries) {
  if (entries.length > MAX_ENTRIES) throw new Error(`a .geapp holds at most ${MAX_ENTRIES} entries`)
  const seen = new Set()
  const items = entries.map(([name, data]) => {
    if (!isSafeEntryName(name)) throw new Error(`unsafe .geapp entry name: ${JSON.stringify(name)}`)
    if (seen.has(name)) throw new Error(`duplicate .geapp entry: ${name}`)
    seen.add(name)
    return { name: Buffer.from(name), data: Buffer.isBuffer(data) ? data : Buffer.from(data) }
  })
  const indexSize = items.reduce((sum, item) => sum + 2 + item.name.length + 12, 0)
  const index = Buffer.alloc(indexSize)
  let at = 0
  let offset = HEADER_SIZE + indexSize
  for (const item of items) {
    index.writeUInt16LE(item.name.length, at)
    item.name.copy(index, at + 2)
    at += 2 + item.name.length
    index.writeUInt32LE(offset, at)
    index.writeUInt32LE(item.data.length, at + 4)
    index.writeUInt32LE(crc32(item.data), at + 8)
    at += 12
    offset += item.data.length
  }
  if (offset > 0xffffffff) throw new Error('a .geapp must be smaller than 4 GiB')
  const header = Buffer.alloc(HEADER_SIZE)
  MAGIC.copy(header, 0)
  header.writeUInt16LE(1, 8)
  header.writeUInt16LE(items.length, 10)
  header.writeUInt32LE(HEADER_SIZE, 12)
  header.writeUInt32LE(indexSize, 16)
  header.writeUInt32LE(crc32(index), 20)
  return Buffer.concat([header, index, ...items.map((item) => item.data)])
}

// Reads a .geapp back: [{ name, data }] in index order. Checks the header,
// the index CRC, every entry's bounds and CRC, as the board does.
export function readGeapp(buffer) {
  if (buffer.length < HEADER_SIZE || !buffer.subarray(0, 8).equals(MAGIC)) throw new Error('not a .geapp package')
  if (buffer.readUInt16LE(8) !== 1) throw new Error(`unsupported .geapp format ${buffer.readUInt16LE(8)}`)
  const count = buffer.readUInt16LE(10)
  const indexOffset = buffer.readUInt32LE(12)
  const indexSize = buffer.readUInt32LE(16)
  if (indexOffset + indexSize > buffer.length) throw new Error('.geapp index runs past the end of the file')
  const index = buffer.subarray(indexOffset, indexOffset + indexSize)
  if (crc32(index) !== buffer.readUInt32LE(20)) throw new Error('.geapp index is corrupt')
  const entries = []
  let at = 0
  for (let i = 0; i < count; i++) {
    if (at + 2 > index.length) throw new Error('.geapp index is truncated')
    const nameLength = index.readUInt16LE(at)
    if (at + 2 + nameLength + 12 > index.length) throw new Error('.geapp index is truncated')
    const name = index.subarray(at + 2, at + 2 + nameLength).toString()
    at += 2 + nameLength
    const offset = index.readUInt32LE(at)
    const size = index.readUInt32LE(at + 4)
    const crc = index.readUInt32LE(at + 8)
    at += 12
    if (!isSafeEntryName(name)) throw new Error(`unsafe .geapp entry name: ${JSON.stringify(name)}`)
    if (offset + size > buffer.length) throw new Error(`.geapp entry ${name} runs past the end of the file`)
    const data = buffer.subarray(offset, offset + size)
    if (crc32(data) !== crc) throw new Error(`.geapp entry ${name} is corrupt`)
    entries.push({ name, data })
  }
  return entries
}
