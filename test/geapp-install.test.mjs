import test from 'node:test'
import assert from 'node:assert/strict'

import { parseInstallVolume, programImageBytes, programTargetKey, volumeFreeKb } from '../src/esp32/geapp.mjs'
import { geappMaxProgramBytes, DEFAULT_GEAPP_MAX_PROGRAM_BYTES } from '../src/esp32/build.mjs'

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

test('Home sets the largest program it loads; the default is 4 MiB', () => {
  assert.equal(geappMaxProgramBytes(undefined), DEFAULT_GEAPP_MAX_PROGRAM_BYTES)
  assert.equal(geappMaxProgramBytes({}), 4 * 1024 * 1024)
  assert.equal(geappMaxProgramBytes({ maxProgramBytes: 1048576 }), 1048576)
  assert.throws(() => geappMaxProgramBytes({ maxProgramBytes: 0 }), /positive whole number/)
  assert.throws(() => geappMaxProgramBytes({ maxProgramBytes: 1.5 }), /positive whole number/)
  assert.throws(() => geappMaxProgramBytes({ maxProgramBytes: '2MB' }), /positive whole number/)
})

test('the program entry follows the core Home is built for', () => {
  assert.equal(programTargetKey('/x/riscv32-esp-elf/bin/riscv32-esp-elf-g++'), 'esp32-riscv32')
  assert.equal(programTargetKey('/x/xtensa-esp-elf/bin/xtensa-esp32s3-elf-g++'), 'esp32-xtensa-s3')
  assert.equal(programTargetKey('C:\\t\\xtensa-esp32s3-elf-g++.exe'.replace(/\\/g, '/')), 'esp32-xtensa-s3')
})
