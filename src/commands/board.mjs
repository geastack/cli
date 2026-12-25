import { spawnSync } from 'node:child_process'
import path from 'node:path'

import { flag, option, optionList } from '../args.mjs'
import { loadBoardConfig, normalizeBoardConfig } from '../boards/config.mjs'
import { resolveBoardSelection } from '../boards/resolve.mjs'
import { resolveUsbSerialPort, selectionUsbSerial, serialPortPresent, usbSerialList } from '../boards/usb.mjs'
import { cliBin, createChildEnv } from '../context.mjs'
import { chooseTransport, openDevice, saveScreenshot } from '../device/device.mjs'
import { geadev } from '../device/serial.mjs'
import { ExitCode, fail } from '../errors.mjs'
import { buildEsp32Firmware, buildImages, esp32BuildDir, fullCleanEsp32, geappBundleIds, requireEspIdf } from '../esp32/build.mjs'
import { buildGeapp } from '../esp32/geapp.mjs'
import { eraseSlot, flashFirmware, flashImageSet, flashMergedImage, flashOptions, postFlashRestartNote, restoreBootMetadata, stageImage, runEsptoolOverUsb } from '../esp32/flash.mjs'
import { bleOta, otaEraseSlot, otaFlash, otaStage, waitForReboot } from '../esp32/ota.mjs'
import { manifestRequestsBleOta } from '../esp32/capabilities.mjs'
import { runGeaos } from '../geaos/adapter.mjs'
import { appTargetConfig, assertTargetEnabled, assertValidApp, discoverApps, findAppById, resolveRequestedApp, targetEnabledForApp } from '../manifest.mjs'
import { buildRp2350, flashRp2350, rp2350BuildDir } from '../rp2350/adapter.mjs'
import { runXbox } from '../xbox/adapter.mjs'
import { success } from '../report.mjs'
import {runLinux} from '../linux/adapter.mjs'
import {deployLinux} from '../linux/deploy.mjs'

// Every board-facing command: resolve the alias, pick the adapter, run.

export function selectBoard(ctx, parsed, needs = {}) {
  const targetName = option(parsed, 'target', '')
  const boardName = option(parsed, 'board', '') || (targetName ? '' : onlyRegisteredBoard(ctx))
  if (!boardName && !targetName) fail('--board <alias> is required (see gea boards list).', ExitCode.usage)
  try {
    return resolveBoardSelection({
      ctx,
      boardName,
      targetName,
      requestedPort: option(parsed, 'port', ''),
      requestedHost: option(parsed, 'host', ''),
      needs,
      deferUsbPort: true
    })
  } catch (error) {
    fail(error.message, ExitCode.usage)
  }
}

// A single registered alias needs no --board; several do, and the error names
// them so the reader can pick.
function onlyRegisteredBoard(ctx) {
  const aliases = Object.keys(normalizeBoardConfig(loadBoardConfig(ctx)))
  if (aliases.length === 1) return aliases[0]
  if (aliases.length > 1) fail(`--board <alias> is required, several boards are registered: ${aliases.join(', ')}.`, ExitCode.usage)

  return ''
}

function optionalApp(ctx, parsed, rest, selection, { required = false } = {}) {
  const requested = option(parsed, 'app') || rest[0]
  let app = null
  if (requested) {
    app = resolveRequestedApp(ctx, parsed, rest)
  } else {
    try {
      app = resolveRequestedApp(ctx, parsed, [])
    } catch {
      app = null
    }
    // Outside an app folder the bare "No app selected" is useless; name the
    // apps this board can take instead.
    if (!app && required) requireApp(ctx, selection, null)
  }
  if (!app) return null
  assertValidApp(app)
  assertTargetEnabled(ctx, app, selection.boardName || selection.target)
  return app
}

// An app that asked for BLE updates at create time updates over BLE unless
// --transport says otherwise. Outside an app folder there is nothing to read,
// and Wi-Fi stays the default.
function defaultOtaTransport(ctx, parsed, rest) {
  try {
    const app = resolveRequestedApp(ctx, parsed, option(parsed, 'app') || rest[0] ? rest : [])
    return manifestRequestsBleOta(app?.packageJson) ? 'ble' : 'wifi'
  } catch {
    return 'wifi'
  }
}

function bleOtaRequested(parsed, app, env) {
  return option(parsed, 'transport') === 'ble' || env.GEA_EMBEDDED_BLE_OTA === '1' || manifestRequestsBleOta(app?.packageJson)
}

function io(parsed, options) {
  return {
    env: options.env,
    dryRun: flag(parsed, 'dry-run'),
    stdout: options.stdout,
    stderr: options.stderr
  }
}

// ---- build ------------------------------------------------------------------

// Firmware is built per app and the ESP32/RP2350 CMake refuses to configure
// without one (its script-mode pass would otherwise analyze a directory), so
// those adapters need an app even for --configure-only; the geaos adapter has
// app-less actions.
const appRequiredAdapters = new Set(['esp32-idf', 'rp2350-pico', 'xbox-uwp', 'linux-native'])

function requireAppForAdapter(ctx, parsed, selection, app) {
  if (app || !appRequiredAdapters.has(selection.adapter)) return app
  return requireApp(ctx, selection, app)
}

