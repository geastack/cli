#!/usr/bin/env node
// On-device checks of the program loader's refusals (GeaOS platform plan, M4),
// with hand-damaged copies of a built app. Each copy is installed unsigned
// over Wi-Fi and launched over USB:
//
//   missing symbol      an import the firmware does not export: the launch is
//                       refused ("unresolved symbol"), Home stays in front
//   unknown relocation  a relocation type the loader does not know: refused
//   at the limit        a program file exactly the largest the board runs:
//                       installs and runs
//   over the limit      one byte more: refused at install
//   memory over limit   a small file whose segments need more memory than the
//                       limit: refused at launch by the loader itself
//
// The real package is installed again at the end.
//
//   node cli/scripts/geaos-loader-check.mjs --board <alias> --package <app.geapp> [--host <ip>]
//   node cli/scripts/geaos-loader-check.mjs --board <alias> --package <app.geapp> --usb [--max-program-bytes N]
//
// The package must be a RISC-V or Xtensa app for the board. Home must be on
// Wi-Fi (found by mDNS unless --host is given), or, with --usb, the copies
// are pushed over the board's console and committed with GEADEV APPS INSTALL
// (for boards without Wi-Fi). Over USB the board does not report its program
// limit: --max-program-bytes gives it (default 4 MiB, Home's default).

import { execFile } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readGeapp, writeGeapp } from '../src/geapp-package.mjs'
import { parseInstallVolume } from '../src/esp32/geapp.mjs'
import { discoverHomes } from '../src/geaos/discover.mjs'
import { homeUrl } from '../src/geaos/remote-install.mjs'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const board = opt('board')
const packageFile = opt('package')
const usb = args.includes('--usb')
if (!board || !packageFile) {
  console.error('usage: geaos-loader-check.mjs --board <alias> --package <app.geapp> [--host <ip> | --usb [--max-program-bytes N]]')
  process.exit(2)
}
const gea = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gea.mjs')
const original = readFileSync(packageFile)
const entries = readGeapp(original).filter((entry) => entry.name !== 'signature.json')
const manifest = JSON.parse(entries.find((entry) => entry.name === 'manifest.json').data.toString('utf8'))
const programEntry = entries.find((entry) => entry.name.startsWith('program/'))
if (!programEntry) throw new Error(`${packageFile} has no program`)

let failures = 0
function check(ok, label) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function devctl(...verb) {
  return new Promise((resolve) => {
    // A push over a UART bridge moves about 40 KB/s: a program at the limit
    // takes minutes.
    const timeout = verb[0] === 'push' ? 900000 : 60000
    execFile(process.execPath, [gea, 'devctl', '--board', board, ...verb], { timeout }, (error, stdout, stderr) => {
      resolve({ ok: !error, text: `${stdout}${stderr}`.trim() })
    })
  })
}

async function runningApp() {
  return /app=(\S+)/.exec((await devctl('ping')).text)?.[1] || ''
}

async function waitForApp(id, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await runningApp()) === id) return true
    await sleep(500)
  }
  return false
}

let host = opt('host')
if (!host && !usb) {
  const homes = await discoverHomes({ timeoutMs: 4000 })
  if (homes.length !== 1) {
    console.error(`found ${homes.length} Homes by mDNS; pass --host <ip>`)
    process.exit(2)
  }
  host = homes[0].address.replace(/:\d+$/, '')
}

// Over USB: the copy is written next to the package (the build output), then
// pushed and committed like `gea app install` does.
const usbVolume = usb ? parseInstallVolume((await devctl('apps', 'volumes')).text) : null
if (usb && !usbVolume) {
  console.error(`${board} reports no app volume`)
  process.exit(2)
}
const usbCopy = path.join(path.dirname(path.resolve(packageFile)), `${manifest.id}.loader-check.geapp`)
async function installBytes(bytes) {
  if (!usb) {
    const response = await fetch(homeUrl(host, '/apps/install'), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes })
    return { status: response.status, body: (await response.text()).trim() }
  }
  writeFileSync(usbCopy, bytes)
  try {
    const staged = `${usbVolume.root.replace(/\/$/, '')}/apps/.${manifest.id}.upload`
    const pushed = await devctl('push', usbCopy, staged)
    if (!pushed.ok) return { status: 500, body: pushed.text.split('\n').find((line) => /ERR|rror/.test(line)) || pushed.text }
    const committed = await devctl('apps', 'install', staged)
    // The same refusals the HTTP install answers with 422.
    return { status: committed.ok && !/ERR/.test(committed.text) ? 200 : 422, body: committed.text }
  } finally {
    rmSync(usbCopy, { force: true })
  }
}

async function install(program) {
  return installBytes(writeGeapp(entries.map((entry) => [entry.name, entry === programEntry ? program : entry.data])))
}

// --- ELF32 (little-endian) --------------------------------------------------

function sections(elf) {
  const shoff = elf.readUInt32LE(0x20)
  const shentsize = elf.readUInt16LE(0x2e)
  const shnum = elf.readUInt16LE(0x30)
  const list = []
  for (let i = 0; i < shnum; i++) {
    const at = shoff + i * shentsize
    list.push({ type: elf.readUInt32LE(at + 4), offset: elf.readUInt32LE(at + 16), size: elf.readUInt32LE(at + 20), link: elf.readUInt32LE(at + 24) })
  }
  return list
}

