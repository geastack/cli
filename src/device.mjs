import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { crc32 } from 'node:zlib'
import { parseArgs } from './args.mjs'
import { createContext } from './context.mjs'
import { selectBoard } from './commands/board.mjs'
import { openDevice } from './device/device.mjs'

import { geadev, parseKeyValues } from './device/serial.mjs'

export { geadev, parseKeyValues }

export function openBoard(board, expectedTarget, { trace = false, stderr } = {}) {
  if (!board) throw new Error('Pass a registered board alias')
  const args = parseArgs(['--board', board])
  const selection = selectBoard(createContext(args), args, { usbPort: true })
  if (expectedTarget && selection.target !== expectedTarget) throw new Error('Unexpected board target: ' + selection.target)
  return openDevice({ selection, transport: 'usb', trace, stderr })
}

// Round-trip a fresh file on a writable volume, including failed-write cleanup.
export async function verifyFileTransfer(d, root, source, api = geadev) {
  const expected = readFileSync(source)
  const path = root + '/gea-test-' + randomUUID() + '.bin'
  const pull = 'GEADEV PULL ' + path
  async function checkAbsent() {
    const reply = await d.command(pull, ['GEADEV:PULL ERR', 'GEADEV:PULL BEGIN'], 5000)
    assert.equal(reply, 'GEADEV:PULL ERR open-failed path=' + path)
  }

  await checkAbsent()
  let written = false
  try {
    await api.pushFile(d, source, path, { attempts: 1, timeoutMs: 15000 })
    written = true
    const { chunks, end } = await d.collect(pull, {
      end: 'GEADEV:PULL END', error: ['GEADEV:PULL ERR', 'GEADEV:ERR'], timeoutMs: 15000
    })
    const result = parseKeyValues(end)
    assert.equal(result.path, path)
    assert.equal(Number(result.bytes), expected.length, 'Incorrect file size')
    assert.equal(Number(result.crc), crc32(expected), 'Incorrect checksum')
    assert(Buffer.from(chunks.join(''), 'base64').equals(expected), 'File readback differs')
  } finally {
    const reply = await d.command('GEADEV RM ' + path, ['GEADEV:RM OK', 'GEADEV:RM ERR'], 5000)
    // Failed writes can leave a partial file or remove it themselves.
    if (written || reply.startsWith('GEADEV:RM OK')) {
      assert.equal(reply, 'GEADEV:RM OK path=' + path)
    } else {
      assert.equal(reply, 'GEADEV:RM ERR remove-failed path=' + path + ' errno=2')
    }
    await checkAbsent()
  }
  return expected.length
}