function requireApp(ctx, selection, app) {
  if (app) return app
  const candidates = discoverApps(ctx).filter((candidate) => targetEnabledForApp(ctx, candidate, selection.boardName || selection.target))
  const hint = candidates.length > 0 ? `apps targeting '${selection.boardName || selection.target}': ${candidates.map((candidate) => candidate.id).join(', ')}` : `no app in ${ctx.projectRoot} targets '${selection.boardName || selection.target}' yet`
  fail(`Board '${selection.boardName || selection.target}' builds one app at a time: pass --app <id> or run inside the app folder (${hint}).`, ExitCode.usage)
}

export async function buildCommand(ctx, parsed, rest, options) {
  const selection = selectBoard(ctx, parsed)
  const app = options.debugApp || requireAppForAdapter(ctx, parsed, selection, optionalApp(ctx, parsed, rest, selection))
  const base = io(parsed, options)
  const env = createChildEnv(ctx, base.env)
  switch (selection.adapter) {
    case 'linux-native':
      return runLinux({app,env,dryRun:base.dryRun,stdout:base.stdout})
    case 'xbox-uwp':
      return runXbox({ app, action: 'build', env, dryRun: base.dryRun, stdout: base.stdout })
    case 'esp32-idf': {
      if (flag(parsed, 'geapp')) {
        const sdkFile = option(parsed, 'sdk', '') ? path.resolve(ctx.cwd, String(option(parsed, 'sdk', ''))) : ''
        await buildGeapp({ ctx, selection, app, env, homeId: option(parsed, 'home', 'home'), install: flag(parsed, 'install'), sdkFile, stdout: base.stdout, stderr: base.stderr })
        return 0
      }
      // gea flash --merged-image takes a file; gea build --merged-image takes
      // none (--output names its directory), so a value here is a mistake.
      if (typeof option(parsed, 'merged-image', false) === 'string') {
        fail(`gea build --merged-image takes no value (got '${option(parsed, 'merged-image')}'): name the app with --app <id> and the image directory with --output <dir>.`, ExitCode.usage)
      }
      await buildEsp32Firmware({ ctx, selection, app, env, bleOta: bleOtaRequested(parsed, app, env), dryRun: base.dryRun, verbose: flag(parsed, 'verbose'), stdout: base.stdout, stderr: base.stderr, configureOnly: flag(parsed, 'configure-only'), output: option(parsed, 'output', ''), releaseImage: flag(parsed, 'release-image'), mergedImage: flag(parsed, 'merged-image') })
      return 0
    }
    case 'rp2350-pico':
      buildRp2350({ ctx, selection, app, env, dryRun: base.dryRun, stdout: base.stdout, stderr: base.stderr, configureOnly: flag(parsed, 'configure-only'), output: option(parsed, 'output', '') })
      return 0
    case 'geaos-linux':
    case 'geaos-arm64':
      return runGeaos({ ctx, selection, action: 'build', app, positionals: rest, env, dryRun: base.dryRun, stdout: base.stdout })
    default:
      fail(`Unknown adapter '${selection.adapter}' for target '${selection.target}'.`, ExitCode.usage)
  }
}

export async function cleanCommand(ctx, parsed, rest, options) {
  const selection = selectBoard(ctx, parsed)
  const app = optionalApp(ctx, parsed, rest, selection)
  const base = io(parsed, options)
  if (selection.adapter === 'esp32-idf') {
    fullCleanEsp32({ ctx, selection, app, env: base.env, stdout: base.stdout })
    return 0
  }
  if (selection.adapter === 'rp2350-pico') {
    const dir = rp2350BuildDir(ctx, selection)
    base.stdout(`Removing build artifacts in ${dir}...`)
    const { rmSync } = await import('node:fs')
    rmSync(dir, { recursive: true, force: true })
    return 0
  }
  fail(`'clean' is not supported for ${selection.adapter} boards.`, ExitCode.usage)
}

// ---- flash / run --------------------------------------------------------------

