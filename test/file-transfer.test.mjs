import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { crc32 } from 'node:zlib'
import { openBoard, verifyFileTransfer } from '@geastack/cli/device'
import { pushCommitTimeoutMs } from '../src/device/serial.mjs'

test('USB push allows a full flash write for a three-chip package', () => {
  assert.equal(pushCommitTimeoutMs(2051177), 120000)
  assert.equal(pushCommitTimeoutMs(5659023), 173000)
})

test('board selection requires an explicit alias', () => {
  assert.throws(() => openBoard(), /registered board alias/)
})

for (const [fault, pattern] of [
  ['success', null],
  ['collision', /open-failed/],
  ['short write', /short write/],
  ['checksum', /Incorrect checksum/],
  ['contents', /File readback differs/],
  ['failed removal', /remove-failed/],
  ['still present', /open-failed/]
]) {
  test('transfer: ' + fault, async () => {
    let path, data, removed = false
    const device = {
      async command(line) {
        const name = line.split(' ')[2]
        assert.match(name, /^\/volume\/gea-test-[a-f0-9-]+\.bin$/)
        path ??= name
        assert.equal(name, path)
        if (line === 'GEADEV RM ' + path) {
          assert(data)
          removed = true
          if (fault === 'failed removal') return 'GEADEV:RM ERR remove-failed path=' + path + ' errno=2'
          if (fault !== 'still present') data = null
          return 'GEADEV:RM OK path=' + path
        }
        assert.equal(line, 'GEADEV PULL ' + path)
        return data || fault === 'collision' ? 'GEADEV:PULL BEGIN' : 'GEADEV:PULL ERR open-failed path=' + path
      },
      async collect(line) {
        assert.equal(line, 'GEADEV PULL ' + path)
        const crc = fault === 'checksum' ? crc32(data) + 1 : crc32(data)
        if (fault === 'contents') data[0] ^= 1
        return { chunks: [data.toString('base64')], end: `GEADEV:PULL END path=${path} bytes=${data.length} crc=${crc}` }
      }
    }
    const api = {
      appsVolumes: async () => [flash, card],
      async pushFile(d, source, name) {
        assert.equal(d, device)
        assert.equal(name, path)
        data = readFileSync(source)
        if (fault === 'short write') throw new Error('short write')
      }
    }
    const transfer = verifyFileTransfer(device, '/volume', import.meta.filename, api)
    if (pattern) await assert.rejects(transfer, pattern)
    else assert.equal(await transfer, readFileSync(import.meta.filename).length)
    assert.equal(removed, fault !== 'collision')
  })
}
