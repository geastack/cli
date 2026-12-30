import fs from 'node:fs'
import { configCommand } from './commands/config.mjs'

import { flag, option, parseArgs } from './args.mjs'
import { runChips } from './chips.mjs'
import { appCommand } from './commands/app.mjs'
import { appsCommand, heapReportCommand, targetsCommand } from './commands/apps.mjs'
import { boardsCommand } from './commands/boards.mjs'
import { buildCommand, cleanCommand, devctlCommand, flashCommand, geaosDeviceCommand, logsCommand, monitorCommand, otaCommand, screenshotCommand } from './commands/board.mjs'
import { doctorCommand } from './commands/doctor.mjs'
import { createContext } from './context.mjs'
import { runCreateGeastack } from './create-geastack.mjs'
import { ExitCode, fail } from './errors.mjs'
import { findAppById, findCurrentApp, knownPlatforms, resolveRequestedApp } from './manifest.mjs'
import { heading } from './report.mjs'
import { runSetupWizard } from './setup-wizard.mjs'

const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

// The platforms board selection serves: an app declaring one of them has a
// board to resolve, which is what a bare `gea build` is asking for.
const boardPlatforms = Object.freeze(['esp32', 'rp2350', 'geaos'])

function declaresBoardTarget(app) {
  return boardPlatforms.some((platform) => Boolean(app?.targets?.[platform]))
}

const geaosDeviceActions = new Set(['bringup', 'probe', 'shell', 'push', 'record', 'tap', 'drag', 'down', 'move', 'up', 'flash-kernel'])

