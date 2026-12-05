#!/usr/bin/env node
// On-device fault checks for remote install (GeaOS platform plan, M8), over the
// routes Home serves on port 8080 (@geastack/geaos hosts/esp32/geapp_http.cpp):
//
//   too large       a package bigger than the volume's free space is refused
//                   (507) before its body is taken
//   dropped         the connection dies halfway: nothing is left behind and the
//                   next install works
//   two at once     a second upload while one is in flight is refused (409) or
//                   waits its turn; either way both end whole
//   tampered        one flipped byte: refused, nothing left behind, the
//                   installed app untouched
//   foreign         a package built for another board: refused
//   running         installing the app that is running is refused, the running
//                   copy keeps going, and the install works from Home
//
// "Nothing left behind" is read from the install volume's free bytes, which
// must come back to where they were.
//
//   node cli/scripts/geaos-install-check.mjs --board <alias> --package <app.geapp>
//        [--foreign <other-board.geapp>] [--host <ip>]
//
// The package must be an app that can be installed on the board (it ends up
// installed). Home is found by mDNS unless --host is given.

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readGeapp } from '../src/geapp-package.mjs'
import { discoverHomes } from '../src/geaos/discover.mjs'
import { homeUrl, kHomePort } from '../src/geaos/remote-install.mjs'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const board = opt('board')
const packageFile = opt('package')
if (!board || !packageFile) {
  console.error('usage: geaos-install-check.mjs --board <alias> --package <app.geapp> [--foreign <file>] [--host <ip>]')
  process.exit(2)
}
const foreignFile = opt('foreign')
const pkg = readFileSync(packageFile)
const appId = JSON.parse(manifestOf(pkg)).id
const gea = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gea.mjs')
// FAT frees and allocates whole clusters, and Home may touch its own files
// between two reads: a leftover package would be hundreds of KB.
const freeTolerance = 64 * 1024

let failures = 0
function check(ok, label) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function manifestOf(buffer) {
  const entry = readGeapp(buffer).find((e) => e.name === 'manifest.json')
  if (!entry) throw new Error(`${packageFile} has no manifest.json`)
  return entry.data.toString('utf8')
}

function devctl(...verb) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [gea, 'devctl', '--board', board, ...verb], { timeout: 60000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`devctl ${verb.join(' ')}: ${(stderr || stdout || error.message).trim()}`))
      else resolve(stdout.trim())
    })
  })
}

async function runningApp() {
  const pong = await devctl('ping')
  return /app=(\S+)/.exec(pong)?.[1] || ''
}

async function waitForApp(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if ((await runningApp()) === id) return true
    } catch {}
    await sleep(500)
  }
  return false
}

let host = opt('host')
if (!host) {
  const homes = await discoverHomes({ timeoutMs: 4000 })
  if (homes.length !== 1) {
    console.error(`found ${homes.length} Homes by mDNS; pass --host <ip>`)
    process.exit(2)
  }
  host = homes[0].address.replace(/:\d+$/, '')
}
const [hostname] = host.split(':')

async function getJson(route) {
  const response = await fetch(homeUrl(host, route))
  return response.json()
}

async function installVolume() {
  const list = await getJson('/apps')
  const volume = list.volumes.find((v) => v.install)
  return { list, volume, free: volume?.freeBytes }
}

async function waitIdle(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if (!(await getJson('/apps/install/status')).busy) return true
    } catch {}
    await sleep(500)
  }
  return false
}

// A hand-driven upload: headers declaring `declared` bytes, then whatever the
// caller sends. Resolves the HTTP status (and body) once Home answers.
function rawUpload(declared) {
  const socket = net.connect({ host: hostname, port: kHomePort })
  socket.setNoDelay(true)
  let text = ''
  // Settles on a complete response (head plus Content-Length bytes), or on
  // close: Home keeps the connection open after answering.
  const answered = new Promise((resolve) => {
    const settle = () => {
      const status = Number(/^HTTP\/1\.\d (\d+)/.exec(text)?.[1] || 0)
      resolve({ status, body: text.slice(text.indexOf('\r\n\r\n') + 4) })
    }
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1')
      const end = text.indexOf('\r\n\r\n')
      if (end < 0) return
      const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(text.slice(0, end))?.[1] ?? -1)
      if (length >= 0 && text.length - end - 4 >= length) settle()
    })
    socket.on('close', settle)
    socket.on('error', settle)
  })
  socket.write(
    `POST /apps/install HTTP/1.1\r\nHost: ${hostname}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${declared}\r\nConnection: close\r\n\r\n`,
  )
  const send = (bytes) => new Promise((resolve) => socket.write(bytes, resolve))
  return { socket, send, answered }
}

