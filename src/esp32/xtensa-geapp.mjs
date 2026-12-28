// Home resolves its exports before an app's weak definitions. Import those
// functions explicitly so the existing ABI checks cover every live call.
// Edit only a link-time copy: another Home may export a different set.
const SHT_SYMTAB = 2
const SHT_GROUP = 17
const GRP_COMDAT = 1
const SHF_EXCLUDE = 0x80000000
const WEAK_FUNC = 0x22
const GLOBAL_FUNC = 0x12

export function prepareXtensaObject(buf, exported, visible, prefixes) {
  if (buf.length < 52 || buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 1 || buf[5] !== 1 ||
      buf.readUInt16LE(16) !== 1 || buf.readUInt16LE(18) !== 94) {
    throw new Error('Expected an Xtensa ELF32 little-endian relocatable object')
  }
  const headers = buf.readUInt32LE(32)
  const stride = buf.readUInt16LE(46)
  const count = buf.readUInt16LE(48) || buf.readUInt32LE(headers + 20)
  if (stride !== 40 || headers + count * stride > buf.length) throw new Error('Invalid ELF section table')
  const sections = Array.from({ length: count }, (_, i) => {
    const at = headers + i * stride
    return {
      at, type: buf.readUInt32LE(at + 4), offset: buf.readUInt32LE(at + 16),
      size: buf.readUInt32LE(at + 20), link: buf.readUInt32LE(at + 24), info: buf.readUInt32LE(at + 28)
    }
  })
  const table = sections.find((section) => section.type === SHT_SYMTAB)
  if (!table) return false
  const strings = sections[table.link]
  // A constructor can have C1 and C2 aliases in a group keyed by C5.
  // GCC also folds unrelated weak functions onto one body. The signature
  // symbol alone cannot tell us which other definitions would disappear.
  const groups = new Map()
  for (const section of sections) {
    if (section.type !== SHT_GROUP || sections[section.link] !== table || buf.readUInt32LE(section.offset) !== GRP_COMDAT) continue
    const group = { members: [], definitions: [] }
    for (let i = 4; i < section.size; i += 4) {
      const index = buf.readUInt32LE(section.offset + i)
      group.members.push(index)
      groups.set(index, group)
    }
  }

  for (let i = table.info; i < table.size / 16; ++i) {
    const at = table.offset + i * 16
    const index = buf.readUInt16LE(at + 14)
    if (!index || index >= 0xff00) continue
    const offset = strings.offset + buf.readUInt32LE(at)
    const name = buf.toString('utf8', offset, buf.indexOf(0, offset))
    const interposable = (buf[at + 13] & 3) === 0
    if (interposable && (buf[at + 12] & 15) === 2 && prefixes.some((prefix) => name.startsWith(prefix))) visible.add(name)
    const group = groups.get(index)
    if (group) group.definitions.push({ at, index, name, interposable })
    else if (interposable && exported.has(name)) visible.add(name)
  }
  let changed = false
  for (const { members, definitions } of new Set(groups.values())) {
    if (!definitions.length) continue
    const first = definitions[0]
    // Import each alias by its own name. Only drop a single complete body
    // whose every definition already resolves to Home before the app.
    if (!definitions.every(({ at, index, name, interposable }) =>
      interposable && buf[at + 12] === WEAK_FUNC && name.startsWith('_Z') &&
      exported.has(name) && !visible.has(name) && index === first.index &&
      buf.readBigUInt64LE(at + 4) === buf.readBigUInt64LE(first.at + 4))) {
      for (const { name, interposable } of definitions) if (interposable && exported.has(name)) visible.add(name)
      continue
    }
    for (const member of members) {
      const flags = sections[member].at + 8
      buf.writeUInt32LE((buf.readUInt32LE(flags) | SHF_EXCLUDE) >>> 0, flags)
    }
    for (const { at } of definitions) {
      buf.fill(0, at + 4, at + 12)
      buf[at + 12] = GLOBAL_FUNC
      buf.writeUInt16LE(0, at + 14)
    }
    changed = true
  }
  return changed
}