const SHT_RELA = 4
const SHT_DYNSYM = 11

// The program with the name of one imported (undefined, non-weak) symbol
// changed, so the firmware exports nothing by that name.
function withMissingSymbol(elf) {
  const out = Buffer.from(elf)
  const list = sections(out)
  const dynsym = list.find((section) => section.type === SHT_DYNSYM)
  const dynstr = list[dynsym.link]
  for (let at = dynsym.offset + 16; at < dynsym.offset + dynsym.size; at += 16) {
    const name = out.readUInt32LE(at)
    const info = out[at + 12]
    const shndx = out.readUInt16LE(at + 14)
    if (shndx !== 0 || info >> 4 !== 1 || name === 0) continue  // undefined and global
    const start = dynstr.offset + name
    const end = out.indexOf(0, start)
    const text = out.toString('latin1', start, end)
    if (!/^[A-Za-z_]/.test(text) || text.length < 4) continue
    out[start] = text[0] === 'Q' ? 0x5a : 0x51  // first letter -> Q (or Z)
    return { program: out, name: out.toString('latin1', start, end) }
  }
  throw new Error('no imported symbol to rename')
}

// The program with its first relocation's type set to one no loader knows.
function withUnknownRelocation(elf) {
  const out = Buffer.from(elf)
  const rela = sections(out).find((section) => section.type === SHT_RELA && section.size >= 12)
  out[rela.offset + 4] = 200
  return out
}

// The program padded with zeros after its last byte: the loader reads only
// its segments, so it still runs.
function padded(elf, size) {
  return Buffer.concat([elf, Buffer.alloc(size - elf.length)])
}

// The program with its last PT_LOAD segment's memory size grown past `limit`.
function withHugeSegment(elf, limit) {
  const out = Buffer.from(elf)
  const phoff = out.readUInt32LE(0x1c)
  const phentsize = out.readUInt16LE(0x2a)
  const phnum = out.readUInt16LE(0x2c)
  let last = -1
  for (let i = 0; i < phnum; i++) if (out.readUInt32LE(phoff + i * phentsize) === 1) last = i
  const at = phoff + last * phentsize
  out.writeUInt32LE(limit + 64 * 1024, at + 20)  // p_memsz
  return out
}

// --- checks -----------------------------------------------------------------

const list = usb ? { maxProgramBytes: Number(opt('max-program-bytes', 4 * 1024 * 1024)) } : await (await fetch(homeUrl(host, '/apps'))).json()
console.log(`Home ${usb ? 'over USB' : `at ${host}`}; ${manifest.id}, program ${programEntry.data.length} bytes`)
await devctl('back')
check(await waitForApp('home'), 'Home is in front')

async function refusedAtLaunch(label, program, pattern) {
  const installed = await install(program)
  check(installed.status === 200, `${label}: installs (${installed.status} ${installed.body})`)
  const launch = await devctl('apps', 'launch', manifest.id)
  await sleep(3000)
  const error = (await devctl('apps', 'error')).text
  const refused = !launch.ok || pattern.test(launch.text) || pattern.test(error)
  const reason = /text=(.*)$/m.exec(error)?.[1] || launch.text
  check(refused, `${label}: refused at launch (${reason.slice(0, 160)})`)
  check((await runningApp()) === 'home', `${label}: Home stays in front`)
}

{
  const { program, name } = withMissingSymbol(programEntry.data)
  await refusedAtLaunch(`missing symbol ${name}`, program, /unresolved symbol/)
}
await refusedAtLaunch('unknown relocation', withUnknownRelocation(programEntry.data), /unsupported relocation type 200/)

// The largest program the board runs: Home's limit, read from what it
// reports, else the default.
const maxProgramBytes = list.maxProgramBytes || 4 * 1024 * 1024
{
  const atLimit = await install(padded(programEntry.data, maxProgramBytes))
  check(atLimit.status === 200, `at the limit (${maxProgramBytes} bytes): installs (${atLimit.status} ${atLimit.body})`)
  await devctl('apps', 'launch', manifest.id)
  check(await waitForApp(manifest.id), 'at the limit: runs')
  await devctl('back')
  check(await waitForApp('home'), 'at the limit: back to Home')

  const over = await install(padded(programEntry.data, maxProgramBytes + 1))
  check(over.status === 422 && /runs apps up to/.test(over.body), `one byte over: refused at install (${over.status} ${over.body})`)
}
await refusedAtLaunch('memory over the limit', withHugeSegment(programEntry.data, maxProgramBytes), /runs apps up to/)

const restored = await installBytes(original)
check(restored.status === 200, `${manifest.id} reinstalled as built (${restored.status})`)
await devctl('apps', 'launch', manifest.id)
check(await waitForApp(manifest.id), `${manifest.id} runs again`)
await devctl('back')
console.log(failures ? `FAIL: ${failures} check(s)` : 'PASS')
process.exit(failures ? 1 : 0)
