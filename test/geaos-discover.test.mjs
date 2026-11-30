import test from 'node:test'
import assert from 'node:assert/strict'

import { buildQuery, homesFromRecords, parseRecords } from '../src/geaos/discover.mjs'

function name(text) {
  return Buffer.concat([...text.split('.').map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)])), Buffer.from([0])])
}

function record(owner, type, data) {
  const head = Buffer.alloc(10)
  head.writeUInt16BE(type, 0)
  head.writeUInt16BE(1, 2)
  head.writeUInt32BE(120, 4)
  head.writeUInt16BE(data.length, 8)
  return Buffer.concat([owner, head, data])
}

// What an ESP-IDF mdns responder sends back for _geaos._tcp.local.
function response() {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2)
  header.writeUInt16BE(1, 6)  // one answer
  header.writeUInt16BE(3, 10) // three additionals
  const service = name('_geaos._tcp.local')
  // The PTR's owner is at offset 12; later names point back into it.
  const instance = Buffer.concat([Buffer.from([10]), Buffer.from('GeaOS Home'), Buffer.from([0xc0, 12])])
  const host = name('geaos-1a2b.local')
  const srvData = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x1f, 0x90]), host])
  const txt = Buffer.concat(['board=esp32-s31-espressif-mosaico', 'target=esp32-riscv32', 'abi=bac0'].map((t) => Buffer.concat([Buffer.from([t.length]), Buffer.from(t)])))
  return Buffer.concat([
    header,
    record(service, 12, instance),
    record(instance, 33, srvData),
    record(instance, 16, txt),
    record(host, 1, Buffer.from([192, 168, 1, 40]))
  ])
}

test('a Home is read from an mDNS answer with compressed names', () => {
  const homes = homesFromRecords(parseRecords(response()))
  assert.deepEqual(homes, [{ host: 'geaos-1a2b.local', address: '192.168.1.40', port: 8080, board: 'esp32-s31-espressif-mosaico', target: 'esp32-riscv32', abi: 'bac0' }])
})

test('the query asks for the service PTR', () => {
  const q = buildQuery()
  assert.equal(q.readUInt16BE(4), 1)
  assert.ok(q.includes(Buffer.from('_geaos')))
})

test('garbage does not throw and yields nothing', () => {
  assert.deepEqual(homesFromRecords(parseRecords(Buffer.from([1, 2, 3]))), [])
})