// GeaOS symbol-ID image v1. Only rewrite the read-only ELF metadata segment.
// Code, data, TLS, unwind ranges and every relocation retain their link-time
// addresses. The ordinary ELF with full names stays in program.debug.so.
// Unrecognized segment layouts keep the standard ELF representation.
export function compactXtensaSymbols(elf, exportHash, packedRelative = false, pages = false) {
  if (elf.length < 52 || elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== 1 || elf[5] !== 1 ||
      elf.readUInt16LE(16) !== 3 || elf.readUInt16LE(18) !== 94) return elf
  const word = (at) => elf.readUInt32LE(at)
  const ph = word(28)
  const count = elf.readUInt16LE(44)
  const end = ph + count * 32
  if (ph !== 52 || elf.readUInt16LE(42) !== 32 || end > elf.length) return elf
  const headers = Array.from({ length: count }, (_, i) => {
    const at = ph + 32 * i
    return { at, type: word(at), offset: word(at + 4), addr: word(at + 8), size: word(at + 16), align: word(at + 28) }
  })
  const first = headers.find(h => h.type === 1)
  const dynamic = headers.find(h => h.type === 2)
  if (!first || first.offset || first.addr || word(first.at + 24) !== 4 || first.size < end ||
      !dynamic || dynamic.offset < first.size || headers.some(h => h.offset + h.size > elf.length ||
        (h !== first && h.offset < first.size && (h.size || h.offset)))) return elf
  const tags = new Map()
  for (let at = dynamic.offset; at + 8 <= dynamic.offset + dynamic.size && word(at); at += 8) tags.set(word(at), at + 4)
  const value = tag => tags.has(tag) ? word(tags.get(tag)) : 0
  const hash = value(4), names = value(5), symbols = value(6), bytes = value(10)
  if (value(11) !== 16 || hash !== end || hash + 8 > first.size || !bytes || names + bytes > first.size) return elf
  const n = word(hash + 4)
  if (!n || hash + 8 + 4 * (word(hash) + n) !== symbols || symbols + n * 16 !== names) return elf
  // Only the two RELA tables may follow .dynstr in this segment.
  const relas = [[7, 8], [23, 2]].filter(([, size]) => value(size)).sort(([a], [b]) => value(a) - value(b))
  let tail = Math.ceil((names + bytes) / 4) * 4
  for (const [tag, size] of relas) {
    if (value(tag) !== tail || value(size) % 12) return elf
    tail += value(size)
  }
  if (tail !== first.size) return elf
  const newSymbols = hash + 8
  const ids = newSymbols + 16 * n
  const newTail = ids + 8 * n
  const oldTail = Math.ceil((names + bytes) / 4) * 4
  // Only fold a leading run. The ordinary RELA loop must still see every
  // other record, in its original order, including nonzero addends.
  let relatives = 0
  if (packedRelative && value(7) === oldTail) {
    for (let at = oldTail; at < oldTail + value(8); at += 12) {
      if (word(at + 4) !== 5 || word(at + 8) !== 0 || word(at) % 4 || word(at) < first.size) break
      relatives++
    }
  }
  const delta = oldTail - newTail + 8 * relatives
  const alignment = Math.max(4, ...headers.map(h => h.align))
  const removed = Math.floor(delta / alignment) * alignment
  if (removed <= 0) return elf

  const out = Buffer.alloc(Math.max(...headers.map(h => h.offset + h.size)) - removed)
  elf.copy(out, 0, 0, end)
  out.writeUInt16LE(relatives ? 0xfe02 : 0xfe01, 16)
  out.writeUInt32LE(0, 32) // section headers are for the unstripped ELF only
  out.fill(0, 46, 52)
  out.writeUInt32LE(first.size - delta, first.at + 16)
  out.writeUInt32LE(first.size - delta, first.at + 20)
  for (const h of headers) if (h.offset) out.writeUInt32LE(h.offset - removed, h.at + 4)
  // Home uses only nchain from DT_HASH. No buckets or strings are needed.
  out.writeUInt32LE(relatives, hash)
  out.writeUInt32LE(n, hash + 4)
  elf.copy(out, newSymbols, symbols, names)
  const seen = new Map()
  for (let i = 0; i < n; ++i) {
    const start = names + word(symbols + 16 * i)
    const stop = elf.indexOf(0, start)
    if (stop < start || stop >= names + bytes) throw new Error('Invalid ELF symbol name')
    const name = elf.toString('utf8', start, stop)
    if (!Buffer.from(name).equals(elf.subarray(start, stop))) throw new Error('Invalid ELF symbol encoding')
    const id = exportHash(name)
    if (seen.has(id) && seen.get(id) !== name) throw new Error('GeaOS symbol ID collision')
    seen.set(id, name)
    out.writeUInt32LE(0, newSymbols + i * 16)
    out.writeBigUInt64LE(id, ids + i * 8)
  }
  for (let i = 0; i < relatives; i++) out.writeUInt32LE(word(oldTail + i * 12), newTail + i * 4)
  elf.copy(out, newTail + relatives * 4, oldTail + relatives * 12, first.size)
  elf.copy(out, first.size - removed, first.size)
  const set = (tag, v) => out.writeUInt32LE(v, tags.get(tag) - removed)
  set(5, ids)
  set(6, newSymbols)
  set(10, n * 8)
  for (const [tag] of relas) if (tag !== 7 || !relatives) set(tag, value(tag) - delta)
  if (relatives) {
    set(7, newTail + relatives * 4)
    set(8, value(8) - relatives * 12)
  }
  const image = pages && relatives && relas[0][0] === 7
    ? pageImage(out, headers, alignment, first, hash, newSymbols, ids, n, newTail, relatives, tags, removed, relas)
    : out
  const locations = pages ? unusedGotLocations(elf, headers, value, symbols, n, relas) : 0
  return packedRelative ? omitUnwindSearchIndex(image, headers, alignment, locations) : image
}

