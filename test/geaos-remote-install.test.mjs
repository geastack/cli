import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { homeUrl, remoteInstall, remoteList, remoteRemove, remoteRevocations } from '../src/geaos/remote-install.mjs'

// A stand-in for Home's routes (@geastack/geaos hosts/esp32/geapp_http.cpp).
async function fakeHome(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { host: `127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) }
}

function body(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

test('homeUrl adds Home\'s port only when none is given', () => {
  assert.equal(homeUrl('10.0.0.5', '/apps'), 'http://10.0.0.5:8080/apps')
  assert.equal(homeUrl('10.0.0.5:9000', '/apps'), 'http://10.0.0.5:9000/apps')
  assert.equal(homeUrl('http://board.local/', '/apps'), 'http://board.local/apps')
})

test('install posts the package bytes and the chosen volume', async () => {
  let seen
  const home = await fakeHome(async (req, res) => {
    seen = { method: req.method, url: req.url, bytes: await body(req) }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, id: 'ember', location: '/sdcard/apps/ember.geapp', volume: 'sd' }))
  })
  try {
    const result = await remoteInstall(home.host, Buffer.from('GEAPP-BYTES'), { volume: 'sd' })
    assert.equal(seen.method, 'POST')
    assert.equal(seen.url, '/apps/install?volume=sd')
    assert.equal(seen.bytes.toString(), 'GEAPP-BYTES')
    assert.equal(result.id, 'ember')
  } finally {
    await home.close()
  }
})

test('a refusal carries Home\'s reason', async () => {
  const home = await fakeHome(async (req, res) => {
    await body(req)
    res.statusCode = 422
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: false, error: 'Ember is running; return to Home first' }))
  })
  try {
    await assert.rejects(remoteInstall(home.host, Buffer.from('x')), /Ember is running; return to Home first/)
  } finally {
    await home.close()
  }
})

test('a dropped connection is reported, not mistaken for success', async () => {
  const home = await fakeHome((req) => req.socket.destroy())
  try {
    await assert.rejects(remoteInstall(home.host, Buffer.from('x')), /Cannot reach Home/)
  } finally {
    await home.close()
  }
})

test('list and remove use their routes', async () => {
  const calls = []
  const home = await fakeHome((req, res) => {
    calls.push(`${req.method} ${req.url}`)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.method === 'GET' ? { ok: true, apps: [{ id: 'neon', version: '1.0.0', volume: 'flash', name: 'Neon' }], broken: [] } : { ok: true, id: 'neon' }))
  })
  try {
    const listed = await remoteList(home.host)
    assert.equal(listed.apps[0].id, 'neon')
    await remoteRemove(home.host, 'neon')
    assert.deepEqual(calls, ['GET /apps', 'DELETE /apps/neon'])
    assert.throws(() => remoteRemove(home.host, '../etc'), /Not an app id/)
  } finally {
    await home.close()
  }
})

test('a revocation list is posted as JSON; a refusal carries Home\'s reason', async () => {
  let seen
  const home = await fakeHome(async (req, res) => {
    seen = { method: req.method, url: req.url, type: req.headers['content-type'], list: JSON.parse(await body(req)) }
    res.setHeader('content-type', 'application/json')
    if (seen.list.issued < 10) {
      res.statusCode = 422
      res.end(JSON.stringify({ ok: false, error: 'the revocation list is older than the one this device holds' }))
    } else {
      res.end(JSON.stringify({ ok: true, revoked: seen.list.revoked.length }))
    }
  })
  try {
    const list = { issued: 20, revoked: ['acme'], signature: 'c2ln' }
    assert.deepEqual(await remoteRevocations(home.host, list), { ok: true, revoked: 1 })
    assert.deepEqual(seen, { method: 'POST', url: '/trust/revocations', type: 'application/json', list })
    await assert.rejects(remoteRevocations(home.host, { ...list, issued: 5 }), /older than the one this device holds/)
  } finally {
    await home.close()
  }
})
