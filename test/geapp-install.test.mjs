import test from 'node:test'
import assert from 'node:assert/strict'

import { programTargetKey } from '../src/esp32/build.mjs'
import { parseInstallVolume, programImageBytes, programMetadata, volumeFreeKb } from '../src/esp32/geapp.mjs'

// `gea devctl apps volumes` prints one line per mounted volume; the install
// goes to the board's marked target, never to a read-only card.
test('install volume is the marked target', () => {
  const v = parseInstallVolume('nand /nand (install target)\nsdcard /sdcard removable\n')
  assert.deepEqual([v.id, v.root], ['nand', '/nand'])
})

test('the flash partition status line is not a volume', () => {
  assert.equal(parseInstallVolume('flash partition: no FAT partition labelled apps\n'), null)
  const v = parseInstallVolume('flash partition: mounted apps at /apps: 9000 KB, 8900 KB free\nflash /apps (install target)\n')
  assert.deepEqual([v.id, v.root], ['flash', '/apps'])
})

test('free space comes from the flash partition line for that root only', () => {
  const text = 'flash partition: mounted apps at /apps: 9996 KB, 120 KB free\nflash /apps (install target)\n'
  assert.equal(volumeFreeKb(text, '/apps'), 120)
  assert.equal(volumeFreeKb(text, '/apps/'), 120)
  assert.equal(volumeFreeKb(text, '/sdcard'), null)
  assert.equal(volumeFreeKb('nand /nand (install target)\n', '/nand'), null)
})

test('a read-only target falls back to a writable volume', () => {
  const v = parseInstallVolume('sdcard /sdcard (install target) removable read-only\nnand /nand\n')
  assert.equal(v.id, 'nand')
})

test('no volumes, or nothing writable, means no registry install', () => {
  assert.equal(parseInstallVolume(''), null)
  assert.equal(parseInstallVolume(undefined), null)
  assert.equal(parseInstallVolume('sdcard /sdcard (install target) removable read-only\n'), null)
})

test('a program image is the end of its highest loadable segment, zeroed data included', () => {
  const headers = `
Elf file type is DYN (Shared object file)
Program Headers:
  Type           Offset   VirtAddr   PhysAddr   FileSiz  MemSiz   Flg Align
  LOAD           0x000000 0x00000000 0x00000000 0x1a2b4 0x1a2b4 R E 0x1000
  LOAD           0x01b000 0x0001b000 0x0001b000 0x00400 0x02400 RW  0x1000
  DYNAMIC        0x01b100 0x0001b100 0x0001b100 0x000c8 0x000c8 RW  0x4
  GNU_EH_FRAME   0x019f00 0x00019f00 0x00019f00 0x0020c 0x0020c R   0x4
`
  assert.equal(programImageBytes(headers), 0x1b000 + 0x2400)
  assert.equal(programImageBytes('no segments here'), 0)
})

test('each ESP-IDF chip has its own program, ABI record, footprint and build identity', () => {
  const chips = ['esp32s3', 'esp32p4', 'esp32s31']
  const programs = chips.map((chip, i) => ({
    sdk: { targetKey: programTargetKey(chip), abi: 'abi' + i, geaos: { version: '0.3.' + i, build: String(i).repeat(12) } },
    imageBytes: 1200 + i
  }))
  const metadata = programMetadata(programs)
  assert.deepEqual(Object.keys(metadata.targets), ['esp32-xtensa-s3', 'esp32-riscv32-p4', 'esp32-riscv32-s31'])
  assert.equal(metadata.abi, undefined)
  for (const { sdk, imageBytes } of programs) {
    assert.deepEqual(metadata.targets[sdk.targetKey], { abi: sdk.abi, geaos: sdk.geaos })
    assert.equal(metadata.programBytes[sdk.targetKey], imageBytes)
    const single = programMetadata([{ sdk, imageBytes }])
    assert.deepEqual(single, { abi: sdk.abi, geaos: sdk.geaos, programBytes: { [sdk.targetKey]: imageBytes } })
  }
  assert.throws(() => programTargetKey('unknown'), /Unsupported GeaOS chip/)
})