async function flashEsp32(ctx, parsed, rest, options, selection, { monitor }) {
  const base = io(parsed, options)
  const env = createChildEnv(ctx, base.env)
  const idf = requireEspIdf(env, base.stdout, selection)
  const flashEnv = idf.env
  const opts = flashOptions(flashEnv, { idf, selection, manualBoot: flag(parsed, 'manual-boot') || selection.manualBoot, noReset: option(parsed, 'reset') === false, baud: option(parsed, 'flash-baud', '') })
  const common = { idf, selection, options: opts, port: selection.port, env: flashEnv, dryRun: base.dryRun, verbose: flag(parsed, 'verbose'), stdout: base.stdout, stderr: base.stderr }
  const slotImages = optionList(parsed, 'slot-image')
  const eraseSlotName = option(parsed, 'erase-slot', '')
  const slot = option(parsed, 'slot', '')
  const mergedImage = option(parsed, 'merged-image', '')
  if (mergedImage) {
    if (typeof mergedImage !== 'string' || slot || slotImages.length || eraseSlotName ||
        flag(parsed, 'restore-boot') || option(parsed, 'image') || option(parsed, 'app') || rest[0]) {
      fail('--merged-image <file> must be used without app or slot options.', ExitCode.usage)
    }
    await flashMergedImage({ ...common, image: path.resolve(ctx.cwd, mergedImage) })
    return monitor ? monitorCommand(ctx, parsed, rest, options, selection) : 0
  }
  const explicitImage = option(parsed, 'image', '')
  const app = options.debugApp || (explicitImage && !option(parsed, 'app') && !rest[0] ? null : optionalApp(ctx, parsed, rest, selection, { required: !explicitImage && !slotImages.length && !eraseSlotName && !flag(parsed, 'restore-boot') }))

  const buildDir = esp32BuildDir(ctx, selection, app?.id, flashEnv)
  const images = { ...buildImages(buildDir), buildDir }

  if (eraseSlotName) {
    await eraseSlot({ ...common, slot: eraseSlotName, buildDir })
    return 0
  }
  if (flag(parsed, 'restore-boot')) {
    await restoreBootMetadata({ ...common, images })
    return 0
  }
  if (slotImages.length) {
    await flashImageSet({ ...common, images, slotImages })
    postFlashRestartNote(selection, base.stderr)
    return 0
  }

  let image = explicitImage ? path.resolve(ctx.cwd, explicitImage) : images.app
  if (!explicitImage && option(parsed, 'build') !== false) {
    await buildEsp32Firmware({ ctx, selection, app, env, bleOta: bleOtaRequested(parsed, app, env), dryRun: base.dryRun, verbose: flag(parsed, 'verbose'), stdout: base.stdout, stderr: base.stderr, output: option(parsed, 'output', '') })
  }
  const appLabel = app?.id || 'prebuilt image'
  if (slot) {
    await stageImage({ ...common, image, slot, buildDir, appLabel })
    return 0
  }
  if (selection.usbAppUpdate === 'geadev-ota' && !flag(parsed, 'manual-boot') && !base.dryRun && (await usbAppUpdate({ selection, image, appLabel, monitor, env: flashEnv, stdout: base.stdout, stderr: base.stderr }))) {
    await installBundledGeapps({ ctx, selection, app, env, explicitImage, stdout: base.stdout, stderr: base.stderr })
    if (!monitor) return 0
    return monitorCommand(ctx, parsed, rest, options, selection)
  }
  await flashFirmware({ ...common, images, appImage: image, appLabel })
  if (!base.dryRun) await installBundledGeapps({ ctx, selection, app, env, explicitImage, stdout: base.stdout, stderr: base.stderr })
  if (!monitor) {
    postFlashRestartNote(selection, base.stderr)
    return 0
  }
  return monitorCommand(ctx, parsed, rest, options, selection)
}

