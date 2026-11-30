import assert from 'node:assert/strict'
import test from 'node:test'

import { executableSegmentSections, separateCodeScript } from '../src/esp32/geapp.mjs'

const DEFAULT = `GNU ld (crosstool-NG)
using internal linker script:
==================================================
OUTPUT_FORMAT("elf32-xtensa-le")
SECTIONS
{
  .rela.plt       : { *(.rela.plt) }
  .text           :
  {
    *(.literal .text)
  }
  .rodata         : { *(.rodata .rodata.*) }
  .got.loc        : { *(.got.loc) }
}
==================================================
`

test('the Xtensa program script gives .text a page of its own on both sides', () => {
  const script = separateCodeScript(DEFAULT)
  assert.ok(!script.includes('====='), 'the banner lines are not part of the script')
  assert.match(script, /\. = ALIGN \(CONSTANT \(MAXPAGESIZE\)\);\n {2}\.text\s+:/)
  assert.match(script, /\. = ALIGN \(CONSTANT \(MAXPAGESIZE\)\);\n {2}\.rodata\s+:/)
  assert.throws(() => separateCodeScript(DEFAULT.replace(/\.rodata {9}:/, '.rdata :')), /no \.rodata output section/)
})

const SPLIT = `
Program Headers:
  Type           Offset   VirtAddr   PhysAddr   FileSiz MemSiz  Flg Align
  LOAD           0x000000 0x00000000 0x00000000 0x316ac 0x316ac R   0x80
  LOAD           0x031700 0x00031700 0x00031700 0x66dcc 0x66dcc R E 0x80
  LOAD           0x098500 0x00098500 0x00098500 0x0fe7e 0x0fe7e R   0x80
  LOAD           0x0a8380 0x000a8380 0x000a8380 0x01264 0x0244c RW  0x80
  DYNAMIC        0x0a8bbc 0x000a8bbc 0x000a8bbc 0x000a0 0x000a0 RW  0x4

 Section to Segment mapping:
  Segment Sections...
   00     .hash .dynsym .dynstr .rela.dyn .rela.plt 
   01     .text 
   02     .rodata .got.loc .eh_frame_hdr .eh_frame .gcc_except_table 
   03     .ctors .data.rel.ro .dynamic .got .data .bss 
   04     .dynamic 
`

const MIXED = `
Program Headers:
  Type           Offset   VirtAddr   PhysAddr   FileSiz MemSiz  Flg Align
  LOAD           0x000000 0x00000000 0x00000000 0xa82b6 0xa82b6 R E 0x1000
  LOAD           0x0a82b8 0x000a92b8 0x000a92b8 0x01264 0x0244c RW  0x1000
  DYNAMIC        0x0a8af4 0x000a9af4 0x000a9af4 0x000a0 0x000a0 RW  0x4

 Section to Segment mapping:
  Segment Sections...
   00     .hash .dynsym .dynstr .rela.dyn .rela.plt .text .rodata .got.loc .eh_frame_hdr .eh_frame .gcc_except_table 
   01     .ctors .data.rel.ro .dynamic .got .data .bss 
   02     .dynamic 
`

test('the executable segment is read from the section-to-segment map', () => {
  assert.deepEqual(executableSegmentSections(SPLIT), ['.text'])
  assert.ok(executableSegmentSections(MIXED).includes('.rodata'))
  assert.equal(executableSegmentSections(MIXED.replace('R E', 'R  ')), null)
})
