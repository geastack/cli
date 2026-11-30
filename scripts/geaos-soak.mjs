#!/usr/bin/env node
// On-device soak of the GeaOS app lifecycle: launch each installed app, let it
// run, go back to Home, and read the memory after every return. A host that
// leaks on unload shows a downward trend in free or largest-block memory; one
// that crashes shows the board missing from the console or Home's error.
//
//   node cli/scripts/geaos-soak.mjs --board <alias> [--apps a,b,c] [--cycles 100]
//        [--dwell 3000] [--internal-tolerance 512] [--psram-tolerance 16384]
//
// --apps defaults to every installed app. The first two cycles are warm-up
// (first-use allocations: fonts, caches, the volume monitor's task); the
// baseline is the memory after them, and the result is the drift from that
// baseline to the last cycle, per app. Exits non-zero on a failed launch, a
// launch that never reached the app, or drift beyond the tolerances.

import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const board = opt('board')
if (!board) {
  console.error('usage: geaos-soak.mjs --board <alias> [--apps a,b] [--cycles N] [--dwell ms]')
  process.exit(2)
}
const cycles = Number(opt('cycles', 100))
const dwellMs = Number(opt('dwell', 3000))
const warmup = Math.min(2, Math.max(0, cycles - 1))
const tolerance = { internal: Number(opt('internal-tolerance', 512)), psram: Number(opt('psram-tolerance', 16384)) }
const gea = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gea.mjs')

function devctl(...verb) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [gea, 'devctl', '--board', board, ...verb], { timeout: 60000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`devctl ${verb.join(' ')}: ${(stderr || stdout || error.message).trim()}`))
      else resolve(stdout.trim())
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseMem(text) {
  const out = {}
  for (const [, key, value] of text.matchAll(/(\w+)=(\S*)/g)) out[key] = /^\d+$/.test(value) ? Number(value) : value
  return out
}

async function mem() {
  return parseMem(await devctl('mem'))
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await mem()
    if (predicate(last)) return last
    await sleep(500)
  }
  throw new Error(`timed out (last app=${last?.app ?? '?'})`)
}

async function installedApps() {
  const text = await devctl('apps', 'list')
  return [...text.matchAll(/APPS APP id=(\S+)/g)].map((m) => m[1])
}

const apps = (opt('apps') || '').split(',').filter(Boolean)
if (!apps.length) apps.push(...(await installedApps()))
if (!apps.length) {
  console.error('no installed apps on the board')
  process.exit(1)
}
console.log(`soak: ${apps.join(', ')} x ${cycles} cycles, ${dwellMs} ms each`)

const fields = ['internal_free', 'internal_largest', 'psram_free', 'psram_largest']
const baseline = {}
const last = {}
const lowest = {}
let failures = 0

for (let cycle = 1; cycle <= cycles; cycle++) {
  for (const id of apps) {
    try {
      await devctl('apps', 'launch', id)
      await waitFor((m) => m.app === id, 20000)
      await sleep(dwellMs)
      await devctl('back')
      await waitFor((m) => m.app !== id, 20000)
      await sleep(1500)  // the program's memory is released after the switch
      const m = await mem()
      last[id] = m
      if (cycle === warmup + 1 || (warmup === 0 && cycle === 1)) baseline[id] = m
      lowest[id] ??= { ...m }
      for (const f of fields) lowest[id][f] = Math.min(lowest[id][f], m[f])
    } catch (error) {
      failures++
      console.log(`cycle ${cycle} ${id}: FAIL ${error.message}`)
      try { await devctl('back') } catch {}
      await sleep(2000)
    }
  }
  if (cycle % 10 === 0 || cycle === cycles) {
    const row = apps.map((id) => (last[id] ? `${id} int=${last[id].internal_free} ps=${last[id].psram_free}` : `${id} -`)).join('  ')
    console.log(`cycle ${cycle}: ${row}`)
  }
}

let drifted = false
for (const id of apps) {
  if (!baseline[id] || !last[id]) continue
  const d = Object.fromEntries(fields.map((f) => [f, last[id][f] - baseline[id][f]]))
  const bad = d.internal_free < -tolerance.internal || d.internal_largest < -tolerance.internal ||
    d.psram_free < -tolerance.psram || d.psram_largest < -tolerance.psram
  if (bad) drifted = true
  console.log(`${bad ? 'DRIFT' : 'ok   '} ${id}: ${fields.map((f) => `${f} ${d[f] >= 0 ? '+' : ''}${d[f]}`).join(', ')}`)
}
const home = await mem()
console.log(`home after soak: internal_free=${home.internal_free} internal_largest=${home.internal_largest} psram_free=${home.psram_free} psram_largest=${home.psram_largest}`)
if (failures || drifted) {
  console.log(`FAIL: ${failures} failed cycle(s)${drifted ? ', memory drift beyond tolerance' : ''}`)
  process.exit(1)
}
console.log('PASS')