// A Home with geapp.bundleInstall "after-flash" does not carry its bundled
// apps in its image: once it is running, each is built against it and
// installed onto the board's app volume, as gea app install would.
async function installBundledGeapps({ ctx, selection, app, env, explicitImage, stdout, stderr }) {
  const geapp = app && !explicitImage ? appTargetConfig(app, 'esp32', selection.target)?.geapp : null
  if (!geapp?.host || geapp.bundleInstall !== 'after-flash') return
  const ids = geappBundleIds(geapp)
  if (!ids.length) return
  stdout(`Waiting for ${app.id} to answer before installing ${ids.join(', ')}...`)
  const deadline = Date.now() + 90000
  for (;;) {
    const ping = spawnSync(process.execPath, [cliBin, 'devctl', 'ping', '--board', selection.boardName || selection.target], { cwd: ctx.projectRoot, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    if (ping.status === 0) break
    if (Date.now() > deadline) fail(`${app.id} did not answer within 90 s after flashing, so ${ids.join(', ')} were not installed. Install them with gea app install --board ${selection.boardName || selection.target} <id>.`, ExitCode.deployFailed)
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  for (const id of ids) {
    const bundled = findAppById(ctx, id)
    if (!bundled) fail(`gea.targets.esp32.geapp.bundle names ${id}, which is not an app in this project.`, ExitCode.usage)
    await buildGeapp({ ctx, selection, app: bundled, env, homeId: app.id, install: true, stdout, stderr })
  }
}

// A board whose USB port is not a ROM console (the ESP32-S31's OTG port) is
// updated through the app it is running: GEADEV OTA writes the image into the
// next OTA slot and restarts into it. Only when no gea app answers does the
// flash fall back to the ROM downloader, which on such a board needs BOOT.
async function usbAppUpdate({ selection, image, appLabel, monitor, env, stdout, stderr }) {
  let device
  const connect = () => openDevice({ selection, transport: 'usb', env, stderr: () => {}, waitSeconds: 20 })
  try {
    device = await connect()
  } catch (error) {
    if (/already in use|^Several of this board's USB serials/i.test(error.message)) fail(error.message, ExitCode.deployFailed)
    stderr('No running gea app answered on USB; falling back to the ROM downloader (hold BOOT while powering on).')
    return false
  }
  try {
    stdout(`Installing '${appLabel}' through the running app over USB...`)
    const reconnect = async () => {
      await device.close().catch(() => {})
      // Resolve the registered serial again, as the new port name may differ.
      device = await connect()
      return device.serial
    }
    const result = await geadev.otaUpdate(device.serial, image, { stderr, reconnect })
    success(stdout, `Installed '${appLabel}' (${Math.round(result.bytes / 1024)} KB in ${result.seconds.toFixed(1)}s) into ${result.line.match(/slot=(\S+)/)?.[1] || 'the next OTA slot'}; the board is restarting.`)
    // The S31 keeps CDC up briefly to flush OTA OK. Opening the monitor
    // immediately attaches to the old app and exits on its reset. Hold this
    // descriptor until detach, then resolve the board afresh in monitorCommand.
    if (monitor) await device.serial.waitForDisconnect(3000)
    return true
  } catch (error) {
    if (error.uploaded) {
      await device.close().catch(() => {})
      device = null
      const booted = await usbAppAnswers({ selection, appLabel, env })
      if (booted.app && booted.slot && error.slot && booted.slot !== error.slot) {
        // The write never finished (a crash or watchdog reset mid-install):
        // the board rebooted the image it was running, which carries the same
        // app id. Taking that for success reported failed installs as done.
        fail(
          `USB app update of '${appLabel}' failed: the board restarted into ${booted.slot}, not ${error.slot} where the image was being written, so it is still running the previous image.`,
          ExitCode.deployFailed
        )
      }
      if (booted.app && booted.slot && booted.slot === error.slot) {
        success(stdout, `Installed '${appLabel}' into ${booted.slot}; the board restarted into it (its confirmation line was lost on the console).`)
        return true
      }
      if (booted.app) {
        // Firmware older than the slot in PONG: the same app id answers
        // whether or not the new image was written.
        stderr(`The board restarted and answers as '${appLabel}', but its firmware does not report its OTA slot, so the install could not be confirmed (its confirmation line was lost on the console).`)
        return true
      }
    }
    if (error.noApp) {
      stderr('No running gea app answered on USB; falling back to the ROM downloader (hold BOOT while powering on).')
      return false
    }
    // The app answered but the install failed (already retried once after a
    // console resync). Falling into the ROM downloader here would retry
    // forever on a board that needs BOOT to enter it, so stop and say so.
    fail(
      `USB app update of '${appLabel}' failed: ${error.message}. ` +
        (error.uploaded ? 'The image was sent but the board did not come back running it. ' : 'The running app was left in place. ') +
        'Run gea flash again, or pass --manual-boot to use the ROM downloader (hold BOOT while powering on).',
      ExitCode.deployFailed
    )
  } finally {
    if (device) await device.close().catch(() => {})
  }
}

// After a fully sent image whose reply went missing: the board restarted only
// if the port went away, and the install took only if the app that comes back
// is the one sent.
async function usbAppAnswers({ selection, appLabel, env }) {
  let port = ''
  try {
    port = resolveUsbSerialPort({ serial: selectionUsbSerial(selection) }, { env })
  } catch {}
  if (port && serialPortPresent(port, env)) return { app: false, slot: '' }
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    let device
    try {
      device = await openDevice({ selection, transport: 'usb', env, stderr: () => {}, waitSeconds: 20 })
      const pong = await geadev.ping(device.serial)
      return { app: /\bapp=(\S+)/.exec(pong)?.[1] === appLabel, slot: /\bslot=(\S+)/.exec(pong)?.[1] || '' }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000))
    } finally {
      if (device) await device.close().catch(() => {})
    }
  }
  return { app: false, slot: '' }
}

export async function flashCommand(ctx, parsed, rest, options, { monitor = false } = {}) {
  const selection = selectBoard(ctx, parsed, { usbPort: true })
  const base = io(parsed, options)
  const env = createChildEnv(ctx, base.env)
  switch (selection.adapter) {
    case 'linux-native': {
      if (monitor) fail('Linux native run/monitor is not yet supported; use gea flash and the transaction receipt.', ExitCode.usage)
      if (option(parsed,'host','')) fail('Linux deployment uses only the registered SSH identity; --host is refused.', ExitCode.usage)
      const action=flag(parsed,'inspect-transaction')?'inspect':flag(parsed,'rollback')?'rollback':'deploy'
      if(flag(parsed,'inspect-transaction')&&flag(parsed,'rollback'))fail('Select inspection or rollback, not both.',ExitCode.usage)
      if(action!=='deploy'&&!option(parsed,'transaction',''))fail('Explicit --transaction is required for inspection/rollback.',ExitCode.usage)
      const app=optionalApp(ctx,parsed,rest,selection,{required:true})
      return deployLinux({app,selection,env,action,dryRun:base.dryRun,stdout:base.stdout,authorizationFile:option(parsed,'authorization',''),...(option(parsed,'transaction','') ? {transaction:option(parsed,'transaction')} : {})})
    }
    case 'xbox-uwp': {
      const app = optionalApp(ctx, parsed, rest, selection, { required: true })
      return runXbox({ app, action: 'deploy', env, host: option(parsed, 'host', '') || selection.otaHost,
        noBuild: option(parsed, 'build') === false, dryRun: base.dryRun, stdout: base.stdout })
    }
    case 'esp32-idf':
      return flashEsp32(ctx, parsed, rest, options, selection, { monitor })
    case 'rp2350-pico': {
      const app = optionalApp(ctx, parsed, rest, selection)
      const { uf2 } = buildRp2350({ ctx, selection, app, env, dryRun: base.dryRun, stdout: base.stdout, stderr: base.stderr })
      flashRp2350({ selection, uf2, env, dryRun: base.dryRun, stdout: base.stdout })
      return monitor ? monitorCommand(ctx, parsed, rest, options, selection) : 0
    }
    case 'geaos-linux':
    case 'geaos-arm64': {
      const app = optionalApp(ctx, parsed, rest, selection)
      return runGeaos({ ctx, selection, action: monitor ? 'flash-monitor' : 'flash', app, positionals: rest, env, dryRun: base.dryRun, stdout: base.stdout })
    }
    default:
      fail(`Unknown adapter '${selection.adapter}' for target '${selection.target}'.`, ExitCode.usage)
  }
}

// ---- ota ------------------------------------------------------------------------

export async function otaCommand(ctx, parsed, rest, options) {
  const transport = option(parsed, 'transport', '') || defaultOtaTransport(ctx, parsed, rest)
  if (transport !== 'wifi' && transport !== 'ble') fail("--transport must be 'wifi' or 'ble'.", ExitCode.usage)
  if (transport === 'wifi' && option(parsed, 'port', '')) fail('--port names a USB serial port; a Wi-Fi OTA takes the board address with --host.', ExitCode.usage)
  const selection = selectBoard(ctx, parsed, transport === 'wifi' ? { otaHost: true } : {})
  if (selection.bootMode === 'ram-only') {
    if (transport !== 'wifi' || option(parsed, 'slot') || option(parsed, 'erase-slot') ||
        flag(parsed, 'boot') || flag(parsed, 'reboot')) {
      fail('This target supports Wi-Fi application replacement in RAM only; firmware slots and reboot flags do not apply.', ExitCode.usage)
    }
    const base = io(parsed, options)
    const env = createChildEnv(ctx, base.env)
    if (option(parsed, 'build') === false) env.W87_NO_BUILD = '1'
    if (option(parsed, 'image')) env.W87_APP_IMAGE = path.resolve(ctx.cwd, option(parsed, 'image'))
    return runGeaos({ ctx, selection, action: 'ota', positionals: rest, env, dryRun: base.dryRun, stdout: base.stdout })
  }
  if (selection.adapter !== 'esp32-idf') fail(`OTA is only available for ESP32 boards (board '${selection.boardName}' is ${selection.adapter}).`, ExitCode.usage)
  const base = io(parsed, options)
  const env = createChildEnv(ctx, base.env)
  const slot = option(parsed, 'slot', '')
  const eraseSlotName = option(parsed, 'erase-slot', '')
  const explicitImage = option(parsed, 'image', '')

  const app = explicitImage && !option(parsed, 'app') && !rest[0] ? null : optionalApp(ctx, parsed, rest, selection, { required: !explicitImage && !eraseSlotName })
  const buildDir = esp32BuildDir(ctx, selection, app?.id, env)

  if (eraseSlotName) {
    await otaEraseSlot({ selection, host: selection.host, slot: eraseSlotName, buildDir, dryRun: base.dryRun, stdout: base.stdout })
    return 0
  }

  let image = explicitImage ? path.resolve(ctx.cwd, explicitImage) : ''
  if (!explicitImage) {
    const prepared = option(parsed, 'build') === false
      ? { images: buildImages(buildDir) }
      : await buildEsp32Firmware({ ctx, selection, app, env, bleOta: transport === 'ble' || bleOtaRequested(parsed, app, env), dryRun: base.dryRun, verbose: flag(parsed, 'verbose'), stdout: base.stdout, stderr: base.stderr, output: option(parsed, 'output', '') })
    image = prepared.images.app
  }

  if (transport === 'ble') {
    bleOta({ cliPackageRoot: ctx.cliPackageRoot, image, deviceName: option(parsed, 'device', ''), env, dryRun: base.dryRun, stdout: base.stdout })
    return 0
  }
  if (slot) {
    await otaStage({ selection, host: selection.host, image, slot, buildDir, boot: flag(parsed, 'boot'), reboot: flag(parsed, 'reboot'), appLabel: app?.id || 'prebuilt image', dryRun: base.dryRun, stdout: base.stdout })
    return 0
  }
  await otaFlash({ host: selection.host, image, dryRun: base.dryRun, stdout: base.stdout })
  if (flag(parsed, 'monitor') || flag(parsed, 'logs')) {
    if (base.dryRun) return 0
    await waitForReboot({ host: selection.host, stdout: base.stdout })
    return logsCommand(ctx, { ...parsed, options: { ...parsed.options, transport: 'wifi', follow: true } }, rest, options, selection)
  }
  return 0
}

// ---- monitor / logs / screenshot ---------------------------------------------

function abortOnSigint() {
  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.once('SIGINT', onSigint)
  return { signal: controller.signal, release: () => process.removeListener('SIGINT', onSigint) }
}

async function withDevice(ctx, parsed, options, selection, transport, fn) {
  const base = io(parsed, options)
  if (base.dryRun) {
    base.stdout(`[dry-run] ${transport} device: ${transport === 'wifi' ? option(parsed, 'host', '') || selection.otaHost : selection.port || `usb serial ${usbSerialList(selection.usbSerials).join(' or ') || selection.usbSerial}`}`)
    return 0
  }
  const device = await openDevice({
    selection,
    transport,
    host: option(parsed, 'host', ''),
    port: selection.port,
    env: base.env,
    trace: flag(parsed, 'trace'),
    stderr: base.stderr,
    waitSeconds: Number(option(parsed, 'wait', base.env.GEA_ESP32_MONITOR_WAIT_SECONDS || 0))
  })
  try {
    return (await fn(device, base)) ?? 0
  } finally {
    await device.close()
  }
}

export async function monitorCommand(ctx, parsed, rest, options, preselected = null) {
  const selection = preselected || selectBoard(ctx, parsed, { usbPort: true })
  if (selection.adapter === 'geaos-linux' || selection.adapter === 'geaos-arm64') {
    const base = io(parsed, options)
    return runGeaos({ ctx, selection, action: 'monitor', positionals: rest, env: createChildEnv(ctx, base.env), dryRun: base.dryRun, stdout: base.stdout })
  }
  return withDevice(ctx, parsed, options, selection, 'usb', async (device, base) => {
    base.stderr(`Opening serial monitor on ${device.description}... (Ctrl+C to exit)`)
    const { signal, release } = abortOnSigint()
    try {
      await device.logs({ write: (line) => base.stdout(line), timestamps: flag(parsed, 'timestamps'), logFile: option(parsed, 'log-file', ''), signal })
    } finally {
      release()
    }
  })
}

export async function logsCommand(ctx, parsed, rest, options, preselected = null) {
  const selection = preselected || selectBoard(ctx, parsed, {})
  const transport = chooseTransport(option(parsed, 'transport', 'auto'), selection, { host: option(parsed, 'host', '') })
  if (transport === 'usb') return monitorCommand(ctx, parsed, rest, options, preselected || selectBoard(ctx, parsed, { usbPort: true }))
  return withDevice(ctx, parsed, options, selection, 'wifi', async (device, base) => {
    const follow = flag(parsed, 'follow')
    base.stderr(`Connecting to diagnostics stream at ${device.host}:8081${follow ? ' (Ctrl+C to exit)' : ''}`)
    const { signal, release } = abortOnSigint()
    try {
      await device.logs({ follow, write: (chunk) => process.stdout.write(chunk), timeoutMs: Number(option(parsed, 'timeout', 10)) * 1000, signal })
    } finally {
      release()
    }
  })
}

export async function screenshotCommand(ctx, parsed, rest, options) {
  const selection = selectBoard(ctx, parsed, {})
  const transport = chooseTransport(option(parsed, 'transport', 'auto'), selection, { host: option(parsed, 'host', '') })
  const file = path.resolve(ctx.cwd, rest[0] || option(parsed, 'out', '') || 'screenshot.png')
  const usbSelection = transport === 'usb' ? selectBoard(ctx, parsed, { usbPort: true }) : selection
  return withDevice(ctx, parsed, options, usbSelection, transport, async (device, base) => {
    const timeoutMs = Number(option(parsed, 'timeout', transport === 'wifi' ? 30 : 12)) * 1000
    const shot = await saveScreenshot(device, file, { timeoutMs, legacy: flag(parsed, 'legacy') })
    success(base.stdout, `Saved ${shot.width}x${shot.height} screenshot${shot.app ? ` of ${shot.app}` : ''} from ${device.description} to ${file}`)
  })
}

// ---- devctl -------------------------------------------------------------------------

const devctlUsage = `gea devctl <verb> [args] [--board <alias>] [--transport auto|usb|wifi]

Verbs (USB, GEADEV protocol):
  ping | app | state | mem | boardinfo | summary | flushstats | panel | i2cscan | netdiag | taskstats | reboot
  node <class>            hit <x> <y>            tap <x> <y> [holdMs]
  drag <x1> <y1> <x2> <y2> [steps] [delayMs]      swipe <x> <y1> <y2>
  back [delayMs]          key <code>             notify <text>
  heaptrace start|stop    (firmware with CONFIG_HEAP_TRACING_STANDALONE)
  storage get <key> | storage set <key> <value>
  set-default <app-id>    set-time [epochSeconds]
  ls [path]               rm <path>
  push <local> <remote> [--base64]               pull <remote> <local>
  read-flash <offset> <size> <file>             ESP32 ROM/stub flash backup [--no-stub]
  playfile <path>         format <mount>  (erase + re-format a file volume, e.g. /nand)
  apps [list|volumes|rescan|launch <id>|move <id> <volume>|released|error|install <staged>|uninstall <id>]  (the installed-app registry)
  settings [keys|get <key>|set <key> <value>|del <key>]  (the device's saved settings)

Display knobs (either transport; no value reports the current one):
  brightness [0-100]      hbm [on|off]           vsync [on|off]`

// Brightness, high-brightness mode and vsync: the board answers all three
// over USB (GEADEV) and over WiFi (/display/*), and the device handle exposes
// the same method for either, so this is transport-agnostic. Passing no value
// reports the knob rather than setting it -- an app with no network binding
// builds firmware with WiFi off, and USB is then the only way to reach them.
const displayVerbs = new Set(['brightness', 'hbm', 'vsync'])

// A knob is a one-shot control, not a stream, so the cable is its reliable
// path: `auto` prefers USB whenever the board is actually attached and only
// falls back to the board's address when it is not. This is the opposite of
// the logs/screenshot preference, where an address saves plugging in at all.
// It matters because an app with no network binding builds firmware with WiFi
// off while the alias still records the OTA host an earlier app answered on:
// the recorded address is then stale and only the cable reaches the board.
function usbAttached(selection) {
  if (selection.port) return true
  if (!selection.usbSerial) return false
  try {
    return Boolean(resolveUsbSerialPort({ serial: selectionUsbSerial(selection) }))
  } catch {
    return false
  }
}

function displayTransport(ctx, parsed, selection) {
  const requested = option(parsed, 'transport', '')
  const host = option(parsed, 'host', '')
  if (requested) return chooseTransport(requested, selection, { host })
  if (!host && usbAttached(selection)) return 'usb'
  return chooseTransport('auto', selection, { host })
}

function parseOnOff(verb, value) {
  if (['on', '1', 'true', 'yes'].includes(value)) return true
  if (['off', '0', 'false', 'no'].includes(value)) return false
  fail(`devctl ${verb} expects on|off (or no value to report the current one).`, ExitCode.usage)
}

function displayKnob(device, verb, value) {
  if (verb === 'brightness') {
    if (value === undefined) return device.brightness()
    const percent = Number(value)
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) fail('devctl brightness expects 0-100 (or no value to report the current one).', ExitCode.usage)
    return device.brightness(percent)
  }
  return value === undefined ? device[verb]() : device[verb](parseOnOff(verb, value))
}

