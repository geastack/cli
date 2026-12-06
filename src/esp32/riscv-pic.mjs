// Makes a prebuilt RISC-V object linkable into a shared object (.geapp).
//
// A component may ship a closed library built without -fPIC (esp-dl's
// libfbs_model.a). Its calls are fine in a shared link, but every absolute
// address it forms -- `lui rd, %hi(S)` then `addi/lw/sw ..., %lo(S)(rd)` --
// is refused: there is no dynamic relocation for a split absolute address.
// The same address can be formed PC-relative, which a shared object allows:
//
//   lui   rd, %hi(S)        ->  L: auipc rd, %pcrel_hi(S)
//   addi  rx, rd, %lo(S)    ->     addi  rx, rd, %pcrel_lo(L)
//
// Both instructions are 32 bits, so the code keeps its size and layout: the
// opcode of each lui becomes auipc, and the relocations change type. Each
// auipc gets a local label for its %pcrel_lo partners to name.
// (A %lo may add to its %hi's addend: `%lo(S+4)` after `%hi(S)`.)
//
// A %pcrel_lo is only right when the register it reads was written by THAT
// auipc. The rewrite pairs a %lo with the one %hi in its section that loads
// the same symbol and addend into the register the %lo reads, and refuses the
// object when there is not exactly one -- it never guesses.
//
// A global symbol addressed this way must bind inside the program, so its
// reference is made hidden (a definition elsewhere in the program then binds
// to it locally, and it is not exported).
import { readFileSync, writeFileSync } from 'node:fs'

const SHT_SYMTAB = 2
const SHT_RELA = 4
const SHT_GROUP = 17
const SHF_ALLOC = 0x2
const SHF_EXECINSTR = 0x4

const R_RISCV_NONE = 0
const R_RISCV_PCREL_HI20 = 23
const R_RISCV_PCREL_LO12_I = 24
const R_RISCV_PCREL_LO12_S = 25
const R_RISCV_HI20 = 26
const R_RISCV_LO12_I = 27
const R_RISCV_LO12_S = 28
const R_RISCV_RELAX = 51

const STV_HIDDEN = 2

function readSections(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file')
  if (buf[4] !== 1 || buf[5] !== 1) throw new Error('not a 32-bit little-endian ELF file')
  if (buf.readUInt16LE(0x12) !== 243) throw new Error('not a RISC-V ELF file')
  const shoff = buf.readUInt32LE(0x20)
  const shentsize = buf.readUInt16LE(0x2e)
  const shnum = buf.readUInt16LE(0x30)
  const sections = []
  for (let i = 0; i < shnum; i++) {
    const at = shoff + i * shentsize
    sections.push({
      index: i,
      header: at,
      name: buf.readUInt32LE(at),
      type: buf.readUInt32LE(at + 4),
      flags: buf.readUInt32LE(at + 8),
      offset: buf.readUInt32LE(at + 16),
      size: buf.readUInt32LE(at + 20),
      link: buf.readUInt32LE(at + 24),
      info: buf.readUInt32LE(at + 28),
      entsize: buf.readUInt32LE(at + 36)
    })
  }
  const names = sections[buf.readUInt16LE(0x32)]
  for (const section of sections) section.label = names ? cString(buf, names.offset + section.name) : ''
  return { sections, shoff, shentsize, shnum }
}

function cString(buf, at) {
  let end = at
  while (buf[end] !== 0) end++
  return buf.toString('latin1', at, end)
}

