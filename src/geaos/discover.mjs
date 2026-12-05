// Finds GeaOS Homes on the local network: a one-shot mDNS query for
// _geaos._tcp.local (what @geastack/geaos hosts/esp32/geapp_http.cpp advertises).
// Each answer gives a host name, an address, the port and TXT board/target/abi.
import dgram from 'node:dgram'

const MDNS_ADDRESS = '224.0.0.251'
const MDNS_PORT = 5353
export const SERVICE = '_geaos._tcp.local'

const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 }

function encodeName(name) {
  const parts = name.split('.').filter(Boolean)
  return Buffer.concat([...parts.map((part) => Buffer.concat([Buffer.from([Buffer.byteLength(part)]), Buffer.from(part)])), Buffer.from([0])])
}

export function buildQuery(name = SERVICE) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(1, 4)  // one question
  const question = Buffer.concat([encodeName(name), Buffer.from([0, TYPE.PTR, 0, 1])])
  return Buffer.concat([header, question])
}

function readName(buffer, offset, depth = 0) {
  const labels = []
  let at = offset
  let end = -1
  while (at < buffer.length) {
    const length = buffer[at]
    if (length === 0) {
      at += 1
      break
    }
    if ((length & 0xc0) === 0xc0) {
      if (depth > 8 || at + 1 >= buffer.length) throw new Error('bad name pointer')
      const pointer = ((length & 0x3f) << 8) | buffer[at + 1]
      if (end < 0) end = at + 2
      labels.push(readName(buffer, pointer, depth + 1).name)
      at = -1
      break
    }
    labels.push(buffer.subarray(at + 1, at + 1 + length).toString())
    at += 1 + length
  }
  return { name: labels.filter(Boolean).join('.'), next: end >= 0 ? end : at }
}

// Every record in a DNS message (answers and additionals).
export function parseRecords(buffer) {
  if (buffer.length < 12) return []
  const questions = buffer.readUInt16BE(4)
  const count = buffer.readUInt16BE(6) + buffer.readUInt16BE(8) + buffer.readUInt16BE(10)
  let at = 12
  for (let i = 0; i < questions; i++) at = readName(buffer, at).next + 4
  const records = []
  for (let i = 0; i < count && at < buffer.length; i++) {
    const { name, next } = readName(buffer, at)
    at = next
    if (at + 10 > buffer.length) break
    const type = buffer.readUInt16BE(at)
    const length = buffer.readUInt16BE(at + 8)
    const data = at + 10
    at = data + length
    if (at > buffer.length) break
    if (type === TYPE.PTR) records.push({ name, type: 'PTR', target: readName(buffer, data).name })
    else if (type === TYPE.SRV) records.push({ name, type: 'SRV', port: buffer.readUInt16BE(data + 4), target: readName(buffer, data + 6).name })
    else if (type === TYPE.A && length === 4) records.push({ name, type: 'A', address: [...buffer.subarray(data, data + 4)].join('.') })
    else if (type === TYPE.TXT) {
      const txt = {}
      for (let p = data; p < data + length;) {
        const n = buffer[p]
        const item = buffer.subarray(p + 1, p + 1 + n).toString()
        const eq = item.indexOf('=')
        if (eq > 0) txt[item.slice(0, eq)] = item.slice(eq + 1)
        p += 1 + n
      }
      records.push({ name, type: 'TXT', txt })
    }
  }
  return records
}

// Homes from a set of records: instance -> host -> address.
export function homesFromRecords(records) {
  const homes = new Map()
  for (const ptr of records.filter((r) => r.type === 'PTR' && r.name.toLowerCase() === SERVICE)) {
    const srv = records.find((r) => r.type === 'SRV' && r.name === ptr.target)
    const txt = records.find((r) => r.type === 'TXT' && r.name === ptr.target)?.txt || {}
    const a = srv && records.find((r) => r.type === 'A' && r.name === srv.target)
    if (!srv || !a) continue
    homes.set(`${a.address}:${srv.port}`, { host: srv.target, address: a.address, port: srv.port, board: txt.board || '', target: txt.target || '', abi: txt.abi || '' })
  }
  return [...homes.values()]
}

export function discoverHomes({ timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    const records = []
    const finish = () => {
      try {
        socket.close()
      } catch {}
      resolve(homesFromRecords(records))
    }
    socket.on('message', (message) => {
      try {
        records.push(...parseRecords(message))
      } catch {}
    })
    socket.on('error', finish)
    socket.bind(0, () => {
      const query = buildQuery()
      socket.send(query, MDNS_PORT, MDNS_ADDRESS)
      setTimeout(() => socket.send(query, MDNS_PORT, MDNS_ADDRESS), 700)
      setTimeout(finish, timeoutMs)
    })
  })
}
