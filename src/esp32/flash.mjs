import { existsSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { selectionUsbSerial, usbSerialList, waitForSerialPort } from '../boards/usb.mjs'
import { CliError, ExitCode, fail } from '../errors.mjs'
import { quietSteps, runStep } from '../run.mjs'
import { esptoolCommand } from './idf-env.mjs'
import { buildFlashSettings, flashOffsetForBuildImage, loadPartitions, normalizeOtaSlot, partitionByName, readFlashPlan, sizeToBytes } from './partitions.mjs'
import { success, warn } from '../report.mjs'

// USB flashing through esptool, with the board addressed by its USB serial:
// a board re-enumerates after every reset, so the port is resolved again on
// every attempt rather than cached.

// esptool's RTS/DTR "hard reset" does not reliably launch the app on a board
// flashed through the chip's own USB-Serial-JTAG. The pin sequence that ends
// the reset is the same one that enters ROM download mode, so the chip can come
// up in the ROM's UartConnCheck loop instead of the app -- a silent console and
// a dark panel that look exactly like a bad image, on a board whose flash
// verified byte for byte. Triggering the RTC watchdog from the flasher stub
// resets the chip from the inside instead, where the strapping pins play no
// part. Only esptool 5 (ESP-IDF 6) offers it, and only these chips have the
// peripheral; everything else keeps the pin reset.
const usbSerialJtagChips = new Set(['esp32s3', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32c61', 'esp32h2', 'esp32p4'])

// An S31 flashed through its own USB port needs the S31_FLASH_AND_RESET
// wrapper. One whose USB connector is a USB-UART bridge (usbBridge: a CH343 on
// the Waveshare 4.3C) enters and leaves the ROM downloader on the strapping
// pins like any bridged board, and esptool's RTS reset boots the app.
function s31NativeUsb(selection) {
  return esptoolChip(selection) === 'esp32s31' && !selection?.usbBridge
}

function postFlashReset(idf, selection) {
  // The S31 is reset by the S31_FLASH_AND_RESET wrapper instead.
  if (s31NativeUsb(selection)) return 'no-reset'
  if (!usbSerialJtagChips.has(esptoolChip(selection))) return 'hard-reset'
  // Hyphenated: this branch only runs on esptool 5, where the underscore
  // spellings are deprecated.
  return Number(idf?.version?.major || 0) >= 6 ? 'watchdog-reset' : 'hard-reset'
}

export function flashOptions(env, { idf = null, selection = null, manualBoot = false, noReset = false, baud = '' } = {}) {
  const flashBaud = String(baud || env.GEA_ESP32_FLASH_BAUD || '921600')
  if (!/^[1-9]\d*$/.test(flashBaud)) fail(`--flash-baud must be a positive integer (got '${flashBaud}').`, ExitCode.usage)
  return {
    before: manualBoot ? 'no-reset' : 'default-reset',
    after: noReset ? 'no-reset' : postFlashReset(idf, selection),
    s31FullReset: !noReset && s31NativeUsb(selection),
    baud: flashBaud,
    retrySeconds: Number(env.GEA_ESP32_FLASH_RETRY_SECONDS ?? 300),
    manualBootGraceSeconds: Number(env.GEA_ESP32_MANUAL_BOOT_GRACE_SECONDS ?? 4)
  }
}

function esptoolChip(selection) {
  return selection?.esptoolChip || selection?.idfTarget || 'esp32s3'
}

function esptoolPrefix(selection, options) {
  return ['--chip', esptoolChip(selection), '--before', options.before, '--after', options.after, '-b', options.baud]
}

function writeFlashArgs(selection, options, pairs, buildDir = '', eraseAll = false) {
  const flash = buildFlashSettings(buildDir, selection.flashSize)
  return [...esptoolPrefix(selection, options), 'write-flash', ...(eraseAll ? ['--erase-all'] : []), '--flash-mode', flash.mode, '--flash-freq', flash.freq, '--flash-size', flash.size, ...pairs]
}

// esptool's ESP32-S31 reset (watchdog_reset, inherited from the C5) never
// clears LP_SYSTEM_REG_FORCE_DOWNLOAD_BOOT, so after a flash the chip boots
// straight back into the ROM downloader. This wrapper clears the flag and
// fires the watchdog in the same esptool session: closing the port first is
// itself a reset (the ROM's USB CDC turns the DTR drop into one), which would
// happen before the flag is cleared.
//
// Even so, a Mosaico V1.2 does not come back on USB after a ROM download
// session until the POWER button turns it off and on again -- Espressif hit
// the same with their BSP's auto-download and disabled it (esp-brookesia,
// ESP-Mosaico V1.2 notes). Normal installs go through the running app (GEADEV
// OTA); this path is for first flash and recovery, and ends with that ask.
const S31_FLASH_AND_RESET = `
import os, sys, time
import esptool
from esptool.cmds import detect_chip
port, before, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
esp = detect_chip(port, 115200, before)
esptool.main(argv, esp=esp)
LP_SYS_CTRL = 0x20700008       # LP_SYSTEM_REG_SYS_CTRL_REG
FORCE_DOWNLOAD_BOOT = 1 << 2
LP_WDT = 0x20801000            # DR_REG_LP_WDT_BASE
esp.write_reg(LP_SYS_CTRL, 0, FORCE_DOWNLOAD_BOOT)
esp.write_reg(LP_WDT + 0x18, 0x50D83AA1)                           # unlock
esp.write_reg(LP_WDT + 0x4, 2000)                                  # stage 0 timeout
# Stage 0 action 5, as esptool has it: with 4 (reset system and RTC) a DesKnob
# stays silent in the downloader.
esp.write_reg(LP_WDT + 0x0, (1 << 31) | (5 << 28) | (1 << 8) | 2)
esp.write_reg(LP_WDT + 0x18, 0)                                    # lock
print("Hard resetting with a watchdog...", flush=True)
time.sleep(0.5)
os._exit(0)  # never close the port: the DTR drop would reset the chip first
`

const S31_POWER_CYCLE = 'If the app does not start, turn the board off and on: a Mosaico does not come back from the ROM downloader by itself.'

function esptoolInvocation(idf, options, flashPort, args) {
  if (!options.s31FullReset) return esptoolCommand(idf, ['-p', flashPort, ...args])
  return { command: idf.python, args: ['-c', S31_FLASH_AND_RESET, flashPort, options.before, ...args] }
}

export async function runEsptoolOverUsb({ idf, selection, options, args, port = '', env, dryRun = false, verbose = false, logDir = os.tmpdir(), stdout = console.log, stderr = console.error }) {
  const startedAt = Date.now()
  let attempt = 1
  let status = 1
  for (;;) {
    let remaining = options.retrySeconds
    if (options.retrySeconds > 0) {
      remaining = options.retrySeconds - (Date.now() - startedAt) / 1000
      if (remaining <= 0) {
        throw new CliError('ERROR: Timed out waiting for USB flash connection.', ExitCode.deployFailed)
      }
    }
    const flashPort = dryRun
      ? port || `<usb serial ${usbSerialList(selection.usbSerials).join(' or ') || selection.usbSerial}>`
      : await waitForSerialPort({ port, serial: selectionUsbSerial(selection), timeoutSeconds: remaining, label: 'ESP32 USB flash port', log: stderr, env })
    if (options.before === 'no-reset') {
      stdout('Manual boot mode: hold BOOT/IO0, reset or power-cycle the board, then keep BOOT held until esptool connects.')
      stdout('Manual boot mode: esptool will not toggle reset before connecting.')
      if (options.manualBootGraceSeconds > 0 && !dryRun) {
        stdout(`Manual boot mode: waiting ${options.manualBootGraceSeconds}s before attempt ${attempt}...`)
        await new Promise((resolve) => setTimeout(resolve, options.manualBootGraceSeconds * 1000))
      }
    }
    const { command, args: fullArgs } = esptoolInvocation(idf, options, flashPort, args)
    // Retries append to one log; the summary reads the last attempt only.
    const logFile = path.join(logDir, 'gea-flash.log')
    const attemptLogOffset = attempt > 1 && existsSync(logFile) ? statSync(logFile).size : 0
    const step = await runStep(command, fullArgs, {
      cwd: selection.targetDir,
      env,
      dryRun,
      verbose,
      label: attempt === 1 ? `Flashing over USB on ${flashPort}` : `USB flash attempt ${attempt} on ${flashPort}`,
      logFile,
      appendLog: attempt > 1,
      // The S31's USB port disappears as the board resets, and esptool exits 1
      // from its teardown after a verified write. That is the expected end of a
      // flash, so it must not read as a red failure with an error dump.
      accept: () => flashCompleted(logFile, args, attemptLogOffset) ? 'the board left USB as it reset' : '',
      stdout,
      stderr
    })
    if (dryRun) return 0

    status = step.status
    if (status === 0) {
      if (step.quiet) stdout(flashSummary(logFile))
      if (options.s31FullReset) warn(stderr, S31_POWER_CYCLE)
      return 0
    }
    if (status === 130 || status === 143) throw new CliError('ERROR: USB flash interrupted.', ExitCode.deployFailed)
    // A completed write that only failed on esptool's own teardown is a
    // success: the images are on the board and it has been reset. Report it
    // as one, so the retry loop does not re-flash and re-reboot for minutes.
    if (step.accepted || flashCompleted(logFile, args, attemptLogOffset)) {
      // The spinner already said so; passthrough output showed esptool's error.
      if (!step.accepted) warn(stderr, `esptool exited ${status} after resetting the board; the flash itself completed.`)
      if (step.quiet) stdout(flashSummary(logFile))
      if (options.s31FullReset) warn(stderr, S31_POWER_CYCLE)
      return 0
    }
    if (options.retrySeconds > 0 && (Date.now() - startedAt) / 1000 >= options.retrySeconds) {
      throw new CliError(`ERROR: USB flash failed after ${attempt} attempt(s).`, ExitCode.deployFailed)
    }
    warn(stderr, `USB flash attempt ${attempt} failed with status ${status}; waiting for board and retrying...`)
    attempt += 1
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

// esptool also prints its reset banner from error cleanup after an incomplete
// write. Accept a teardown failure only when every requested image was written
// in full and verified during the last attempt, before the reset banner.
export function flashCompleted(logFile, args = [], logOffset = 0) {
  let text
  const expected = new Map()
  try {
    text = readFileSync(logFile).subarray(logOffset).toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n')
    const command = args.findIndex((arg) => arg === 'write-flash' || arg === 'write_flash')
    if (command < 0) return false
    for (let i = command + 1; i < args.length - 1; i += 1) {
      if (!/^(?:0x[\da-f]+|\d+)$/i.test(args[i])) continue
      expected.set(Number(args[i]), statSync(args[++i]).size)
    }
  } catch {
    return false
  }
  if (!expected.size) return false
  const attempts = text.split(/^(?=esptool v)/m)
  const lines = attempts.at(-1).split('\n')
  const verified = new Set()
  let pending = null
  for (const line of lines) {
    const writing = line.match(/^Writing .+ at (0x[\da-f]+)\.\.\./i)
    if (writing) {
      verified.delete(Number(writing[1]))
      pending = null
    }
    const wrote = line.match(/^Wrote (\d+) bytes .* at (0x[\da-f]+)\b/i)
    if (wrote) {
      const offset = Number(wrote[2])
      pending = expected.has(offset) && Number(wrote[1]) >= expected.get(offset) ? offset : null
    }
    if (/^Hash of data verified\.?$/.test(line) && pending !== null) {
      verified.add(pending)
      pending = null
    }
    if (/^Lost connection/.test(line)) {
      verified.clear()
      pending = null
    }
    if (/^(Hard resetting|Staying in bootloader|Resetting with a watchdog)/.test(line)) {
      return verified.size === expected.size
    }
  }
  return false
}

// esptool prints one "Wrote N bytes ... at 0x... in T seconds" line per
// image; those, plus the chip line, are the parts worth keeping.
function flashSummary(logFile) {
  // esptool redraws progress with carriage returns and cursor escapes, so
  // split on both line endings and drop the escapes before matching.
  const attempts = readFileSync(logFile, 'utf8').split(/^(?=esptool v)/m)
  const lines = attempts[attempts.length - 1].split(/\r?\n|\r/).map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''))
  const chip = lines.map((line) => line.match(/^Chip type:\s+(.+)$/)?.[1]).find(Boolean)
  const writes = lines.map((line) => line.match(/^Wrote (\d+) bytes .* at (0x[0-9a-f]+) in ([\d.]+) seconds/)).filter(Boolean)
  const total = writes.reduce((sum, match) => sum + Number(match[1]), 0)
  const seconds = writes.reduce((sum, match) => sum + Number(match[3]), 0)
  const parts = writes.map((match) => `${formatBytes(Number(match[1]))} at ${match[2]}`)
  return [chip ? `Connected to ${chip}` : '', `Wrote ${parts.join(', ')} (${formatBytes(total)} in ${seconds.toFixed(1)}s)`].filter(Boolean).join('\n')
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function requireImage(file, what) {
  if (!existsSync(file)) fail(`${what} not found: ${file}`, ExitCode.deployFailed)
  return file
}

function assertFits(image, slot, slotSize, what = 'App image') {
  const imageSize = statSync(image).size
  if (imageSize > slotSize) {
    fail(`${what} is ${imageSize} bytes but ${slot} only has ${slotSize} bytes.\nRegenerate a partition plan with fewer apps or larger slots.`, ExitCode.deployFailed)
  }
}

export function slotGeometry(selection, slot, buildDir = '') {
  const name = normalizeOtaSlot(slot)
  const partition = partitionByName(loadPartitions(selection.targetDir, buildDir), name)
  return { name, offset: partition.offset, size: sizeToBytes(partition.size) }
}

// The files the app declared for its data partitions -- a profile library, a
// preset image. IDF's own flash target writes these; esptool has to be told.
function payloadPairs(partitions, buildDir, stdout) {
  const payloads = readFlashPlan(buildDir).payloads
  const pairs = []
  for (const payload of payloads) {
    const partition = partitionByName(partitions, payload.name)
    const file = requireImage(payload.file, `Payload for partition '${payload.name}'`)
    assertFits(file, payload.name, sizeToBytes(partition.size), `Payload for '${payload.name}'`)
    pairs.push(partition.offset, file)
  }
  if (pairs.length) stdout(`Writing ${payloads.length} data partition payload(s): ${payloads.map((payload) => payload.name).join(', ')}.`)
  return pairs
}

// Bootloader + partition table + otadata + app in ota_0: a full provisioning
// of the board from one build directory.
export async function flashFirmware({ eraseAll = false, idf, selection, images, appImage = images.app, appLabel = 'prebuilt image', options, port, env, dryRun, verbose = false, stdout, stderr }) {
  const image = requireImage(appImage, 'App image')
  for (const required of [images.bootloader, images.partitionTable, images.otaData]) {
    if (!existsSync(required)) fail(`${required} was not found. Build the launcher once first.`, ExitCode.deployFailed)
  }
  const buildDir = images.buildDir
  const partitions = loadPartitions(selection.targetDir, buildDir)
  const app = partitionByName(partitions, 'ota_0')
  const otadata = partitionByName(partitions, 'otadata')
  assertFits(image, 'ota_0', sizeToBytes(app.size))
  stdout(`Flashing '${appLabel}' from ${image} to ota_0 (${app.offset}) over USB...`)
  stdout('Writing bootloader, partition table, default OTA boot metadata, and app image.')
  const pairs = [
    flashOffsetForBuildImage(buildDir, images.bootloader, '0x0'), images.bootloader,
    app.offset, image,
    flashOffsetForBuildImage(buildDir, images.partitionTable, '0x8000'), images.partitionTable,
    otadata.offset, images.otaData,
    ...payloadPairs(partitions, buildDir, stdout)
  ]
  if (!quietSteps(env, verbose)) stdout(`Flashing '${appLabel}' to ota_0 (${app.offset}) over USB with bootloader, partition table and OTA boot metadata.`)
  if (eraseAll) stdout('Erasing all internal flash before writing firmware.')
  await runEsptoolOverUsb({ idf, selection, options, args: writeFlashArgs(selection, options, pairs, buildDir, eraseAll), port, env, dryRun, verbose, logDir: buildDir, stdout, stderr })
  success(stdout, `Flashed '${appLabel}' in ota_0 and reset OTA boot metadata to ota_0.`)
}

// A vendor image contains its own bootloader, partition table and app offsets.
export async function flashMergedImage({ image, ...transport }) {
  requireImage(image, 'Merged flash image')
  const { selection, options, stdout } = transport
  const capacity = selection.flashSize ? sizeToBytes(selection.flashSize.replace(/[KMG]B$/i, (unit) => unit[0])) : 0
  if (capacity > 0) assertFits(image, 'flash', capacity, 'Merged flash image')
  const args = [...esptoolPrefix(selection, options), 'write-flash', '0x0', image]
  await runEsptoolOverUsb({ ...transport, args })
  success(stdout, `Flashed merged image at 0x0: ${image}`)
}

export async function flashImageSet({ idf, selection, images, slotImages, options, port, env, dryRun, stdout, stderr }) {
  for (const required of [images.bootloader, images.partitionTable, images.otaData]) {
    if (!existsSync(required)) fail(`${required} was not found. Build the launcher once first.`, ExitCode.deployFailed)
  }
  const buildDir = images.buildDir
  const partitions = loadPartitions(selection.targetDir, buildDir)
  const otadata = partitionByName(partitions, 'otadata')
  stdout(`Flashing ${slotImages.length} prebuilt app image(s) over USB...`)
  stdout('Writing bootloader, partition table, default OTA boot metadata, and app images.')
  const pairs = [
    flashOffsetForBuildImage(buildDir, images.bootloader, '0x0'), images.bootloader,
    flashOffsetForBuildImage(buildDir, images.partitionTable, '0x8000'), images.partitionTable,
    otadata.offset, images.otaData,
    ...payloadPairs(partitions, buildDir, stdout)
  ]
  for (const entry of slotImages) {
    const eq = entry.indexOf('=')
    if (eq <= 0 || eq === entry.length - 1) fail(`Invalid --slot-image value '${entry}'. Use --slot-image=ota_<n>=<bin>.`, ExitCode.usage)
    const slot = slotGeometry(selection, entry.slice(0, eq), buildDir)
    const image = requireImage(entry.slice(eq + 1), `App image for ${slot.name}`)
    assertFits(image, slot.name, slot.size)
    pairs.push(slot.offset, image)
  }
  stdout(`Flashing ${slotImages.length} prebuilt app image(s) over USB...`)
  stdout('Writing bootloader, partition table, default OTA boot metadata, and app images.')
  await runEsptoolOverUsb({ idf, selection, options, args: writeFlashArgs(selection, options, pairs, buildDir), port, env, dryRun, stdout, stderr })
  success(stdout, options.after === 'no-reset' ? 'Flashed app images. Device was not reset after flashing.' : 'Flashed app images. Device was reset after flashing.')
}

// App image only, into a chosen OTA slot; boot selection is untouched.
export async function stageImage({ idf, selection, image, slot, buildDir = '', appLabel = 'prebuilt image', options, port, env, dryRun, stdout, stderr }) {
  const geometry = slotGeometry(selection, slot, buildDir)
  requireImage(image, 'App image')
  assertFits(image, geometry.name, geometry.size)
  stdout(`Staging '${appLabel}' from ${image} to ${geometry.name} (${geometry.offset}) over USB...`)
  stdout('Writing app image only; bootloader, partition table, and otadata are unchanged.')
  await runEsptoolOverUsb({ idf, selection, options, args: writeFlashArgs(selection, options, [geometry.offset, image], buildDir), port, env, dryRun, stdout, stderr })
  success(stdout, `Staged '${appLabel}' in ${geometry.name}. Boot selection was not changed.`)
}

export async function restoreBootMetadata({ idf, selection, images, options, port, env, dryRun, stdout, stderr }) {
  if (!existsSync(images.otaData)) fail(`${images.otaData} was not found. Flash the launcher once first.`, ExitCode.deployFailed)
  const otadata = partitionByName(loadPartitions(selection.targetDir, images.buildDir), 'otadata')
  stdout(`Restoring OTA boot metadata at ${otadata.offset}...`)
  await runEsptoolOverUsb({ idf, selection, options, args: writeFlashArgs(selection, options, [otadata.offset, images.otaData], images.buildDir), port, env, dryRun, stdout, stderr })
  success(stdout, 'Launcher OTA boot metadata restored.')
}

export async function eraseSlot({ idf, selection, slot, buildDir = '', options, port, env, dryRun, stdout, stderr }) {
  const geometry = slotGeometry(selection, slot, buildDir)
  stdout(`Erasing ${geometry.name} (${geometry.offset}, ${geometry.size} bytes) over USB...`)
  await runEsptoolOverUsb({ idf, selection, options, args: [...esptoolPrefix(selection, options), 'erase-region', geometry.offset, String(geometry.size)], port, env, dryRun, stdout, stderr })
  success(stdout, `Erased ${geometry.name}.`)
}

export function postFlashRestartNote(selection, stderr) {
  if (selection.usbRestartAfterFlash !== 'manual') return
  stderr(`
  ┌──────────────────────────────────────────────────────────────────────────┐
  │  Flash complete. This board does NOT auto-restart after a USB flash.        │
  │  Tap the RESET button (or unplug/replug power) to launch the app.           │
  │                                                                             │
  │  Why: its USB-Serial-JTAG re-enters ROM download mode when the flash port   │
  │  is closed. It boots normally from a reset/power-cycle (no host involved).  │
  └──────────────────────────────────────────────────────────────────────────┘`)
}