// Xtensa's GOT location list describes ranges for a loader that changes
// page permissions. Home relocates in writable memory and never reads it.
// Only skip an isolated list immediately before the exception header.
function unusedGotLocations(elf, headers, value, symbols, n, relas) {
  const eh = headers.find(h => h.type === 0x6474e550)
  const start = value(0x70000000), count = value(0x70000001)
  const end = start + 8 * count
  if (!eh || !start || !count || start % 4 || end > eh.addr || eh.addr - end > 256) return 0
  const load = headers.find(h => h.type === 1 && start >= h.addr && eh.addr + eh.size <= h.addr + h.size)
  if (!load || load.offset + eh.addr - load.addr !== eh.offset || elf.subarray(load.offset + end - load.addr, eh.offset).some(Boolean)) return 0
  const inside = offset => offset >= start && offset < eh.addr + eh.size
  for (let i = 0; i < n; ++i) if (inside(elf.readUInt32LE(symbols + 16 * i + 4))) return 0
  for (const [table, size] of relas) {
    for (let at = value(table); at < value(table) + value(size); at += 12) {
      const target = elf.readUInt32LE(at)
      if (inside(target)) return 0
      if ((elf.readUInt32LE(at + 4) & 255) !== 5) continue
      const segment = headers.find(h => h.type === 1 && target >= h.addr && target + 4 <= h.addr + h.size)
      if (!segment || inside((elf.readUInt32LE(segment.offset + target - segment.addr) + elf.readInt32LE(at + 8)) >>> 0)) return 0
    }
  }
  return eh.addr - start
}

// V3 keeps the IDs of all definitions (including non-relocated entry points)
// and all referenced imports. Required imports have no local fallback record.
// Each relocation keeps its order and is rewritten to the new symbol index.
function pageImage(image, headers, alignment, first, hash, symbols, ids, count, offsets, relatives, tags, removed, relas) {
  const word = at => image.readUInt32LE(at)
  const tag = key => word(tags.get(key) - removed)
  const end = word(first.at + 16)
  const ordinary = tag(7)
  const used = new Set()
  for (let at = ordinary; at < end; at += 12) {
    const index = word(at + 4) >>> 8
    if (index >= count) throw new Error('Invalid relocation symbol')
    used.add(index)
  }
  const local = [0], imports = [], records = [0xffffffff]
  for (let i = 1; i < count; ++i) {
    const at = symbols + 16 * i
    const info = image[at + 12]
    if (!image.readUInt16LE(at + 14)) {
      if (!used.has(i)) continue
      if ((info >> 4) !== 2) {
        imports.push(i)
        continue
      }
      records.push(0xffffffff)
    } else {
      const value = word(at + 4), size = word(at + 8)
      if ((info & 15) === 6) {
        if (value > 0xffff || size >= 0x7fff) return image
        records.push(0x80000000 + size * 65536 + value)
      } else {
        if (value >= 0x80000000) return image
        records.push(value)
      }
    }
    local.push(i)
  }
  const order = local.concat(imports)
  const remap = new Uint32Array(count)
  const names = symbols + 4 * records.length
  let cursor = names + 8 * order.length
  const runs = []
  for (let i = 0; i < relatives;) {
    const start = i, page = word(offsets + i * 4) >>> 18
    while (i < relatives && i - start < 65535 && (word(offsets + i * 4) >>> 18) === page) i++
    runs.push({ start, page, length: i - start, at: cursor })
    cursor += 4 + 4 * Math.ceil((i - start) / 2)
  }
  const delta = ordinary - cursor
  const skip = Math.floor(delta / alignment) * alignment
  if (skip <= 0) return image
  const out = Buffer.alloc(image.length - skip)
  image.copy(out, 0, 0, hash)
  out.writeUInt16LE(0xfe03, 16)
  out.writeUInt32LE(order.length, hash + 4)
  records.forEach((value, i) => out.writeUInt32LE(value, symbols + 4 * i))
  order.forEach((old, i) => {
    remap[old] = i
    image.copy(out, names + 8 * i, ids + 8 * old, ids + 8 * (old + 1))
  })
  for (const { start, page, length, at } of runs) {
    out.writeUInt16LE(page, at)
    out.writeUInt16LE(length, at + 2)
    for (let i = 0; i < length; ++i) out.writeUInt16LE((word(offsets + 4 * (start + i)) >>> 2) & 65535, at + 4 + i * 2)
  }
  image.copy(out, cursor, ordinary, end)
  for (let at = ordinary; at < end; at += 12) {
    const info = word(at + 4)
    out.writeUInt32LE(remap[info >>> 8] * 256 + (info & 255), at + 4 - delta)
  }
  image.copy(out, end - skip, end)
  for (const h of headers) if (h.offset) out.writeUInt32LE(word(h.at + 4) - skip, h.at + 4)
  for (const field of [16, 20]) out.writeUInt32LE(end - delta, first.at + field)
  const set = (key, value) => out.writeUInt32LE(value, tags.get(key) - removed - skip)
  set(5, names)
  set(10, order.length * 8)
  set(11, 4)
  for (const [key] of relas) set(key, tag(key) - delta)
  return out
}

