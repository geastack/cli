#!/usr/bin/env node
// On-device check that a failing app restarts the device into Home with the
// app named. Runs the crashcheck demo app (demos/apps/crashcheck) once per
// failure mode -- a crash while it starts, during a frame and while it exits,
// and a loop that never yields -- then reads the error Home shows
// (GEADEV APPS ERROR), and finally runs it once more with no failure to check
// it still launches and exits cleanly.
//
//   node cli/scripts/geaos-crash-check.mjs --board <alias> [--modes start,frame,exit,hang]
//        [--mode-path /nand/crashcheck.mode]   (/apps/... on boards whose apps live in flash)
//
// The board's task watchdog decides how long a hang takes to catch (20 s on
// the demo boards).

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
  console.error('usage: geaos-crash-check.mjs --board <alias> [--modes start,frame,exit,hang]')
  process.exit(2)
}
const modes = opt('modes', 'start,frame,exit,hang').split(',').filter(Boolean)
const modePath = opt('mode-path', '/nand/crashcheck.mode')
const here = path.dirname(fileURLToPath(import.meta.url))
const gea = path.join(here, '..', 'bin', 'gea.mjs')
const modeFiles = path.join(here, '..', '..', 'demos', 'apps', 'crashcheck', 'modes')
const id = 'crashcheck'
const expectedText = { start: 'crashed', frame: 'crashed', exit: 'crashed', hang: 'stopped responding' }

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
// MEM, tolerating the board being away while it restarts.
async function waitForApp(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = '?'
  while (Date.now() < deadline) {
    try {
      const m = fields(await devctl('mem'))
      last = m.app
      if (predicate(m)) return m
    } catch {
      last = '(not answering)'
    }
    await sleep(1000)
  }
  throw new Error(`timed out (last app=${last})`)
}
const errorText = async () => (await devctl('apps', 'error')).replace(/^.*?text=/s, '').trim()
const setMode = (mode) => devctl('push', path.join(modeFiles, mode), modePath)

let failures = 0
const check = (ok, what) => {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
}

const bootCount = async () => fields(await devctl('mem')).uptime_ms ?? 0

// A board flashed a moment ago may still be starting: wait until it answers.
await waitForApp(() => true, 60000)
if (fields(await devctl('mem')).app !== 'home') {
  await devctl('back')
  await waitForApp((m) => m.app === 'home', 20000)
}

for (const mode of modes) {
  await setMode(mode)
  const uptimeBefore = await bootCount()
  await devctl('apps', 'launch', id)
  if (mode === 'exit') {
    await waitForApp((m) => m.app === id, 20000)
    await sleep(1500)
    await devctl('back')
  }
  // The device restarts: wait for it to go away and come back to Home.
  const timeout = mode === 'hang' ? 90000 : 45000
  let restarted = false
  try {
    await waitForApp((m) => m.app === 'home' && m.uptime_ms !== undefined && m.uptime_ms < uptimeBefore, timeout)
    restarted = true
  } catch (error) {
    console.log(`     ${mode}: ${error.message}`)
  }
  check(restarted, `${mode}: the device restarted into Home`)
  const text = restarted ? await errorText() : ''
  // Home may add where it crashed: "... and was closed (pc program+0x..., ...)".
  const expected = `${id} ${expectedText[mode]} and was closed`
  check(text === expected || text.startsWith(`${expected} (`), `${mode}: Home says "${text}"`)
}

// The same app with nothing wrong: launches, runs and exits.
await setMode('none')
await devctl('apps', 'launch', id)
let launched = false
try {
  await waitForApp((m) => m.app === id, 20000)
  launched = true
} catch {}
check(launched, 'none: the app launched')
await sleep(1500)
await devctl('back')
let back = false
try {
  await waitForApp((m) => m.app === 'home', 20000)
  back = true
} catch {}
check(back, 'none: the app exited back to Home')
console.log(failures ? `FAIL: ${failures} check(s)` : 'PASS')
process.exit(failures ? 1 : 0)
