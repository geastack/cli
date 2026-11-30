#!/usr/bin/env node
// On-device check that Home takes back everything an app leaks. Runs the
// leakcheck demo app (demos/apps/leakcheck), which on start leaks one of each
// resource kind -- heap blocks in every region, many small allocations, a
// periodic esp_timer, an auto-reload FreeRTOS timer, a spinning task, a queue,
// a mutex, an open file and an open directory -- then returns to Home and
// reads what the loader reclaimed (GEADEV APPS RELEASED) and the memory.
//
//   node cli/scripts/geaos-leak-check.mjs --board <alias> [--cycles 3]
//        [--internal-tolerance 1024] [--psram-tolerance 16384]
//
// Exits non-zero if a resource kind was not reclaimed or memory did not come
// back to where it was before the first launch.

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
  console.error('usage: geaos-leak-check.mjs --board <alias> [--cycles N]')
  process.exit(2)
}
const cycles = Number(opt('cycles', 3))
const tolerance = { internal: Number(opt('internal-tolerance', 1024)), psram: Number(opt('psram-tolerance', 16384)) }
const gea = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gea.mjs')
const id = 'leakcheck'

const devctl = (...verb) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [gea, 'devctl', '--board', board, ...verb], { timeout: 60000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`devctl ${verb.join(' ')}: ${(stderr || stdout || error.message).trim()}`))
      else resolve(stdout.trim())
    })
  })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const fields = (text) => {
  const out = {}
  for (const [, key, value] of text.matchAll(/(\w+)=(\S*)/g)) out[key] = /^\d+$/.test(value) ? Number(value) : value
  return out
}
const mem = async () => fields(await devctl('mem'))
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

// What leakcheck leaks, at the least (the runtime may add blocks of its own).
const expected = {
  tasks: 1,
  esp_timers: 1,
  rtos_timers: 1,
  queues: 1,
  files: 2,
  blocks: 504,
  block_bytes: (48 + 256 + 8 + 96) * 1024
}

let failures = 0
const check = (ok, what) => {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
}

if ((await mem()).app !== 'home') {
  await devctl('back')
  await waitFor((m) => m.app === 'home', 20000)
}
await sleep(1500)
const before = await mem()
console.log(`home before: internal_free=${before.internal_free} internal_largest=${before.internal_largest} psram_free=${before.psram_free} psram_largest=${before.psram_largest}`)

for (let cycle = 1; cycle <= cycles; cycle++) {
  const previous = fields(await devctl('apps', 'released')).releases ?? 0
  await devctl('apps', 'launch', id)
  await waitFor((m) => m.app === id, 20000)
  await sleep(2500)  // leaks on start; let its timers and task run
  await devctl('back')
  await waitFor((m) => m.app !== id, 20000)
  await sleep(1500)
  const r = fields(await devctl('apps', 'released'))
  console.log(`cycle ${cycle}: ${Object.entries(r).filter(([k]) => k !== 'OK').map(([k, v]) => `${k}=${v}`).join(' ')}`)
  check(r.releases === previous + 1, `cycle ${cycle}: the program was released`)
  for (const [key, least] of Object.entries(expected)) check((r[key] ?? 0) >= least, `cycle ${cycle}: ${key} ${r[key]} >= ${least}`)
  check(r.overflowed === 0, `cycle ${cycle}: the heap record did not overflow`)
}

const after = await mem()
console.log(`home after:  internal_free=${after.internal_free} internal_largest=${after.internal_largest} psram_free=${after.psram_free} psram_largest=${after.psram_largest}`)
check(after.internal_free >= before.internal_free - tolerance.internal, `internal free back (${after.internal_free - before.internal_free} bytes)`)
check(after.psram_free >= before.psram_free - tolerance.psram, `PSRAM free back (${after.psram_free - before.psram_free} bytes)`)
check(after.psram_largest >= before.psram_largest - tolerance.psram, `PSRAM largest block back (${after.psram_largest - before.psram_largest} bytes)`)
console.log(failures ? `FAIL: ${failures} check(s)` : 'PASS')
process.exit(failures ? 1 : 0)