export async function devctlCommand(ctx, parsed, rest, options) {
  const verb = rest[0]
  const args = rest.slice(1)
  if (!verb || verb === 'help') {
    options.stdout(devctlUsage)
    return verb ? 0 : ExitCode.usage
  }
  const selection = selectBoard(ctx, parsed, { usbPort: verb === 'read-flash' })
  if (verb === 'read-flash') {
    if (selection.adapter !== 'esp32-idf' || args.length !== 3) fail('devctl read-flash <offset> <size> <file> needs an ESP32 board.', ExitCode.usage)
    const offset = Number(args[0])
    const size = Number(args[1])
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size <= 0) fail('Flash offset and size must be nonnegative/positive integers.', ExitCode.usage)
    const env = createChildEnv(ctx, options.env)
    const idf = requireEspIdf(env, options.stdout, selection)
    const opts = flashOptions(idf.env, { idf, selection, baud: option(parsed, 'flash-baud', '') })
    const destination = path.resolve(ctx.cwd, args[2])
    await runEsptoolOverUsb({ idf, selection, port: selection.port, options: opts, env: idf.env, logDir: path.dirname(destination), verbose: true, stdout: options.stdout, stderr: options.stderr, args: ['--chip', selection.esptoolChip || selection.idfTarget || 'esp32s3', '--before', opts.before, '--after', opts.after, '-b', opts.baud, ...(option(parsed, 'stub') === false ? ['--no-stub'] : []), 'read-flash', String(offset), String(size), destination] })
    return 0
  }
  // Display knobs answer on both transports, so they follow the board's own
  // preference (WiFi when it has an address) instead of forcing one; every
  // other verb is GEADEV-only and needs the cable.
  const transport = displayVerbs.has(verb)
    ? displayTransport(ctx, parsed, selection)
    : chooseTransport(option(parsed, 'transport', 'usb'), selection, { host: option(parsed, 'host', '') })
  const usbSelection = transport === 'usb' ? selectBoard(ctx, parsed, { usbPort: true }) : selection
  return withDevice(ctx, parsed, options, usbSelection, transport, async (device, base) => {
    if (displayVerbs.has(verb)) {
      const reply = await displayKnob(device, verb, args[0])
      base.stdout(JSON.stringify(reply))
      return 0
    }
    if (device.kind !== 'usb') fail(`devctl ${verb} needs the USB transport.`, ExitCode.usage)
    const d = device.serial
    const num = (value, name) => {
      const n = Number(value)
      if (!Number.isFinite(n)) fail(`devctl ${verb}: ${name} must be a number.`, ExitCode.usage)
      return n
    }
    const need = (count) => {
      if (args.length < count) fail(`devctl ${verb} needs ${count} argument(s).\n${devctlUsage}`, ExitCode.usage)
    }
    const print = (value) => base.stdout(String(value))
    switch (verb) {
      case 'ping': print(await geadev.ping(d)); break
      case 'app': print(await geadev.app(d)); break
      case 'state': print(await geadev.state(d)); break
      case 'mem': print(await geadev.mem(d)); break
      case 'summary': print(await geadev.summary(d)); break
      case 'panel': print(await d.command('GEADEV PANEL', ['GEADEV:PANEL'])); break
      case 'boardinfo': print(await d.command('GEADEV BOARDINFO', ['GEADEV:BOARDINFO'])); break
      case 'flushstats': print(await d.command('GEADEV FLUSHSTATS', ['GEADEV:FLUSHSTATS'])); break
      case 'i2cscan': print(await geadev.i2cScan(d)); break
      case 'netdiag':
      case 'taskstats': {
        const command = verb.toUpperCase()
        // Keep the driver's unprefixed diagnostic lines inside the report,
        // while ignoring unrelated console output before its BEGIN marker.
        const { begin, lines } = await d.collect(`GEADEV ${command}`, {
          begin: `GEADEV:${command} BEGIN`,
          data: '\0',
          end: `GEADEV:${command} END`,
          timeoutMs: 8000
        })
        print([begin, ...lines].join('\n'))
        break
      }
      case 'reboot': print(await geadev.reboot(d)); break
      case 'node': need(1); print(await geadev.node(d, args[0])); break
      case 'hit': need(2); print(await geadev.hit(d, num(args[0], 'x'), num(args[1], 'y'))); break
      case 'tap': need(2); print(await geadev.tap(d, num(args[0], 'x'), num(args[1], 'y'), args[2] ? num(args[2], 'holdMs') : 80)); break
      case 'drag': need(4); print(await geadev.drag(d, num(args[0], 'x1'), num(args[1], 'y1'), num(args[2], 'x2'), num(args[3], 'y2'), args[4] ? num(args[4], 'steps') : 6, args[5] ? num(args[5], 'delayMs') : 24)); break
      case 'swipe': need(3); print(await geadev.swipe(d, num(args[0], 'x'), num(args[1], 'y1'), num(args[2], 'y2'))); break
      case 'back': print(await geadev.back(d, args[0] ? num(args[0], 'delayMs') : 0)); break
      case 'heaptrace':
        if (args[0] === 'start') print(await geadev.heapTraceStart(d))
        else if (args[0] === 'stop') print(await geadev.heapTraceStop(d))
        else fail('devctl heaptrace expects start|stop.', ExitCode.usage)
        break
      case 'key': need(1); print(await geadev.key(d, args[0])); break
      case 'notify': need(1); print(await geadev.notify(d, args.join(' '))); break
      case 'storage':
        need(2)
        if (args[0] === 'get') print((await geadev.storageGet(d, args[1])).value)
        else if (args[0] === 'set') { need(3); print(await geadev.storageSet(d, args[1], args.slice(2).join(' '))) }
        else fail('devctl storage expects get <key> or set <key> <value>.', ExitCode.usage)
        break
      case 'set-default': need(1); print(await geadev.setDefault(d, args[0])); break
      case 'set-time': print(await geadev.setTime(d, args[0] ? num(args[0], 'epoch') : Math.floor(Date.now() / 1000))); break
      case 'apps': {
        const sub = args[0] || 'list'
        if (sub === 'list') print(await geadev.appsList(d))
        else if (sub === 'volumes') print((await geadev.appsVolumes(d)).map((v) => v.flashStatus !== undefined ? `flash partition: ${v.flashStatus}` : `${v.id} ${v.root}${v.install ? ' (install target)' : ''}${v.removable ? ' removable' : ''}${v.readOnly ? ' read-only' : ''}`).join('\n'))
        else if (sub === 'rescan') print(await geadev.appsRescan(d))
        else if (sub === 'install') { if (!args[1]) fail('devctl apps install expects a staged path on the device.', ExitCode.usage); print(await geadev.appsInstall(d, args[1])) }
        else if (sub === 'uninstall') { if (!args[1]) fail('devctl apps uninstall expects an app id.', ExitCode.usage); print(await geadev.appsUninstall(d, args[1])) }
        else if (sub === 'released') print(await geadev.appsReleased(d))
        else if (sub === 'error') print(await geadev.appsError(d))
        else if (sub === 'move') { if (!args[2]) fail('devctl apps move expects an app id and a volume id.', ExitCode.usage); print(await geadev.appsMove(d, args[1], args[2])) }
        else if (sub === 'launch') { if (!args[1]) fail('devctl apps launch expects an app id.', ExitCode.usage); print(await geadev.appsLaunch(d, args[1])) }
        else fail('devctl apps expects list|volumes|rescan|launch <id>|move <id> <volume>|released|error|install <staged>|uninstall <id>.', ExitCode.usage)
        break
      }
      case 'settings': print(await geadev.settings(d, args[0], args[1], args[2])); break
      case 'ls': print(await geadev.ls(d, args[0] || '/sdcard')); break
      case 'rm': need(1); print(await geadev.rm(d, args[0])); break
      case 'format': need(1); print(await geadev.format(d, args[0])); break
      case 'push': need(2); print(await geadev.pushFile(d, path.resolve(ctx.cwd, args[0]), args[1], { base64: flag(parsed, 'base64'), stderr: base.stderr })); break
      case 'pull': need(2); print(await geadev.pullFile(d, args[0], path.resolve(ctx.cwd, args[1]))); break
      case 'playfile': need(1); print(await geadev.playFile(d, args[0])); break
      default:
        fail(`Unknown devctl verb '${verb}'.\n${devctlUsage}`, ExitCode.usage)
    }
    return 0
  })
}

// ---- geaos device passthrough -------------------------------------------------

export async function geaosDeviceCommand(ctx, parsed, rest, options) {
  const selection = selectBoard(ctx, parsed, { usbPort: true })
  if (selection.adapter !== 'geaos-linux' && selection.adapter !== 'geaos-arm64') fail(`'${rest[0]}' is a geaos device action; board '${selection.boardName}' is ${selection.adapter}.`, ExitCode.usage)
  const base = io(parsed, options)
  return runGeaos({ ctx, selection, action: rest[0], positionals: rest.slice(1), env: createChildEnv(ctx, base.env), dryRun: base.dryRun, stdout: base.stdout })
}