// Home registers .eh_frame directly. Its only use of GNU_EH_FRAME is the
// first eight bytes giving the frame address. Split the read-only segment
// around the unused search index using the empty GNU_STACK header slot.
// No frame, landing pad, exception table or mapped address moves.
function omitUnwindSearchIndex(image, headers, alignment, locations) {
  const eh = headers.find(h => h.type === 0x6474e550)
  const spare = headers.find(h => h.type === 0x6474e551 && !h.size && !image.readUInt32LE(h.at + 20))
  if (!eh || !spare || eh.size < 12 || !alignment) return image
  const load = headers.find(h => h.type === 1 && h.offset < eh.offset && eh.offset + eh.size < h.offset + h.size)
  if (!load || image.readUInt32LE(load.at + 24) !== 4 || image.readUInt32LE(load.at + 20) !== load.size ||
      eh.addr - load.addr !== eh.offset - load.offset) return image
  if (headers.some(h => h !== load && h !== eh && h.offset < eh.offset + eh.size && h.offset + h.size > eh.offset - locations)) return image
  const start = image.readUInt32LE(eh.at + 4)
  if (image.readUInt32LE(start) !== 0x3b031b01 || image.readInt32LE(start + 4) + 4 !== eh.size ||
      12 + image.readUInt32LE(start + 8) * 8 !== eh.size) return image
  const skip = Math.floor((locations + eh.size - 8) / alignment) * alignment
  if (!skip) return image
  const end = start + eh.size
  const out = Buffer.concat([image.subarray(0, end - skip), image.subarray(end)])
  const set = (h, offset, value) => out.writeUInt32LE(value, h.at + offset)
  for (const h of headers) {
    const offset = image.readUInt32LE(h.at + 4)
    if (offset >= end) set(h, 4, offset - skip)
  }
  const split = eh.offset + eh.size - load.offset
  for (const field of [16, 20]) {
    set(load, field, split - skip)
    set(eh, field, 8)
    set(spare, field, load.size - split)
  }
  set(spare, 0, 1)
  set(spare, 4, end - skip)
  set(spare, 8, load.addr + split)
  set(spare, 12, image.readUInt32LE(load.at + 12) + split)
  set(spare, 24, 4)
  set(spare, 28, load.align)
  // Place the header at the start of the discarded range. Its PC-relative
  // pointer still addresses exactly the same .eh_frame in the loaded image.
  const header = start - locations
  if (locations) {
    set(eh, 4, header)
    set(eh, 8, eh.addr - locations)
    set(eh, 12, image.readUInt32LE(eh.at + 12) - locations)
    const dyn = headers.find(h => h.type === 2)
    const offset = out.readUInt32LE(dyn.at + 4)
    for (let at = offset; at + 8 <= offset + dyn.size && out.readUInt32LE(at); at += 8) {
      const tag = out.readUInt32LE(at)
      if (tag === 0x70000000 || tag === 0x70000001) out.writeUInt32LE(0, at + 4)
    }
  }
  out.writeUInt32LE(0xffff1b01, header) // DW_EH_PE_omit for count and table
  out.writeInt32LE(end - header - 4, header + 4)
  return out
}