async function postWhole(bytes) {
  const response = await fetch(homeUrl(host, '/apps/install'), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes,
  })
  return { status: response.status, body: await response.text() }
}

async function backHome() {
  await devctl('back').catch(() => {})
  return waitForApp('home', 20000)
}

console.log(`Home at ${host}; package ${appId} (${pkg.length} bytes)`)
check(await backHome(), 'Home is in front')
{
  const first = await postWhole(pkg)
  check(first.status === 200, `${appId} installs (starting point: ${first.status} ${first.body.trim()})`)
  if (first.status !== 200) {
    console.log('FAIL: every later check needs this package installed')
    process.exit(1)
  }
}
const start = await installVolume()
check(start.free !== undefined, `Home reports free bytes on ${start.volume?.id} (${start.free})`)
const freeBack = async () => {
  await waitIdle()
  const now = await installVolume()
  return { ok: Math.abs(now.free - start.free) <= freeTolerance, now }
}

// too large
{
  // Home's HTTP server runs the route once body bytes arrive, as they do
  // from any real client.
  const upload = rawUpload(start.free + 8 * 1024 * 1024)
  await upload.send(pkg.subarray(0, 4096))
  const answer = await Promise.race([upload.answered, sleep(15000).then(() => ({ status: 0, body: 'no answer in 15 s' }))])
  upload.socket.destroy()
  check(answer.status === 507, `too large: refused before the body (${answer.status} ${answer.body.trim()})`)
  check((await freeBack()).ok, 'too large: free space unchanged')
}

// dropped connection
{
  const upload = rawUpload(pkg.length)
  await upload.send(pkg.subarray(0, pkg.length >> 1))
  await sleep(1500)
  upload.socket.destroy()
  check(await waitIdle(), 'dropped: Home is idle again')
  const { ok, now } = await freeBack()
  check(ok, `dropped: the half upload is gone (free ${start.free} -> ${now.free})`)
  check(now.list.broken.length === 0, 'dropped: no broken apps listed')
  check(now.list.apps.some((a) => a.id === appId), `dropped: ${appId} still installed`)
}

// two at once
{
  const first = rawUpload(pkg.length)
  await first.send(pkg.subarray(0, pkg.length >> 2))
  await sleep(500)
  const second = postWhole(pkg)
  await sleep(1500)
  await first.send(pkg.subarray(pkg.length >> 2))
  const [a, b] = await Promise.all([first.answered, second])
  check(a.status === 200, `two at once: the first upload installs (${a.status})`)
  check(b.status === 409 || b.status === 200, `two at once: the second is refused or waits its turn (${b.status} ${b.body.trim()})`)
  const { ok, now } = await freeBack()
  check(ok, 'two at once: free space back to one copy')
  check(now.list.broken.length === 0 && now.list.apps.filter((x) => x.id === appId).length === 1, `two at once: one whole ${appId}`)
}

// tampered
{
  const tampered = Buffer.from(pkg)
  tampered[tampered.length >> 1] ^= 0xff
  const answer = await postWhole(tampered)
  check(answer.status >= 400 && answer.status < 500, `tampered: refused (${answer.status} ${answer.body.trim()})`)
  const { ok, now } = await freeBack()
  check(ok, 'tampered: nothing left behind')
  check(now.list.apps.some((a) => a.id === appId), `tampered: ${appId} still installed`)
}

// foreign
if (foreignFile) {
  const answer = await postWhole(readFileSync(foreignFile))
  check(answer.status === 422, `foreign: refused (${answer.status} ${answer.body.trim()})`)
  check((await freeBack()).ok, 'foreign: nothing left behind')
}

// install over the running app: refused while it runs, installed once it stops
{
  await devctl('apps', 'launch', appId)
  check(await waitForApp(appId, 20000), `running: ${appId} launched`)
  const answer = await postWhole(pkg)
  check(answer.status === 422 && /is running/.test(answer.body), `running: reinstall refused while it runs (${answer.status} ${answer.body.trim()})`)
  await sleep(1000)
  check((await runningApp()) === appId, `running: ${appId} kept running`)
  check((await freeBack()).ok, 'running: nothing left behind')
  check(await backHome(), 'running: back to Home')
  check((await postWhole(pkg)).status === 200, 'running: reinstall accepted from Home')
  await devctl('apps', 'launch', appId)
  check(await waitForApp(appId, 20000), `running: the new ${appId} launches`)
  check(await backHome(), 'running: back to Home again')
}

const end = await installVolume()
check(end.list.broken.length === 0, 'end: no broken apps')
check(Math.abs(end.free - start.free) <= freeTolerance, `end: free space where it started (${start.free} -> ${end.free})`)
console.log(failures ? `FAIL: ${failures} check(s)` : 'PASS')
process.exit(failures ? 1 : 0)