// Returns the rewritten object, or null when it has no absolute %hi/%lo pairs.
export function rewriteObject(input, { name = 'object' } = {}) {
  const buf = Buffer.from(input)
  const { sections, shoff, shentsize, shnum } = readSections(buf)
  const symtabs = sections.filter((s) => s.type === SHT_SYMTAB)
  if (symtabs.length !== 1) throw new Error(`${name}: expected one symbol table, found ${symtabs.length}`)
  const symtab = symtabs[0]
  const strtab = sections[symtab.link]
  const firstGlobal = symtab.info
  const symbolCount = symtab.size / 16
  const symbolName = (index) => cString(buf, strtab.offset + buf.readUInt32LE(symtab.offset + index * 16))

  // Every absolute %hi/%lo in code, by the section it patches.
  const his = []
  const los = []
  const relaxAt = []
  for (const rela of sections) {
    if (rela.type !== SHT_RELA || rela.link !== symtab.index) continue
    const target = sections[rela.info]
    if (!target || !(target.flags & SHF_EXECINSTR)) continue
    for (let at = rela.offset; at < rela.offset + rela.size; at += 12) {
      const offset = buf.readUInt32LE(at)
      const info = buf.readUInt32LE(at + 4)
      const type = info & 0xff
      const sym = info >>> 8
      const addend = buf.readInt32LE(at + 8)
      const insn = () => buf.readUInt32LE(target.offset + offset)
      if (type === R_RISCV_HI20) {
        const word = insn()
        if ((word & 0x7f) !== 0x37) throw new Error(`${name}: R_RISCV_HI20 at ${target.index}:0x${offset.toString(16)} is not on a lui`)
        his.push({ entry: at, section: target.index, offset, sym, addend, reg: (word >>> 7) & 31 })
      } else if (type === R_RISCV_LO12_I || type === R_RISCV_LO12_S) {
        if ((insn() & 3) !== 3) throw new Error(`${name}: %lo at ${target.index}:0x${offset.toString(16)} is on a compressed instruction`)
        los.push({ entry: at, section: target.index, offset, sym, addend, type, reg: (insn() >>> 15) & 31 })
      } else if (type === R_RISCV_RELAX) {
        relaxAt.push({ entry: at, section: target.index, offset })
      }
    }
  }
  if (!his.length && !los.length) return null

  // Pair each %lo with the %hi that feeds it. When its section has one %hi of
  // that symbol and addend into that register, that is the one. When it has
  // several, the nearest one before the %lo feeds it provided nothing can jump
  // in between them: then the %lo is reached only by falling through from it.
  // The %hi's addend need not equal the %lo's: GCC forms S and S+4 (the two
  // words of a double) from one %hi(S). The %pcrel_lo keeps the difference
  // as its addend, and the linker refuses it if that changes the high part.
  const key = (x) => `${x.section}:${x.sym}:${x.reg}`
  const byKey = new Map()
  for (const hi of his) {
    const list = byKey.get(key(hi)) || []
    list.push(hi)
    byKey.set(key(hi), list)
  }
  let targets = null
  const jumpTargets = () => {
    if (targets) return targets
    // Every address in code that something may transfer control to: branch
    // and jump relocations, jump tables and landing pads (any relocation from
    // a loaded section naming a code address), but not debug information or
    // unwind tables, which name instruction boundaries without jumping there.
    targets = new Map()
    for (const rela of sections) {
      if (rela.type !== SHT_RELA || rela.link !== symtab.index) continue
      const from = sections[rela.info]
      if (!from || !(from.flags & SHF_ALLOC) || from.label === '.eh_frame') continue
      for (let at = rela.offset; at < rela.offset + rela.size; at += 12) {
        const sym = buf.readUInt32LE(at + 4) >>> 8
        if (!sym || sym >= symbolCount) continue
        const symAt = symtab.offset + sym * 16
        const shndx = buf.readUInt16LE(symAt + 14)
        const section = sections[shndx]
        if (!section || !(section.flags & SHF_EXECINSTR)) continue
        const address = buf.readUInt32LE(symAt + 4) + buf.readInt32LE(at + 8)
        const list = targets.get(shndx) || []
        list.push(address)
        targets.set(shndx, list)
      }
    }
    return targets
  }
  for (const lo of los) {
    const candidates = byKey.get(key(lo)) || []
    const describe = () => `%lo(${symbolName(lo.sym)}${lo.addend ? `+${lo.addend}` : ''}) at section ${lo.section} offset 0x${lo.offset.toString(16)}`
    if (candidates.length === 1) {
      lo.hi = candidates[0]
      continue
    }
    const before = candidates.filter((hi) => hi.offset < lo.offset).sort((a, b) => b.offset - a.offset)[0]
    if (!before) throw new Error(`${name}: ${describe()} has ${candidates.length} matching %hi in its section and none before it; cannot pair it safely`)
    const landing = (jumpTargets().get(lo.section) || []).find((address) => address > before.offset && address <= lo.offset)
    if (landing !== undefined) throw new Error(`${name}: ${describe()}: code at 0x${landing.toString(16)} between it and its %hi at 0x${before.offset.toString(16)} is a jump target; cannot pair it safely`)
    lo.hi = before
  }

  // One local label per auipc, inserted before the first global symbol.
  const labels = his.map((hi, i) => ({ hi, name: `.Lgeapp_pcrel_hi${i}` }))
  his.forEach((hi, i) => { hi.label = firstGlobal + i })
  const shift = labels.length
  const remap = (index) => (index >= firstGlobal ? index + shift : index)

  // Code: each lui becomes auipc (opcode 0110111 -> 0010111).
  for (const hi of his) {
    const at = sections[hi.section].offset + hi.offset
    buf.writeUInt32LE(buf.readUInt32LE(at) & ~0x20, at)
  }

  // Relocations: remap every symbol index, then retype the pairs.
  const hiEntries = new Map(his.map((hi) => [hi.entry, hi]))
  const loEntries = new Map(los.map((lo) => [lo.entry, lo]))
  const pairSites = new Set([...his, ...los].map((x) => `${x.section}:${x.offset}`))
  const relaxEntries = new Set(relaxAt.filter((r) => pairSites.has(`${r.section}:${r.offset}`)).map((r) => r.entry))
  const hiddenSymbols = new Set()
  for (const rela of sections) {
    if (rela.type !== SHT_RELA || rela.link !== symtab.index) continue
    for (let at = rela.offset; at < rela.offset + rela.size; at += 12) {
      const info = buf.readUInt32LE(at + 4)
      let type = info & 0xff
      let sym = remap(info >>> 8)
      if (hiEntries.has(at)) {
        type = R_RISCV_PCREL_HI20
        if ((info >>> 8) >= firstGlobal) hiddenSymbols.add(sym)
      } else if (loEntries.has(at)) {
        const lo = loEntries.get(at)
        type = lo.type === R_RISCV_LO12_I ? R_RISCV_PCREL_LO12_I : R_RISCV_PCREL_LO12_S
        sym = lo.hi.label
        buf.writeInt32LE(lo.addend - lo.hi.addend, at + 8)
      } else if (relaxEntries.has(at)) {
        type = R_RISCV_NONE
        sym = 0
      }
      buf.writeUInt32LE(((sym << 8) | type) >>> 0, at + 4)
    }
  }
  // A group's signature is a symbol index too.
  for (const group of sections) {
    if (group.type === SHT_GROUP && group.link === symtab.index) buf.writeUInt32LE(remap(group.info), group.header + 28)
  }

  // The new string table: the old one plus the label names.
  const oldStrings = buf.subarray(strtab.offset, strtab.offset + strtab.size)
  const labelNames = []
  let stringSize = oldStrings.length
  for (const label of labels) {
    labelNames.push(stringSize)
    stringSize += Buffer.byteLength(label.name, 'latin1') + 1
  }
  const strings = Buffer.alloc(stringSize)
  oldStrings.copy(strings)
  labels.forEach((label, i) => strings.write(label.name, labelNames[i], 'latin1'))

  // The new symbol table: locals, the labels, then the globals.
  const symbols = Buffer.alloc((symbolCount + shift) * 16)
  buf.copy(symbols, 0, symtab.offset, symtab.offset + firstGlobal * 16)
  labels.forEach((label, i) => {
    const at = (firstGlobal + i) * 16
    symbols.writeUInt32LE(labelNames[i], at)
    symbols.writeUInt32LE(label.hi.offset, at + 4)
    symbols.writeUInt32LE(0, at + 8)
    symbols[at + 12] = 0 // STB_LOCAL, STT_NOTYPE
    symbols[at + 13] = 0
    symbols.writeUInt16LE(label.hi.section, at + 14)
  })
  buf.copy(symbols, (firstGlobal + shift) * 16, symtab.offset + firstGlobal * 16, symtab.offset + symbolCount * 16)
  for (const index of hiddenSymbols) {
    const at = index * 16 + 13
    symbols[at] = (symbols[at] & ~3) | STV_HIDDEN
  }

  // Appended after the original bytes: symbols, strings, section headers.
  const align = (n, a) => (n + a - 1) & ~(a - 1)
  const symbolsAt = align(buf.length, 4)
  const stringsAt = symbolsAt + symbols.length
  const headersAt = align(stringsAt + strings.length, 4)
  const out = Buffer.alloc(headersAt + shnum * shentsize)
  buf.copy(out, 0, 0, buf.length)
  symbols.copy(out, symbolsAt)
  strings.copy(out, stringsAt)
  buf.copy(out, headersAt, shoff, shoff + shnum * shentsize)
  const header = (index) => headersAt + index * shentsize
  out.writeUInt32LE(symbolsAt, header(symtab.index) + 16)
  out.writeUInt32LE(symbols.length, header(symtab.index) + 20)
  out.writeUInt32LE(firstGlobal + shift, header(symtab.index) + 28)
  out.writeUInt32LE(stringsAt, header(strtab.index) + 16)
  out.writeUInt32LE(strings.length, header(strtab.index) + 20)
  out.writeUInt32LE(headersAt, 0x20)
  return { bytes: out, pairs: los.length, sites: his.length, hidden: [...hiddenSymbols].map((index) => cString(strings, symbols.readUInt32LE(index * 16))) }
}

export function rewriteObjectFile(file, options = {}) {
  const result = rewriteObject(readFileSync(file), { name: file, ...options })
  if (result) writeFileSync(file, result.bytes)
  return result
}