export async function runGea(argv, io = {}) {
  const parsed = parseArgs(argv)
  const stdout = io.stdout || console.log
  const stderr = io.stderr || console.error
  const env = io.env || process.env
  const cwd = io.cwd || process.cwd()
  const stdin = io.stdin || process.stdin
  const output = io.output || process.stdout
  const prompt = io.prompt
  const command = parsed.positionals[0]

  if (flag(parsed, 'version')) {
    stdout(version)
    return 0
  }
  if (command === 'create') {
    const createArgs = argv.slice(1)
    if (option(parsed, 'install') === undefined) createArgs.push('--install')
    return runCreateGeastack(createArgs, { ...io, commandName: 'gea create' })
  }
  if (!command || command === 'help' || flag(parsed, 'help')) {
    stdout(usage())
    return 0
  }

  const ctx = createContext(parsed, env, cwd)
  const rest = parsed.positionals.slice(1)
  // probeSerialDevice lets tests answer `gea boards discover` without a port.
  const options = { stdout, stderr, env, stdin, output, prompt, probeSerialDevice: io.probeSerialDevice }

  if (option(parsed, 'debug-fps') !== undefined && !flag(parsed, 'debug')) fail('--debug-fps requires --debug.', ExitCode.usage)
  if (flag(parsed, 'debug-sources') && !flag(parsed, 'debug')) fail('--debug-sources requires --debug with macOS or an ESP32-S3 board.', ExitCode.usage)
  for (const name of ['overrides', 'save-overrides'])
    if (option(parsed, name) !== undefined && !(['run', 'dev', 'simulate'].includes(command) && flag(parsed, 'debug'))) fail(`--${name} requires gea run --debug.`, ExitCode.usage)

  if (command === 'build' && flag(parsed, 'debug')) {
    const target = option(parsed, 'target', '')
    const app = webApp(ctx, parsed, rest, cwd)
    const { nativeDebugBuildOf, buildBoardDebug, sourceDebuggingRequested } = await import('./debugger.mjs')
    if (option(parsed, 'debug-sources') !== undefined) sourceDebuggingRequested(parsed, env)
    if (target === 'macos' || (!target && !option(parsed, 'board') && process.platform === 'darwin' && app.targets?.macos && !declaresBoardTarget(app))) {
      if (option(parsed, 'debug-fps') !== undefined) fail('--debug-fps currently requires --debug with an ESP32 board.', ExitCode.usage)
      const built = nativeDebugBuildOf(app, 'macos', env, { sources: option(parsed, 'debug-sources', true) !== false })
      const { runMacos } = await import('./macos/adapter.mjs')
      return runMacos({ app: built.app, env: built.env, dryRun: flag(parsed, 'dry-run'), stdout })
    }
    if (target && knownPlatforms.includes(target) && target !== 'esp32') fail('--debug builds support native macOS and ESP32 targets.', ExitCode.usage)
    return buildBoardDebug({ ctx, parsed, rest, options, app })
  }

  if (['run', 'dev', 'simulate'].includes(command) && flag(parsed, 'debug')) {
    const target = option(parsed, 'target', '')
    if (option(parsed, 'board') || target === 'esp32') {
      const { runBoardDebug } = await import('./debugger.mjs')
      return runBoardDebug({ ctx, parsed, rest, options, app: webApp(ctx, parsed, rest, cwd) })
    }
    if ((target && !['web', 'macos'].includes(target)) || option(parsed, 'renderer', 'dom') !== 'dom') {
      fail('--debug supports the DOM runtime, native macOS, and ESP32 boards over USB.', ExitCode.usage)
    }
    if (option(parsed, 'debug-fps') !== undefined) fail('--debug-fps currently requires --debug with an ESP32 board.', ExitCode.usage)
    const app = webApp(ctx, parsed, rest, cwd)
    const debugTarget = target || (command === 'run' && process.platform === 'darwin' && app.targets?.macos ? 'macos' : 'web')
    if (flag(parsed, 'debug-sources') && debugTarget !== 'macos') fail('--debug-sources requires --debug with macOS or an ESP32-S3 board.', ExitCode.usage)
    if (option(parsed, 'debug-sources') !== undefined) {
      const { sourceDebuggingRequested } = await import('./debugger.mjs')
      sourceDebuggingRequested(parsed, env)
    }
    const { runDebug } = await import('./debugger.mjs')
    return runDebug({ app, env, dryRun: flag(parsed, 'dry-run'), stdout, port: option(parsed, 'port', 5181), debugPort: option(parsed, 'debug-port', 9222), target: debugTarget, open: option(parsed, 'open', true) !== false, sources: option(parsed, 'debug-sources', true) !== false, overrides: option(parsed, 'overrides'), saveOverrides: option(parsed, 'save-overrides') })
  }

  // Xbox is both a platform and a concrete built-in UWP target.
  const target = option(parsed, 'target', '')
  if (target === 'inkapp' && command === 'setup') {
    const { installPacker } = await import('./inkapp/setup.mjs')
    return installPacker(stdout)
  }
  if (target === 'inkapp' && ['build', 'run', 'simulate'].includes(command)) {
    const { buildInkApp } = await import('./inkapp/adapter.mjs')
    return buildInkApp({ app: webApp(ctx, parsed, rest, cwd), parsed, cwd, env, stdout, run: command !== 'build' })
  }
  if (command === 'prerender') {
    const app = resolveRequestedApp(ctx, parsed, rest)
    const { prerender } = await import('./prerender.mjs')
    return prerender({ app, parsed, cwd, env, stdout })
  }
  // Raspberry Pi OS builds a real SDL native executable. Running/deploying is
  // intentionally not implicit in this build-only platform adapter.
  if (command === 'build' && target === 'raspberry-pi-os') {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (!app?.targets?.['raspberry-pi-os']) fail(app ? `'${app.id}' does not declare gea.targets.raspberry-pi-os.` : 'No app selected.', ExitCode.usage)
    const { runLinux } = await import('./linux/adapter.mjs')
    return runLinux({ app, env, dryRun: flag(parsed, 'dry-run'), stdout })
  }
  // macOS never reaches board selection: it has no alias and no catalog entry,
  // so an app declaring `targets.macos` is the whole configuration -- and on a
  // Mac a bare `gea build` inside such an app's folder is the command a user
  // actually types. It is only the whole configuration when there is no board
  // to pick, though: an app that also declares esp32/rp2350/geaos keeps board
  // selection for a bare `gea build`, so the command still reports which board
  // it needs rather than quietly producing a .app in place of firmware. For those
  // apps the Mac build is the documented `gea build --target macos`.
  // `gea run` is the same selection followed by launching the built .app.
  if ((command === 'build' || command === 'run') && (target === 'macos' || (!target && !option(parsed, 'board')))) {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (app?.targets?.macos && (target === 'macos' || (process.platform === 'darwin' && !declaresBoardTarget(app)))) {
      const { runMacos } = await import('./macos/adapter.mjs')
      return runMacos({ app, env, dryRun: flag(parsed, 'dry-run'), stdout, run: command === 'run' })
    }
    if (target === 'macos') {
      fail(app ? `'${app.id}' does not declare gea.targets.macos.` : 'No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
    }
  }
  // Windows mirrors macOS: a platform, not a board, driven by one script that
  // ships inside @geastack/windows. `gea build --target windows` works on any
  // host; a bare `gea build` on a Windows machine means the Windows build for
  // an app whose only desktop target is Windows. `gea run --target windows`
  // builds and then launches the executable.
  if ((command === 'build' || command === 'run') && (target === 'windows' || (command === 'build' && !target && !option(parsed, 'board')))) {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (app?.targets?.windows && (target === 'windows' || (process.platform === 'win32' && !declaresBoardTarget(app)))) {
      const { runWindows } = await import('./windows/adapter.mjs')
      return runWindows({ app, env, dryRun: flag(parsed, 'dry-run'), stdout, run: command === 'run' })
    }
    if (target === 'windows') {
      fail(app ? `'${app.id}' does not declare gea.targets.windows.` : 'No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
    }
    // A bare build of an app whose only native targets are desktop platforms
    // this host is not (a Windows-only app on a Mac, a Mac-only app on Linux)
    // has nothing to select: falling into board selection would report a
    // missing --board for an app that declares no board at all.
    if (command === 'build' && !target && app && !declaresBoardTarget(app) && (app.targets?.macos || app.targets?.windows || app.targets?.ios || app.targets?.tvos || app.targets?.watchos)) {
      const desktop = ['macos', 'windows', 'ios', 'tvos', 'watchos'].filter((platform) => app.targets?.[platform])
      fail(`'${app.id}' declares no target that builds on this host by default. Pass --target ${desktop.join(' or --target ')}.`, ExitCode.usage)
    }
  }
  // iOS and tvOS share the UIKit build script in @geastack/apple.
  // Both use an explicit target and default to the platform's simulator.
  if ((command === 'build' || command === 'run') && ['ios', 'tvos'].includes(target)) {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (!app?.targets?.[target]) {
      fail(app ? `'${app.id}' does not declare gea.targets.${target}.` : 'No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
    }
    const { runIos } = await import('./ios/adapter.mjs')
    return runIos({ app, platform: target, env, dryRun: flag(parsed, 'dry-run'), stdout, mode: option(parsed, 'mode', ''), run: command === 'run' })
  }
  // watchOS has its own SwiftUI shell and script in @geastack/apple, and like
  // iOS it is never a host default: the target is explicit and the simulator
  // is the default destination.
  if ((command === 'build' || command === 'run') && target === 'watchos') {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (!app?.targets?.watchos) {
      fail(app ? `'${app.id}' does not declare gea.targets.watchos.` : 'No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
    }
    const { runWatchos } = await import('./watchos/adapter.mjs')
    return runWatchos({ app, env, dryRun: flag(parsed, 'dry-run'), stdout, mode: option(parsed, 'mode', ''), run: command === 'run' })
  }
  // Pebble is driven by one script inside @geastack/pebble, like iOS inside
  // @geastack/apple, and like iOS it is never a host default. `gea build
  // --target pebble` produces the .pbw; `gea run --target pebble` installs it on
  // the emery emulator, or on a watch through the phone at `--phone <ip>`.
  if ((command === 'build' || command === 'run') && target === 'pebble') {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (!app?.targets?.pebble) {
      fail(app ? `'${app.id}' does not declare gea.targets.pebble.` : 'No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
    }
    const { runPebble } = await import('./pebble/adapter.mjs')
    return runPebble({ app, env, dryRun: flag(parsed, 'dry-run'), stdout, phone: option(parsed, 'phone', ''), run: command === 'run' })
  }
  if ((command === 'build' || command === 'run') && target === 'android') {
    const app = parsed.options.app || rest[0] ? findAppById(ctx, String(parsed.options.app || rest[0])) : findCurrentApp(cwd)
    if (!app?.targets?.android) {
      fail(app ? `'${app.id}' does not declare gea.targets.android.` : 'No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
    }
    const { runAndroid } = await import('./android/adapter.mjs')
    return runAndroid({ app, env, dryRun: flag(parsed, 'dry-run'), stdout, serial: option(parsed, 'serial', ''), run: command === 'run' })
  }
  // DOM is the default web development and emulator runtime. The embedded
  // framebuffer simulator remains available through simulate --renderer wasm.
  if ((command === 'dev' || command === 'build') && (target === 'web' || (!target && command === 'dev'))) {
    const app = webApp(ctx, parsed, rest, cwd)
    const { runWebBuild, runWebDev } = await import('./web/adapter.mjs')
    const shared = { app, env, dryRun: flag(parsed, 'dry-run'), stdout }
    if (command === 'dev') return runWebDev({ ...shared, port: option(parsed, 'port', '') })
    return runWebBuild({ ...shared, outDir: option(parsed, 'out-dir', '') })
  }
  if (command === 'simulate') {
    const app = webApp(ctx, parsed, rest, cwd)
    const renderer = option(parsed, 'renderer', 'dom')
    if (!['dom', 'wasm'].includes(renderer)) fail(`Unknown renderer '${renderer}'. Use dom or wasm.`, ExitCode.usage)
    for (const key of ['width', 'height', 'dpr', 'zoom']) {
      const value = option(parsed, key)
      if (value !== undefined && (typeof value === 'boolean' || !Number.isFinite(Number(value)) || Number(value) <= 0)) {
        fail(`--${key} must be a positive number.`, ExitCode.usage)
      }
    }
    const { runSimulate } = await import('./web/adapter.mjs')
    return runSimulate({
      renderer,
      ctx,
      app,
      env,
      dryRun: flag(parsed, 'dry-run'),
      stdout,
      port: option(parsed, 'port', ''),
      open: option(parsed, 'open', true) !== false,
      view: {
        width: option(parsed, 'width', ''),
        height: option(parsed, 'height', ''),
        dpr: option(parsed, 'dpr', ''),
        zoom: option(parsed, 'zoom', '')
      }
    })
  }
  if (target && target !== 'xbox' && knownPlatforms.includes(target) && ['build', 'flash', 'run', 'monitor', 'ota'].includes(command)) {
    if (target === 'esp32' || target === 'rp2350' || target === 'geaos') {
      fail(`--target ${target} names a platform; pass --board <alias> (gea boards list) or --target <target id> (gea targets list).`, ExitCode.usage)
    }
    fail(`The ${target} build is not driven by gea; run its build script in the ${target} target project.`, ExitCode.usage)
  }

  switch (command) {
    case 'config':
      return configCommand(ctx, parsed, rest, options)
    case 'doctor':
      return doctorCommand(ctx, parsed, rest, options)
    case 'setup':
      return option(parsed, 'board') || option(parsed, 'target')
        ? buildCommand(ctx, { ...parsed, options: { ...parsed.options, 'configure-only': true } }, rest, options)
        : runSetupWizard(ctx, parsed, options)
    case 'chips':
      return runChips(ctx, parsed, rest, options)
    case 'build':
      return buildCommand(ctx, parsed, rest, options)
    case 'clean':
      return cleanCommand(ctx, parsed, rest, options)
    case 'flash':
      return flashCommand(ctx, parsed, rest, options, { monitor: flag(parsed, 'monitor') })
    case 'run':
      return flashCommand(ctx, parsed, rest, options, { monitor: true })
    case 'monitor':
      return monitorCommand(ctx, parsed, rest, options)
    case 'logs':
    case 'tail':
      return logsCommand(ctx, parsed, rest, options)
    case 'screenshot':
      return screenshotCommand(ctx, parsed, rest, options)
    case 'ota':
      return otaCommand(ctx, parsed, rest, options)
    case 'devctl':
      return devctlCommand(ctx, parsed, rest, options)
    case 'app':
      return appCommand(ctx, parsed, rest, options)
    case 'apps':
      return appsCommand(ctx, parsed, rest, options)
    case 'boards':
      return boardsCommand(ctx, parsed, rest, options)
    case 'targets':
      return targetsCommand(ctx, parsed, rest, options)
    case 'heap-report':
      return heapReportCommand(ctx, parsed, rest, options)
    case 'list':
      return legacyList(ctx, parsed, rest, options)
    case 'inspect':
      return appsCommand(ctx, parsed, ['inspect', ...rest], options)
    default:
      if (geaosDeviceActions.has(command)) return geaosDeviceCommand(ctx, parsed, [command, ...rest], options)
      stderr(`Unknown command: ${command}`)
      stdout(usage())
      return 1
  }
}

function legacyList(ctx, parsed, rest, options) {
  const subject = rest[0] || 'apps'
  if (subject === 'apps') return appsCommand(ctx, parsed, ['list'], options)
  if (subject === 'targets') return targetsCommand(ctx, parsed, ['list'], options)
  if (subject === 'boards') return boardsCommand(ctx, parsed, ['list'], options)
  fail(`Unknown list subject '${subject}'. Expected apps, targets, or boards.`, ExitCode.usage)
}

// The web target has no board and no catalogue entry, so an app id -- or the
// folder you are standing in -- is the whole selection. Same rule the rest of
// the CLI uses, stated once because three commands share it.
function webApp(ctx, parsed, rest, cwd) {
  const requested = parsed.options.app || rest[0]
  const app = requested ? findAppById(ctx, String(requested)) : findCurrentApp(cwd)
  if (!app) fail('No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
  return app
}

function usage() {
  return `gea ${version}

${heading('Usage:')}
  gea create <name>                              scaffold a new Gea project
  gea setup [--board <alias>]                    guided board setup, or configure a board's build
  gea doctor [--json] [--strict]                 check packages and toolchains

${heading('Run on this machine (no board needed):')}
  gea run [app] --debug [--debug-port N]        live tree/CSS in Chrome DevTools [--target macos|web|esp32] [--board alias] [--attach] [--debug-fps 1..120] [--debug-sources] [--overrides file] [--save-overrides file]
  gea prerender [app] --out file.png             native PNG [--target macos|windows|raspberry-pi-os] [--width W --height H --dpr D] [--frame N | --at TIME] [--fps N] [--reuse]
  gea prerender [app] --out file.mp4 --end TIME  video export [--start TIME] [--fps N] [--quality 1..10]
  gea prerender [app] --frames-dir DIR --end TIME  PNG sequence [--start TIME] [--fps N]
  gea simulate [app] [--port N]                  DOM emulator with HMR [--renderer dom|wasm] [--no-open] [--width W --height H --dpr D --zoom Z]
  gea dev [app] [--port N]                       real DOM + CSS dev server with HMR  (same as --target web)
  gea run --target inkapp [app] [--no-open]      build and launch the local X4 Pro emulator
  gea setup --target inkapp                       install the pinned XTOS packager (requires uv for builds)
  gea build --target inkapp [app] [--out-dir d]  compile a static Gea UI to an X4 Pro .xtapp
  gea build --target web [app] [--out-dir d]     build the app as a real web app

${heading('Native desktop, mobile and watch apps (scripts ship in @geastack/apple, @geastack/windows and @geastack/pebble):')}
  gea build --target raspberry-pi-os [app]       build an SDL Linux native executable (no launch)
  gea build --target macos [app]                 build a Mac .app (a bare gea build does this on a Mac for a Mac-only app)
  gea run --target macos [app]                   build, then open the Mac .app
  gea build --target ios [app] [--mode simulator|device]   generate the Xcode project and build the iOS .app
  gea build --target tvos [app] [--mode simulator|device]  build the tvOS .app
  gea run --target tvos [app] [--mode simulator|device]    install and launch on Apple TV or its simulator
  gea run --target ios [app] [--mode simulator|device]     build, then install and launch on a simulator or iPhone
  gea build --target watchos [app] [--mode simulator|device]  build the watch-only Apple Watch .app
  gea run --target watchos [app] [--mode simulator|device]    install and launch on an Apple Watch or its simulator
  gea build|run --target android [app] [--serial <adb-serial>]  build a native APK, or install and launch it
  gea build|run --target windows [app]           build (and launch) the Windows executable
  gea build --target pebble [app]                build a Pebble Time 2 app (.pbw); needs the Pebble SDK
  gea run --target pebble [app] [--phone <ip>]   build, then install on the emery emulator or a watch via its phone

${heading('Build and deploy (device commands take --board <alias>, see gea boards list; with one registered board it can be left out):')}
  gea config --board <alias> [--app <id>]        effective build settings and their origins (JSON)
  gea build --board <alias> [--app <id>]         build firmware (ESP-IDF / Pico SDK / geaos)  [--verbose] [--output file.bin]
  gea flash --board <alias> [--app <id>]         build + flash over USB   [--monitor] [--manual-boot] [--no-reset] [--flash-baud N]
      --slot ota_N [--image file]                stage an app image into an OTA slot only
      --slot-image ota_N=file ...                provision several prebuilt images
      --erase-all                               erase all internal ESP32 flash before a full firmware write
      --erase-slot ota_N | --restore-boot        slot maintenance
      --merged-image <file>                      write a complete ESP32 image at 0x0
  gea run --board <alias> [--app <id>]           build + flash + serial monitor
  gea ota --board <alias> [--app <id>]           build + OTA: BLE when the app enables it, else WiFi (transports.ota.host)  [--monitor]
      --transport ble [--device name]            BLE OTA (macOS)
      --slot ota_N [--boot] [--reboot] | --erase-slot ota_N
  gea clean --board <alias> [--app <id>]         remove build artifacts

${heading('Device access:')}
  gea logs --board <alias> [--follow]            log stream (WiFi when the board has an IP, else USB)  [--transport auto|usb|wifi]
  gea monitor --board <alias>                    raw USB serial monitor  [--timestamps] [--log-file f]
  gea screenshot [file.png] --board <alias>      grab the screen  [--transport auto|usb|wifi]
  gea devctl <verb> ... --board <alias>          GEADEV device control (gea devctl help)
  gea app build|install|list|remove --board <alias>  installable apps on a GeaOS Home (gea app help)

${heading('Catalogs:')}
  gea apps list|inspect|pack|index|launcher|icons|icon-sheet|apple-icons
  gea boards list|show|add|set|remove|rename|discover  (gea boards help)
  gea targets list|show <id>
  gea chips ...                                  custom board composition from the chip catalog
  gea heap-report [logs...] [--out file] [--map elf.map]

Global options: --project <dir>  --boards-config <file>  --global|--local (boards writes)  --dry-run  --json  --verbose (or GEA_VERBOSE=1: stream build logs)
Board aliases: ~/.geastack/boards.json (this machine) + <project>/.gea/boards.json (overrides)`
}
