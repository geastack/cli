import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { CliError, ExitCode } from '../src/errors.mjs'
import { esp32BinaryDir } from '../src/esp32/build.mjs'
import { runGea } from '../src/gea.mjs'
import { formatCommand } from '../src/run.mjs'
import { onPath } from '../src/toolchain.mjs'
import { capture, cliRoot, createFakeToolchain, createFixture, readJson, scriptedPrompt, writeExecutable, writeJson } from './helpers/fixture.mjs'

function hasExitCode(error, code) {
  return error.exitCode === code
}

// Printed commands are shell-quoted by the CLI (formatCommand), so a host path
// with backslashes is quoted where a POSIX one is not. Paths handed to CMake
// carry forward slashes on every host.
const cmakePath = (file) => file.split(path.sep).join('/')

test('help, version, and unknown command behavior are stable', async () => {
  const help = capture()
  assert.equal(await runGea(['help'], help.io), 0)
  assert.match(help.out.join('\n'), /gea doctor/)
  assert.match(help.out.join('\n'), /gea ota/)
  assert.match(help.out.join('\n'), /gea devctl/)

  const version = capture()
  assert.equal(await runGea(['--version'], version.io), 0)
  assert.match(version.out[0], /^\d+\.\d+\.\d+$/)

  const unknown = capture()
  assert.equal(await runGea(['nope'], unknown.io), 1)
  assert.match(unknown.err.join('\n'), /Unknown command: nope/)
})

test('gea create scaffolds and installs through the main CLI', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-main-create-'))
  const out = capture()

  assert.equal(await runGea([
    'create', 'Panel',
    '--dir', path.join(tmp, 'panel'),
    '--starter', 'empty',
    '--targets', 'esp32',
    '--dry-run'
  ], { ...out.io, cwd: tmp }), 0)

  assert.match(out.out.join('\n'), /npm install/)
  assert.equal(readJson(path.join(tmp, 'panel/package.json')).gea.targets.esp32, true)
})

test('gea create help presents the guided command', async () => {
  const out = capture()

  assert.equal(await runGea(['create', '--help'], out.io), 0)
  assert.match(out.out.join('\n'), /gea create <name>/)
  assert.match(out.out.join('\n'), /Run without options for guided setup/)
})

test('apps, targets and boards are listed from the current npm project', async (t) => {
  const fixture = createFixture(t)

  const apps = capture()
  await runGea(['apps', 'list'], { ...apps.io, cwd: fixture.root })
  assert.deepEqual(apps.out, ['bad-app', 'watch', 'web-only'])

  const esp32Apps = capture()
  await runGea(['apps', 'list', '--target', 'esp32'], { ...esp32Apps.io, cwd: fixture.root })
  assert.deepEqual(esp32Apps.out, ['watch'])

  const targets = capture()
  await runGea(['targets', 'list'], { ...targets.io, cwd: fixture.root })
  assert.deepEqual(targets.out.map((line) => line.split('\t')[0]), ['esp32-s3', 'esp32-s3-touch-amoled-2.06', 'geaos', 'rp2350-tufty-2350'])
  assert.match(targets.out[1], new RegExp(`\tesp32-idf\t${escapeRegex(fixture.esp32Target)}$`))

  const boards = capture()
  await runGea(['boards', 'list', '--json'], { ...boards.io, cwd: fixture.root, env: fixture.env })
  assert.equal(JSON.parse(boards.out.join('\n')).amoled.target, 'esp32-s3-touch-amoled-2.06')

  const current = capture()
  await runGea(['apps', 'inspect', '--json'], { ...current.io, cwd: path.join(fixture.appDir, 'nested') })
  const app = JSON.parse(current.out.join('\n'))
  assert.equal(app.id, 'watch')
  assert.equal(app.entry, 'index.tsx')
  assert.equal(app.root, fixture.appDir, 'a root is the app\'s absolute directory, not a path relative to something else')

  const fromRoot = capture()
  await runGea(['apps', 'inspect', 'watch', '--json'], { ...fromRoot.io, cwd: fixture.root })
  assert.equal(JSON.parse(fromRoot.out.join('\n')).root, fixture.appDir)

  const shell = capture()
  await runGea(['apps', 'inspect', 'watch', '--format', 'shell'], { ...shell.io, cwd: fixture.root })
  assert.deepEqual(shell.out, [`${fixture.appDir}\tindex.tsx\tgea\tWatch`], 'the tab-separated form the Apple build scripts parse; field 1 is the absolute app directory')

  const cmake = capture()
  await runGea(['apps', 'inspect', 'watch', '--format', 'cmake'], { ...cmake.io, cwd: fixture.root })
  assert.deepEqual(cmake.out, [`${fixture.appDir};index.tsx;gea`])

  const legacy = capture()
  await runGea(['list', 'apps'], { ...legacy.io, cwd: fixture.root })
  assert.deepEqual(legacy.out, ['bad-app', 'watch', 'web-only'])
})

test('chips catalog can compose and edit an app-local custom board', async (t) => {
  const fixture = createFixture(t)
  const definitionPath = path.join(fixture.appDir, '.gea/targets/my-board.json')
  writeJson(definitionPath, {
    id: 'my-board',
    extends: 'esp32-s3',
    adapter: 'esp32-idf',
    mcu: 'esp32s3',
    buses: {},
    chips: {}
  })
  writeJson(path.join(fixture.appDir, '.gea/boards.json'), {
    'my-board': {
      target: 'my-board',
      targetDefinition: 'targets/my-board.json',
      appPlatform: 'esp32'
    }
  })

  const listed = capture()
  await runGea(['chips', 'list'], { ...listed.io, cwd: fixture.appDir })
  assert.match(listed.out.join('\n'), /co5300\tdisplay/)

  const added = capture()
  await runGea([
    'chips', 'add', 'co5300', '--board', 'my-board',
    '--set', 'co5300.width=410',
    '--set', 'co5300.height=502',
    '--set', 'co5300.pins.cs=12',
    '--set', 'co5300.pins.pclk=11',
    '--set', 'co5300.pins.data0=4',
    '--set', 'co5300.pins.data1=5',
    '--set', 'co5300.pins.data2=6',
    '--set', 'co5300.pins.data3=7',
    '--set', 'co5300.pins.reset=8'
  ], { ...added.io, cwd: fixture.appDir })
  let definition = readJson(definitionPath)
  assert.deepEqual(definition.chips.display, {
    driver: 'co5300',
    interface: 'qspi',
    width: 410,
    height: 502,
    spiHost: 'spi2',
    pins: { cs: 12, pclk: 11, data0: 4, data1: 5, data2: 6, data3: 7, reset: 8, te: null }
  })

  const prompt = scriptedPrompt(['15', '14', '9', '38'])
  await runGea(['chips', 'add', 'ft3168', '--board', 'my-board'], {
    ...capture().io,
    prompt,
    cwd: fixture.appDir
  })
  definition = readJson(definitionPath)
  assert.deepEqual(definition.buses.i2c, { sda: 15, scl: 14 })
  assert.equal(definition.chips.touch.driver, 'ft3168')
  assert.equal(definition.chips.touch.pins.interrupt, 38)

  await runGea(['chips', 'remove', 'ft3168', '--board', 'my-board'], { ...capture().io, cwd: fixture.appDir })
  definition = readJson(definitionPath)
  assert.equal(definition.chips.touch, undefined)

  await assert.rejects(
    runGea([
      'chips', 'add', 'ft3168', '--board', 'my-board',
      '--set', 'i2c.sda=15',
      '--set', 'i2c.scl=14',
      '--set', 'ft3168.pins.reset=12',
      '--set', 'ft3168.pins.interrupt=38'
    ], { ...capture().io, cwd: fixture.appDir }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /GPIO 12 is assigned/.test(error.message)
  )
  definition = readJson(definitionPath)
  assert.equal(definition.chips.touch, undefined)

  await assert.rejects(
    runGea(['chips', 'add', 'rm690b0', '--board', 'my-board'], { ...capture().io, cwd: fixture.appDir }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.targetUnavailable)
  )
})

function gea(args, fixture, extra = {}) {
  const out = capture()
  return runGea(args, { ...out.io, cwd: fixture.appDir, env: fixture.env, ...extra }).then((code) => ({ code, out: out.out.join('\n'), err: out.err.join('\n') }))
}

test('an app-declared CSS device pixel ratio reaches both the layout define and the font cache variable', async (t) => {
  const fixture = createFixture(t)
  const manifestPath = path.join(fixture.appDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.gea.cssDevicePixelRatio = 2
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const dry = await gea(['build', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(dry.code, 0, dry.err)
  // The board declares its own font ratio with a non-FORCE cache set, so this
  // -D wins; the layout ratio rides along with the app's defines because those
  // are applied to the whole native build, framework sources included.
  assert.match(dry.out, /-DGEA_EMBEDDED_CSS_DEVICE_PIXEL_RATIO=2\.0/)
  assert.match(dry.out, /-DGEA_EMBEDDED_APP_DEFINES=GEA_EMBEDDED_CSS_LAYOUT_DEVICE_PIXEL_RATIO=2\.0/)
})

test('an app that declares no CSS device pixel ratio passes neither flag', async (t) => {
  const fixture = createFixture(t)
  const dry = await gea(['build', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(dry.code, 0, dry.err)
  assert.doesNotMatch(dry.out, /DEVICE_PIXEL_RATIO/)
})

test('build configures and builds the app in its own ESP-IDF build directory', async (t) => {
  const fixture = createFixture(t)
  const buildDir = fixture.buildDir('esp32-s3-touch-amoled-2.06', 'watch')
  // What CMake is told: on Windows the short directory buildDir links to.
  const binaryDir = esp32BinaryDir(buildDir, fixture.env)

  const dry = await gea(['build', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(dry.code, 0)
  // The fixture PATH keeps the system directories, which hold ccache on some hosts.
  const ccache = onPath('ccache', fixture.env)
  const configureHead = formatCommand([
    fixture.python, path.join(fixture.env.IDF_PATH, 'tools', 'idf.py'), ...(ccache ? ['--ccache'] : []), '-G', 'Ninja',
    '-B', cmakePath(binaryDir), `-DSDKCONFIG=${cmakePath(binaryDir)}/sdkconfig`, `-DSDKCONFIG_DEFAULTS=${cmakePath(fixture.esp32Target)}/sdkconfig.defaults`,
    '-DIDF_TARGET=esp32s3', `-DGEA_BUILD_CONFIG_FILE=${cmakePath(binaryDir)}/gea-build-config.cmake`, `-DGEA_BUILD_CONFIG_JSON=${cmakePath(binaryDir)}/gea-build-config.json`
  ])
  // A board without buttons clears the variable, so a reconfigure drops a header an earlier board generated.
  // RTC=0 and WEBSOCKET=0: the fixture analyzer reports `audio;fetch`; WebRTC and the WebSocket client link
  // only for an analyzed `rtc` / `websocket` binding, and a disabled WebSocket also reaches the C++ as a define.
  const configureTail = formatCommand([
    '-DGEA_BOARD_BUTTONS_DIR=', '-DGEA_EMBEDDED_APP=watch', `-DGEA_EMBEDDED_APP_META=${cmakePath(fixture.appDir)};index.tsx;gea`,
    '-DGEA_EMBEDDED_APP_DEFINES=GEA_EMBEDDED_WEBSOCKET_DISABLED=1',
    // Every app-native input is passed, empty included, so CMake drops a cached value the app no longer sets.
    '-DGEA_EMBEDDED_APP_LDFRAGMENTS=', '-DGEA_EMBEDDED_APP_COMPONENT_DIRS=', '-DGEA_EMBEDDED_APP_COMPONENT_REQUIRES=',
    '-DGEA_EMBEDDED_APP_LINK_OPTIONS=', '-DGEA_EMBEDDED_APP_EMBED_FILES=', '-DGEA_EMBEDDED_APP_PARTITION_DATA=',
    '-DGEA_EMBEDDED_APP_GEATSC_PLUGINS=',
    '-DGEA_EMBEDDED_CAPABILITY_NETWORK=1', '-DGEA_EMBEDDED_CAPABILITY_BLE=0', '-DGEA_EMBEDDED_CAPABILITY_AUDIO=1',
    '-DGEA_EMBEDDED_CAPABILITY_WEBSOCKET=0',
    '-DGEA_EMBEDDED_CAPABILITY_CAMERA=0', '-DGEA_EMBEDDED_CAPABILITY_DEVICE_IO=1', '-DGEA_EMBEDDED_CAPABILITY_RTC=0', '-DGEA_EMBEDDED_CAPABILITY_H264=1', 'reconfigure'
  ])
  assert.match(dry.out, new RegExp(`^${escapeRegex(configureHead)} -DGEA_BUILD_CONFIG_HASH=[a-f0-9]{64} ${escapeRegex(configureTail)}$`, 'm'))
  assert.match(dry.out, new RegExp(`^${escapeRegex(formatCommand(['cmake', '--build', binaryDir, '--parallel', '8']))}$`, 'm'))
  if (!ccache) assert.doesNotMatch(dry.out, /--ccache/, 'ccache is only passed when it is on PATH')
  assert.equal(fs.existsSync(path.join(buildDir, 'CMakeCache.txt')), false, 'dry-run never configures')
  // Preparation still happens in dry-run so the printed command is real.
  assert.match(fs.readFileSync(path.join(buildDir, 'sdkconfig'), 'utf8'), /^CONFIG_ESP_MAIN_TASK_STACK_SIZE=32768$/m)
  assert.match(fs.readFileSync(path.join(buildDir, 'apps/watch/wifi_config.h'), 'utf8'), /GEA_EMBEDDED_WIFI_EARLY_CONNECT 0/)

  const real = await gea(['build', '--board', 'amoled'], fixture)
  assert.equal(real.code, 0, real.err)
  const calls = fixture.calls()
  const configure = calls.find((line) => / reconfigure$/.test(line))
  assert.ok(configure, `expected a reconfigure call, got:\n${calls.join('\n')}`)
  assert.match(configure, /-DGEA_EMBEDDED_APP=watch/)
  assert.ok(calls.some((line) => line === `cmake --build ${binaryDir} --parallel 8`), calls.join('\n'))
  assert.ok(fs.existsSync(path.join(buildDir, 'gea_embedded.bin')))
  assert.equal(fs.readFileSync(path.join(buildDir, '.gea-configure-args'), 'utf8').includes('-DGEA_EMBEDDED_APP=watch'), true)

  // A second build with the same inputs skips reconfigure entirely.
  fs.rmSync(fixture.callLog)
  const again = await gea(['build', '--board', 'amoled', '--jobs', '2'], fixture, { env: { ...fixture.env, GEA_IDF_JOBS: '2' } })
  assert.equal(again.code, 0)
  const second = fixture.calls().filter((line) => !line.includes('idf_tools.py export') && !line.startsWith('compiler '))
  assert.deepEqual(second, [`cmake --build ${binaryDir} --parallel 2`])

  // CMake lists app sources at configure time, so a file added afterwards
  // has to trigger a reconfigure or it is never compiled.
  fs.rmSync(fixture.callLog)
  fs.writeFileSync(path.join(fixture.appDir, 'App.tsx'), 'export const added = 1\n')
  const grown = await gea(['build', '--board', 'amoled'], fixture)
  assert.equal(grown.code, 0, grown.err)
  assert.ok(fixture.calls().some((line) => / reconfigure$/.test(line)), 'a new source file reconfigures')
})

test('--board can be omitted when exactly one board is registered', async (t) => {
  const fixture = createFixture(t)

  // The fixture home registers amoled and amoled-wifi, so the choice is ambiguous.
  await assert.rejects(
    gea(['build', '--dry-run'], fixture),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /amoled, amoled-wifi/.test(error.message)
  )

  const single = path.join(fixture.root, 'one-board.json')
  writeJson(single, { amoled: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf' } })
  const dry = await gea(['build', '--dry-run', '--boards-config', single], fixture)
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /-DGEA_EMBEDDED_APP=watch/)
})

test('a bare `gea build` only means macOS for an app with no board to pick', async (t) => {
  const fixture = createFixture(t)
  // The fixture's `watch` declares both macos and esp32, so `gea build` in its
  // folder is asking for a board -- naming the ambiguity, not building a .app.
  installFakeApple(fixture.appDir)
  await assert.rejects(
    gea(['build', '--dry-run'], fixture),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /amoled, amoled-wifi/.test(error.message)
  )

  // --target macos is how such an app asks for the Mac build, on any host.
  const explicit = await gea(['build', '--target', 'macos', '--dry-run'], fixture)
  assert.equal(explicit.code, 0, explicit.err)
  assert.match(explicit.out, new RegExp(`^${escapeRegex(formatCommand(['bash', resolvedAppleScript(fixture.appDir, 'macos'), 'watch']))}$`, 'm'))

  // `gea run` is the same build followed by opening the .app it produced.
  const launch = await gea(['run', '--target', 'macos', '--dry-run'], fixture)
  assert.equal(launch.code, 0, launch.err)
  assert.match(launch.out, new RegExp(`^${escapeRegex(formatCommand(['bash', resolvedAppleScript(fixture.appDir, 'macos'), 'watch']))}$`, 'm'))
  assert.match(launch.out, /^open .*dist[\\/]macos[\\/]watch[\\/].+\.app'?$/m)

  // An app with no board-driven target has nothing to select, so on a Mac the
  // bare build is the Mac build.
  const macOnly = path.join(fixture.root, 'apps/mac-only')
  fs.mkdirSync(macOnly, { recursive: true })
  fs.writeFileSync(path.join(macOnly, 'index.tsx'), 'export const value = 1\n')
  writeJson(path.join(macOnly, 'package.json'), {
    name: '@fixture/mac-only',
    private: true,
    gea: { id: 'mac-only', name: 'Mac Only', entry: 'index.tsx', runtime: 'gea', targets: { web: true, macos: true } }
  })
  installFakeApple(macOnly)
  if (process.platform === 'darwin') {
    const bare = await gea(['build', '--dry-run'], fixture, { cwd: macOnly })
    assert.equal(bare.code, 0, bare.err)
    assert.match(bare.out, new RegExp(`^${escapeRegex(formatCommand(['bash', resolvedAppleScript(macOnly, 'macos'), 'mac-only']))}$`, 'm'))
  } else {
    // Off a Mac the same app has no default target at all.
    await assert.rejects(
      gea(['build', '--dry-run'], fixture, { cwd: macOnly }),
      (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /--target macos/.test(error.message)
    )
  }
})

test('`gea build --target ios` runs the iOS target script from @geastack/apple', async (t) => {
  const fixture = createFixture(t)
  const iosApp = path.join(fixture.root, 'apps/phone')
  fs.mkdirSync(iosApp, { recursive: true })
  fs.writeFileSync(path.join(iosApp, 'index.tsx'), 'export const value = 1\n')
  writeJson(path.join(iosApp, 'package.json'), {
    name: '@fixture/phone',
    private: true,
    gea: { id: 'phone', name: 'Phone', entry: 'index.tsx', runtime: 'gea', targets: { ios: true } }
  })

  // The package is resolved from the app, so an app without it is told to
  // install it rather than handed a path inside somebody else's node_modules.
  await assert.rejects(
    gea(['build', '--target', 'ios', '--dry-run'], fixture, { cwd: iosApp }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.missingDependency) && /@geastack\/apple is not installed/.test(error.message)
  )

  // An explicit override belongs to this command's environment, just as the
  // dependency lookup does. It must not resolve from the parent process instead.
  const overrideApp = path.join(fixture.root, 'apple-override')
  installFakeApple(overrideApp)
  const appleRoot = path.join(overrideApp, 'node_modules', '@geastack', 'apple')
  const overridden = await gea(['build', '--target', 'ios', '--dry-run'], fixture, {
    cwd: iosApp,
    env: { ...fixture.env, GEA_APPLE_ROOT: appleRoot }
  })
  assert.equal(overridden.code, 0, overridden.err)
  assert.match(overridden.out, new RegExp(`${escapeRegex(formatCommand([path.join(appleRoot, 'targets', 'ios', 'build-ios.sh'), 'phone', 'simulator']))}$`, 'm'))
  installFakeApple(iosApp)

  // The simulator is the default destination; --mode picks the device build.
  const iosScript = formatCommand([resolvedAppleScript(iosApp, 'ios')])
  const simulator = await gea(['build', '--target', 'ios', '--dry-run'], fixture, { cwd: iosApp })
  assert.equal(simulator.code, 0, simulator.err)
  assert.match(simulator.out, new RegExp(`${escapeRegex(iosScript)} phone simulator$`, 'm'))
  const device = await gea(['build', '--target', 'ios', '--mode', 'device', '--dry-run'], fixture, { cwd: iosApp })
  assert.equal(device.code, 0, device.err)
  assert.match(device.out, new RegExp(`${escapeRegex(iosScript)} phone device$`, 'm'))
  await assert.rejects(
    gea(['build', '--target', 'ios', '--mode', 'watch', '--dry-run'], fixture, { cwd: iosApp }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /--mode watch/.test(error.message)
  )

  // `gea run --target ios` is the same script without the skip-launch switch.
  const run = await gea(['run', '--target', 'ios', '--dry-run'], fixture, { cwd: iosApp })
  assert.equal(run.code, 0, run.err)
  assert.match(run.out, new RegExp(`${escapeRegex(iosScript)} phone simulator$`, 'm'))
  const built = await gea(['build', '--target', 'ios'], fixture, { cwd: iosApp })
  assert.equal(built.code, 0, built.err)

  // A bare `gea build` has no default for an iOS-only app: simulator or device
  // is the user's choice, so the command names the target it needs.
  await assert.rejects(
    gea(['build', '--dry-run'], fixture, { cwd: iosApp }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /--target ios/.test(error.message)
  )
  // An app that does not declare the target is refused the same way as macOS.
  await assert.rejects(
    gea(['build', '--target', 'ios', '--dry-run'], fixture, { cwd: path.join(fixture.root, 'apps/web-only') }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /does not declare gea.targets.ios/.test(error.message)
  )
})

test('`gea build --target watchos` runs the watchOS target script from @geastack/apple', async (t) => {
  const fixture = createFixture(t)
  const watchApp = path.join(fixture.root, 'apps/wrist')
  fs.mkdirSync(watchApp, { recursive: true })
  fs.writeFileSync(path.join(watchApp, 'index.tsx'), 'export const value = 1\n')
  writeJson(path.join(watchApp, 'package.json'), {
    name: '@fixture/wrist',
    private: true,
    gea: { id: 'wrist', name: 'Wrist', entry: 'index.tsx', runtime: 'gea', targets: { watchos: true } }
  })

  await assert.rejects(
    gea(['build', '--target', 'watchos', '--dry-run'], fixture, { cwd: watchApp }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.missingDependency) && /targets watchOS but @geastack\/apple is not installed/.test(error.message)
  )
  installFakeApple(watchApp)

  // The simulator is the default destination; --mode picks the device build.
  const watchScript = formatCommand([resolvedAppleScript(watchApp, 'watchos')])
  const simulator = await gea(['build', '--target', 'watchos', '--dry-run'], fixture, { cwd: watchApp })
  assert.equal(simulator.code, 0, simulator.err)
  assert.match(simulator.out, new RegExp(`${escapeRegex(watchScript)} wrist simulator$`, 'm'))
  const device = await gea(['build', '--target', 'watchos', '--mode', 'device', '--dry-run'], fixture, { cwd: watchApp })
  assert.equal(device.code, 0, device.err)
  assert.match(device.out, new RegExp(`${escapeRegex(watchScript)} wrist device$`, 'm'))
  await assert.rejects(
    gea(['build', '--target', 'watchos', '--mode', 'phone', '--dry-run'], fixture, { cwd: watchApp }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /--mode phone is not a valid destination for watchOS/.test(error.message)
  )
  const run = await gea(['run', '--target', 'watchos', '--dry-run'], fixture, { cwd: watchApp })
  assert.equal(run.code, 0, run.err)
  assert.match(run.out, new RegExp(`${escapeRegex(watchScript)} wrist simulator$`, 'm'))
  const built = await gea(['build', '--target', 'watchos'], fixture, { cwd: watchApp })
  assert.equal(built.code, 0, built.err)

  // A watch-only app has no host default either.
  await assert.rejects(
    gea(['build', '--dry-run'], fixture, { cwd: watchApp }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /--target watchos/.test(error.message)
  )
  await assert.rejects(
    gea(['build', '--target', 'watchos', '--dry-run'], fixture, { cwd: path.join(fixture.root, 'apps/web-only') }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /does not declare gea.targets.watchos/.test(error.message)
  )
})

test('`gea build --target windows` runs the Windows target script from @geastack/windows', async (t) => {
  const fixture = createFixture(t)
  // `watch` declares windows alongside its boards; the explicit target is how
  // such an app asks for the Windows build, on any host.
  installFakeWindows(fixture.appDir)
  const explicit = await gea(['build', '--target', 'windows', '--dry-run'], fixture)
  assert.equal(explicit.code, 0, explicit.err)
  assert.match(explicit.out, /build-windows\.mjs'? watch$/m)
  // `gea run --target windows` builds and launches.
  const run = await gea(['run', '--target', 'windows', '--dry-run'], fixture)
  assert.equal(run.code, 0, run.err)
  assert.match(run.out, /build-windows\.mjs'? watch --run$/m)
  // Compiler plugins the app depends on are handed to the build.
  await assert.rejects(
    gea(['build', '--target', 'windows', '--dry-run'], fixture, { cwd: path.join(fixture.root, 'apps/web-only') }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /does not declare gea.targets.windows/.test(error.message)
  )

  // An app with no board-driven target and no other desktop target: on a
  // Windows machine the bare build is the Windows build.
  const winOnly = path.join(fixture.root, 'apps/win-only')
  fs.mkdirSync(winOnly, { recursive: true })
  fs.writeFileSync(path.join(winOnly, 'index.tsx'), 'export const value = 1\n')
  writeJson(path.join(winOnly, 'package.json'), {
    name: '@fixture/win-only',
    private: true,
    gea: { id: 'win-only', name: 'Win Only', entry: 'index.tsx', runtime: 'gea', targets: { web: true, windows: true } }
  })
  installFakeWindows(winOnly)
  if (process.platform === 'win32') {
    const bare = await gea(['build', '--dry-run'], fixture, { cwd: winOnly })
    assert.equal(bare.code, 0, bare.err)
    assert.match(bare.out, /build-windows\.mjs'? win-only$/m)
  } else {
    // Off Windows the same app has no default target at all.
    await assert.rejects(
      gea(['build', '--dry-run'], fixture, { cwd: winOnly }),
      (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /--target windows/.test(error.message)
    )
  }
})

// @geastack/windows ships the Win32 target; like the Apple package it is
// resolved from the app's own dependencies.
function installFakeWindows(appDir) {
  const root = path.join(appDir, 'node_modules', '@geastack', 'windows')
  writeJson(path.join(root, 'package.json'), { name: '@geastack/windows', version: '0.1.0' })
  fs.mkdirSync(path.join(root, 'targets', 'win32'), { recursive: true })
  fs.writeFileSync(path.join(root, 'targets', 'win32', 'build-windows.mjs'), 'process.exit(0)\n')
}

// @geastack/apple ships the macOS target; the adapter resolves it from the
// app's own dependencies, so it is installed per app.
function installFakeApple(appDir) {
  const root = path.join(appDir, 'node_modules', '@geastack', 'apple')
  writeJson(path.join(root, 'package.json'), { name: '@geastack/apple', version: '0.1.0' })
  writeExecutable(appleScript(appDir, 'macos'), '#!/usr/bin/env bash\nexit 0\n')
  writeExecutable(appleScript(appDir, 'ios'), '#!/usr/bin/env bash\nexit 0\n')
  writeExecutable(appleScript(appDir, 'watchos'), '#!/usr/bin/env bash\nexit 0\n')
}

function appleScript(appDir, platform) {
  return path.join(appDir, 'node_modules', '@geastack', 'apple', 'targets', platform, `build-${platform}.sh`)
}

// The script as the adapter finds it: through the app's module resolution,
// which resolves symlinks (a macOS temp dir under /var is /private/var).
function resolvedAppleScript(appDir, platform) {
  return fs.realpathSync(appleScript(appDir, platform))
}

test('flash writes bootloader, app, partition table and otadata over USB and then monitors', async (t) => {
  const fixture = createFixture(t)
  const buildDir = fixture.buildDir('esp32-s3-touch-amoled-2.06', 'watch')
  assert.equal((await gea(['build', '--board', 'amoled'], fixture)).code, 0)

  const dry = await gea(['flash', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /Flashing over USB on <usb serial USB123>/)
  assert.doesNotMatch(dry.out, /--erase-all/)
  const wipe = await gea(['flash', '--board', 'amoled', '--no-build', '--erase-all', '--dry-run'], fixture)
  assert.equal(wipe.code, 0, wipe.err)
  assert.match(wipe.out, /write-flash --erase-all --flash-mode/)
  for (const flags of [['--erase-all=false'], ['--erase-all', '--slot', 'ota_1'], ['--erase-all', '--restore-boot']]) {
    await assert.rejects(gea(['flash', '--board', 'amoled', ...flags, '--dry-run'], fixture), /full firmware flashes only/)
  }
  const esptool = dry.out.split('\n').find((line) => line.includes('-m esptool'))
  assert.ok(esptool, dry.out)
  assert.match(esptool, /-m esptool -p '<usb serial USB123>' --chip esp32s3 --before default-reset --after watchdog-reset -b 921600 write-flash --flash-mode dio --flash-freq 80m --flash-size 16MB/)
  assert.match(esptool, new RegExp(commandText(
    '0x0', path.join(buildDir, 'bootloader', 'bootloader.bin'), '0x10000', path.join(buildDir, 'gea_embedded.bin'),
    '0x8000', path.join(buildDir, 'partition_table', 'partition-table.bin'), '0xd000', path.join(buildDir, 'ota_data_initial.bin'))))

  const options = await gea(['flash', '--board', 'amoled', '--port', fixture.fakePort, '--manual-boot', '--no-reset', '--flash-baud', '460800', '--dry-run'], fixture)
  assert.equal(options.code, 0, options.err)
  assert.match(options.out, /Manual boot mode: hold BOOT/)
  assert.match(options.out, new RegExp(`${commandText('-p', fixture.fakePort)} --chip esp32s3 --before no-reset --after no-reset -b 460800 write-flash`))

  const manual = await gea(['flash', '--board', 'amoled-manual', '--dry-run'], fixture)
  assert.match(manual.err, /power-cycle/i)

  const beforeFlash = fixture.calls().length
  const real = await gea(['flash', '--board', 'amoled', '--port', fixture.fakePort, '--no-build'], fixture)
  assert.doesNotMatch(fixture.calls().slice(beforeFlash).join('\n'), /(?:^|\n)(?:compiler|ninja|cmake) /, '--no-build must flash the existing image without rebuilding')
  assert.equal(real.code, 0, real.err)
  const call = fixture.calls().find((line) => line.includes('-m esptool'))
  assert.ok(call, fixture.calls().join('\n'))
  assert.match(call, new RegExp(`^python -m esptool -p ${escapeRegex(fixture.fakePort)} --chip esp32s3 --before default-reset --after watchdog-reset -b 921600 write-flash`))

  const monitor = await gea(['run', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(monitor.code, 0, monitor.err)
  assert.match(monitor.out, /-m esptool/)
  assert.match(monitor.out, /\[dry-run\] usb device: usb serial USB123/)
})

test('a manifest partition table, not the board\'s, is what the flash writes -- payloads included', async (t) => {
  const fixture = createFixture(t)
  const buildDir = fixture.buildDir('esp32-s3-touch-amoled-2.06', 'watch')
  const manifestPath = path.join(fixture.appDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.gea.targets.esp32 = {
    partitions: {
      nvs: { type: 'data', subtype: 'nvs', size: '24K', offset: '0x9000' },
      otadata: { type: 'data', subtype: 'ota', size: '0x2000', offset: '0xf000' },
      ota_0: { type: 'app', subtype: 'ota_0', size: '4M', offset: '0x20000' },
      ota_1: { type: 'app', subtype: 'ota_1', size: '4M', offset: '0x420000' },
      models: { type: 'data', subtype: '0x40', size: '256K', offset: '0x820000', data: 'build/models.bin' }
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const library = path.join(fixture.appDir, 'build', 'models.bin')
  fs.mkdirSync(path.dirname(library), { recursive: true })
  fs.writeFileSync(library, 'profile library')

  assert.equal((await gea(['build', '--board', 'amoled'], fixture)).code, 0)
  assert.match(fs.readFileSync(path.join(buildDir, 'gea-partitions/partitions.csv'), 'utf8'), /^models, data, 0x40, 0x820000, 256K, $/m)

  const flash = await gea(['flash', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(flash.code, 0, flash.err)
  assert.match(flash.out, /Writing 1 data partition payload\(s\): models\./)
  const esptool = flash.out.split('\n').find((line) => line.includes('-m esptool'))
  assert.ok(esptool, flash.out)
  // The app's offsets: ota_0 at 0x20000 where the board's static table says
  // 0x10000, otadata at 0xf000 where it says 0xd000.
  assert.match(esptool, new RegExp(commandText('0x20000', path.join(buildDir, 'gea_embedded.bin'))))
  assert.match(esptool, new RegExp(commandText('0xf000', path.join(buildDir, 'ota_data_initial.bin'))))
  assert.match(esptool, new RegExp(commandText('0x820000', library)))

  // Slot geometry reads the same table.
  const erase = await gea(['flash', '--board', 'amoled', '--erase-slot', 'ota_1', '--dry-run'], fixture)
  assert.equal(erase.code, 0, erase.err)
  assert.match(erase.out, /erase-region 0x420000 4194304/)

  // Mode, frequency and size come from the build too, not from the board
  // catalog: an app whose sdkconfig declares a 32MB chip writes past the
  // catalog's 16MB, and esptool refuses that unless it is told.
  fs.writeFileSync(path.join(buildDir, 'flasher_args.json'), JSON.stringify({ flash_settings: { flash_mode: 'qio', flash_freq: '120m', flash_size: '32MB' } }))
  const configured = await gea(['flash', '--board', 'amoled', '--no-build', '--dry-run'], fixture)
  assert.equal(configured.code, 0, configured.err)
  assert.match(configured.out, /write-flash --flash-mode qio --flash-freq 120m --flash-size 32MB/)

  // A payload the app never produced is named before esptool runs.
  fs.rmSync(library)
  await assert.rejects(
    gea(['flash', '--board', 'amoled', '--dry-run'], fixture),
    (error) => error instanceof CliError && /Payload for partition 'models' not found/.test(error.message)
  )
})

test('flash slot management: erase, stage into a slot, and restore boot metadata', async (t) => {
  const fixture = createFixture(t)
  const image = path.join(fixture.root, 'other.bin')
  fs.writeFileSync(image, 'x')

  const erase = await gea(['flash', '--board', 'amoled', '--erase-slot', 'ota_1', '--dry-run'], fixture)
  assert.equal(erase.code, 0, erase.err)
  assert.match(erase.out, /erase-region 0x210000 2097152/)

  const stage = await gea(['flash', '--board', 'amoled', '--image', image, '--slot', '1', '--dry-run'], fixture)
  assert.equal(stage.code, 0, stage.err)
  assert.match(stage.out, new RegExp(`write-flash --flash-mode dio --flash-freq 80m --flash-size 16MB ${commandText('0x210000', image)}`))

  const built = await gea(['build', '--board', 'amoled'], fixture)
  assert.equal(built.code, 0, built.err)
  const restore = await gea(['flash', '--board', 'amoled', '--restore-boot', '--dry-run'], fixture)
  assert.equal(restore.code, 0, restore.err)
  const otadata = path.join(fixture.buildDir('esp32-s3-touch-amoled-2.06', 'watch'), 'ota_data_initial.bin')
  assert.match(restore.out, new RegExp(`write-flash .* ${commandText('0xd000', otadata)}$`, 'm'))
  assert.doesNotMatch(restore.out, /gea_embedded\.bin/)
})

test('ota uploads the built image over WiFi and BLE OTA runs the swift helper', async (t) => {
  const fixture = createFixture(t)
  const buildDir = fixture.buildDir('esp32-s3-touch-amoled-2.06', 'watch')
  assert.equal((await gea(['build', '--board', 'amoled'], fixture)).code, 0)

  const wifi = await gea(['ota', '--board', 'amoled-wifi', '--dry-run'], fixture)
  assert.equal(wifi.code, 0, wifi.err)
  assert.match(wifi.out, new RegExp(`^POST http://10\\.0\\.0\\.5:8080/ota <- ${escapeRegex(path.join(buildDir, 'gea_embedded.bin'))}$`, 'm'))

  const host = await gea(['ota', '--board', 'amoled', '--host', '10.0.0.9', '--slot', 'ota_1', '--boot', '--dry-run'], fixture)
  assert.equal(host.code, 0, host.err)
  assert.match(host.out, /http:\/\/10\.0\.0\.9:8080\/ota\?slot=ota_1&boot=1&reboot=0/)

  await assert.rejects(gea(['ota', '--board', 'amoled', '--dry-run'], fixture), /transports\.ota\.host/)
  // --port is a USB serial port; passing it to a Wi-Fi OTA is named, not ignored.
  await assert.rejects(gea(['ota', '--board', 'amoled-wifi', '--port', '10.0.0.9', '--dry-run'], fixture), /--host/)

  const ble = await gea(['ota', '--board', 'amoled', '--transport', 'ble', '--dry-run'], fixture)
  assert.equal(ble.code, 0, ble.err)
  assert.match(ble.out, /-DGEA_EMBEDDED_CAPABILITY_BLE=1/)
  assert.match(ble.out, new RegExp(commandText('swift', path.join(cliRoot, 'src', 'ble', 'ble-ota.swift'), path.join(buildDir, 'gea_embedded.bin'))))

  // An app created with BLE updates enabled does not need --transport.
  const manifestPath = path.join(fixture.appDir, 'package.json')
  const manifest = readJson(manifestPath)
  writeJson(manifestPath, { ...manifest, gea: { ...manifest.gea, ota: { ble: true } } })
  const implied = await gea(['ota', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(implied.code, 0, implied.err)
  assert.match(implied.out, /ble-ota\.swift/)
})

test('logs and screenshots pick WiFi when the board has an address, USB otherwise', async (t) => {
  const fixture = createFixture(t)

  const explicit = await gea(['logs', '--board', 'amoled', '--host', '10.0.0.5', '--follow', '--dry-run'], fixture)
  assert.match(explicit.out, /\[dry-run\] wifi device: 10\.0\.0\.5/)

  const auto = await gea(['logs', '--board', 'amoled-wifi', '--dry-run'], fixture)
  assert.match(auto.out, /\[dry-run\] wifi device: 10\.0\.0\.5/)

  const shot = await gea(['screenshot', 'shot.png', '--board', 'amoled-wifi', '--dry-run'], fixture)
  assert.match(shot.out, /\[dry-run\] wifi device: 10\.0\.0\.5/)

  const serial = await gea(['screenshot', 'shot.png', '--board', 'amoled', '--dry-run'], fixture)
  assert.match(serial.out, /\[dry-run\] usb device: usb serial USB123/)

  const forced = await gea(['logs', '--board', 'amoled-wifi', '--transport', 'usb', '--dry-run'], fixture)
  assert.match(forced.out, /\[dry-run\] usb device: usb serial USB123/)

  const hbm = await gea(['devctl', 'hbm', 'on', '--board', 'amoled-wifi', '--dry-run'], fixture)
  assert.match(hbm.out, /\[dry-run\] wifi device: 10\.0\.0\.5/)

  await assert.rejects(gea(['logs', '--board', 'amoled', '--transport', 'ble'], fixture), (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage))
  await assert.rejects(gea(['logs'], fixture), /--board/)
})

test('rp2350 boards build with the Pico SDK toolchain and flash a UF2', async (t) => {
  const fixture = createFixture(t)
  const dry = await gea(['build', '--board', 'tufty', '--dry-run'], fixture, { env: { ...fixture.env, PICO_SDK_PATH: '/pico-sdk', PICO_TOOLCHAIN_PATH: '/arm' } })
  assert.equal(dry.code, 0, dry.err)
  const buildDir = path.join(fixture.appDir, '.gea/build/rp2350-tufty-2350')
  // The cmake on the fixture PATH (cmake.exe on Windows).
  const configureHead = commandText(fixture.cmake, '-S', path.join(fixture.installed('targets'), 'targets', 'rp2350-tufty-2350'), '-B', buildDir,
    `-DGEA_BUILD_CONFIG_FILE=${path.join(buildDir, 'gea-build-config.cmake')}`, `-DGEA_BUILD_CONFIG_JSON=${path.join(buildDir, 'gea-build-config.json')}`)
  const configureTail = commandText(
    '-DGEA_EMBEDDED_APP_DEFINES=', '-DGEA_EMBEDDED_APP=watch',
    `-DGEA_EMBEDDED_APP_META=${fixture.appDir};index.tsx;gea`, '-DGEA_EMBEDDED_APP_GEATSC_PLUGINS='
  )
  assert.match(dry.out, new RegExp(`^${configureHead} -DGEA_BUILD_CONFIG_HASH=[a-f0-9]{64} ${configureTail}$`, 'm'))
  const config = JSON.parse(fs.readFileSync(path.join(fixture.appDir, '.gea/build/rp2350-tufty-2350/gea-build-config.json'), 'utf8'))
  assert.equal(config.platform, 'rp2350')
  assert.equal(config.board, 'rp2350-tufty-2350')
  assert.match(dry.out, new RegExp(`^${commandText(fixture.cmake, '--build', buildDir, '--target', 'gea_rp2350_tufty_2350_app')}$`, 'm'))
})

test('setup builds a known target in configure-only mode and can write a local board alias', async (t) => {
  const fixture = createFixture(t)
  const routed = await gea(['setup', '--board', 'amoled', '--dry-run'], fixture)
  assert.equal(routed.code, 0, routed.err)
  assert.match(routed.out, /Configuring target esp32s3/)
  assert.match(routed.out, new RegExp(`${commandText(path.join(fixture.env.IDF_PATH, 'tools', 'idf.py'))} .* reconfigure$`, 'm'))
  assert.doesNotMatch(routed.out, /cmake --build/)

  const out = capture()
  // known board, amoled, alias, connected over USB (the one detected device
  // is taken without asking for its serial), no OTA host, save, no ESP-IDF install.
  // "y" is not a host, so the wizard asks again before accepting an empty answer.
  const prompt = scriptedPrompt(['1', 'waveshare-amoled-206', 'desk-amoled', 'y', 'y', '', 'y', 'n'])
  await runGea(['setup', '--dry-run'], {
    ...out.io,
    prompt,
    cwd: fixture.appDir,
    env: { ...fixture.env, GEA_SERIAL_DEVICES: '/dev/cu.usbmodem101|ESP32-S3 USB/JTAG|USB123' }
  })

  // The fixture project has no .gea/boards.json, so a new alias joins the
  // machine-wide config in HOME.
  assert.equal(fs.existsSync(path.join(fixture.appDir, '.gea/boards.json')), false)
  const boards = readJson(path.join(fixture.root, '.geastack/boards.json'))
  assert.equal(boards['desk-amoled'].target, 'esp32-s3-touch-amoled-2.06')
  assert.equal(boards['desk-amoled'].transports.usbSerial.serial, 'USB123')
  assert.equal(boards.amoled.target, 'esp32-s3-touch-amoled-2.06', 'existing home aliases survive')
  assert.match(out.out.join('\n'), /Ready: gea flash --board desk-amoled --monitor/)
})

test('custom setup composes a flash-ready target from the chip catalog', async (t) => {
  const fixture = createFixture(t)
  const tools = createFakeToolchain(t)
  // A generated project carries an (empty) .gea/boards.json, so the custom
  // board and its target definition are written next to it.
  writeJson(path.join(fixture.appDir, '.gea/boards.json'), {})
  const out = capture()
  const prompt = scriptedPrompt([
    '2', 'from-scratch', '1',
    '1', '410', '502', '1', '12', '11', '4', '5', '6', '7', '8', '13',
    '1', '15', '14', '9', '38',
    '1',
    '1',
    '1', '16', '41', '45', '40', '42', '46',
    // I/O expander: the last choice is "None / configure later".
    '2',
    'y', '2', '1', '3',
    'y', '0', '1',
    'y',
    'y'
  ])
  await runGea(['setup', '--dry-run'], {
    ...out.io,
    prompt,
    cwd: fixture.appDir,
    env: { ...tools.env, ...fixture.env, PATH: `${tools.bin}${path.delimiter}${fixture.env.PATH}`, GEA_SERIAL_DEVICES: '/dev/cu.usbmodem101|ESP32-S3 USB/JTAG|USB123' }
  })

  const boards = readJson(path.join(fixture.appDir, '.gea/boards.json'))
  assert.equal(boards['from-scratch'].target, 'from-scratch')
  assert.equal(boards['from-scratch'].targetDefinition, 'targets/from-scratch.json')
  assert.equal(boards['from-scratch'].transports.usbSerial.serial, 'USB123')

  const definition = readJson(path.join(fixture.appDir, '.gea/targets/from-scratch.json'))
  assert.equal(definition.extends, 'esp32-s3')
  assert.equal(definition.chips.display.driver, 'co5300')
  assert.equal(definition.chips.touch.driver, 'ft3168')
  assert.equal(definition.chips.power.driver, 'axp2101')
  assert.equal(definition.chips.imu.driver, 'qmi8658')
  assert.equal(definition.chips.audio.driver, 'es8311')
  assert.deepEqual(definition.buses.i2c, { sda: 15, scl: 14 })
  assert.deepEqual(definition.storage.microSD.pins, { clk: 2, cmd: 1, data0: 3 })
  assert.equal(definition.controls.launcherButton.pin, 0)
  assert.match(out.out.join('\n'), /Ready: gea flash --board from-scratch --monitor/)

  // The custom target is materialized into the build directory and handed to CMake.
  const built = await gea(['build', '--board', 'from-scratch', '--dry-run'], fixture)
  assert.equal(built.code, 0, built.err)
  // CMake is told the directory it builds in, which on Windows is the short
  // one the app's build directory links to.
  const customDir = path.join(esp32BinaryDir(path.join(fixture.appDir, '.gea/build/from-scratch/app-builds/watch'), fixture.env), 'gea-custom-target')
  assert.match(built.out, new RegExp(commandText(`-DGEA_BOARD_DEFINITION=${cmakePath(path.join(fixture.appDir, '.gea/targets/from-scratch.json'))}`, `-DGEA_CUSTOM_TARGET_DIR=${cmakePath(customDir)}`)))
  assert.match(fs.readFileSync(path.join(customDir, 'board.h'), 'utf8'), /\.cs = GPIO_NUM_12/)
  assert.match(fs.readFileSync(path.join(customDir, 'target.cmake'), 'utf8'), /GEA_EMBEDDED_DISPLAY_WIDTH=410/)
})

test('build rejects invalid manifests, incompatible boards, and platform names', async (t) => {
  const fixture = createFixture(t)

  await assert.rejects(
    gea(['build', '--board', 'amoled', '--dry-run'], fixture, { cwd: fixture.badAppDir }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /gea.entry does not exist/.test(error.message)
  )
  await assert.rejects(
    gea(['build', '--board', 'amoled', '--dry-run'], fixture, { cwd: path.join(fixture.root, 'apps/web-only') }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.targetUnavailable)
  )
  await assert.rejects(
    gea(['ota', '--board', 'amoled', '--transport', 'serial'], fixture),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.usage) && /transport/.test(error.message)
  )
  await assert.rejects(
    gea(['build', '--board', 'amoled', '--dry-run'], fixture, { env: { ...fixture.env, IDF_PATH: '', IDF_PYTHON_ENV_PATH: '', HOME: fixture.root } }),
    (error) => error instanceof CliError && hasExitCode(error, ExitCode.missingDependency) && /ESP-IDF/.test(error.message)
  )
})

test('Android build and run select APK build and device modes', async (t) => {
  const fixture = createFixture(t)
  const app = path.join(fixture.root, 'apps/tablet')
  const androidRoot = path.join(fixture.root, 'android')
  const script = path.join(androidRoot, 'targets/android/build-android.sh')
  fs.mkdirSync(app, { recursive: true })
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.writeFileSync(script, '')
  fs.writeFileSync(path.join(app, 'index.tsx'), '')
  fs.writeFileSync(path.join(app, 'bridge.cpp'), '')
  writeJson(path.join(app, 'package.json'), {
    gea: { id: 'tablet', entry: 'index.tsx', targets: { android: { nativeSources: ['bridge.cpp'] } } }
  })
  const options = { cwd: app, env: { ...fixture.env, GEA_ANDROID_ROOT: androidRoot } }
  const build = await gea(['build', '--target', 'android', '--dry-run'], fixture, options)
  const run = await gea(['run', '--target', 'android', '--serial', 'tablet-serial', '--dry-run'], fixture, options)
  assert.equal(build.out.trim(), formatCommand(['bash', script, 'tablet', 'build']))
  assert.equal(run.out.trim(), formatCommand(['bash', script, 'tablet', 'device', '--serial', 'tablet-serial']))
})

test('doctor requires npm packages while platform tools are optional', async (t) => {
  const fixture = createFixture(t)
  const tools = createFakeToolchain(t)
  const out = capture()
  const code = await runGea(['doctor', '--json'], { ...out.io, cwd: fixture.appDir, env: { ...fixture.env, PATH: `${tools.bin}${path.delimiter}${fixture.env.PATH}` } })
  const result = JSON.parse(out.out.join('\n'))

  assert.equal(code, 0)
  assert.equal(result.ok, true)
  assert.equal(result.checks.find(check => check.name === '@geastack/targets').ok, true)
  assert.equal(result.checks.find(check => check.name === 'ESP-IDF v6.0.2').ok, true)
  assert.equal(result.checks.find(check => check.name === 'ESP-IDF python env').ok, true)
  assert.equal(result.checks.find(check => check.name === 'ninja').ok, true)
  assert.equal(result.checks.find(check => check.name === 'ccache').ok, onPath('ccache', { PATH: `${tools.bin}${path.delimiter}${fixture.env.PATH}` }))
  assert.equal(result.checks.find(check => check.name === 'ccache').required, false)
})

test('doctor fails closed for invalid board configuration', async (t) => {
  const fixture = createFixture(t, { invalidBoardsJson: true })
  const out = capture()
  const code = await runGea(['doctor', '--json'], { ...out.io, cwd: fixture.root, env: { PATH: '', HOME: fixture.root } })
  assert.equal(code, ExitCode.missingDependency)
  assert.equal(JSON.parse(out.out.join('\n')).ok, false)
})

test('setup --esp-idf resolves the pinned default (never the stale v6.0.1) and accepts the fixture\'s installed 6.0.2', async (t) => {
  const fixture = createFixture(t)
  const s31 = fakeS31EspIdf(fixture)
  const found = await gea(['setup', '--esp-idf'], fixture, { prompt: scriptedPrompt([]) })
  assert.equal(found.code, 0, found.err)
  assert.match(found.out, /ESP-IDF found: 6\.0\.2 at /)
  assert.match(found.out, new RegExp(`ESP-IDF 6\\.2-dev for the ESP32-S31 found: 6\\.2\\.0 at ${escapeRegex(s31)}`))
  assert.doesNotMatch(found.out, /6\.0\.1/)
})

test('setup --esp-idf also installs the ESP32-S31\'s ESP-IDF master line next to the stable one', async (t) => {
  const fixture = createFixture(t)
  const install = await gea(['setup', '--esp-idf', '--dry-run'], fixture, { prompt: scriptedPrompt([]) })
  assert.equal(install.code, 0, install.err)
  assert.match(install.out, /ESP-IDF found: 6\.0\.2 at /, 'the stable install is left alone')
  const idfDir = path.join(fixture.root, 'esp32', 'esp-idf-v6.2-dev')
  assert.match(install.out, new RegExp(`${commandText('git', 'clone', '-b', 'master', '--recursive', 'https://github.com/espressif/esp-idf.git', idfDir)}$`, 'm'))
  const installer = path.join(idfDir, process.platform === 'win32' ? 'install.bat' : 'install.sh')
  assert.match(install.out, new RegExp(`${commandText(installer, 'esp32s31')}$`, 'm'))
})

test('an explicit master install gets the ESP32-S31 tools too, and skips the separate S31 line', async (t) => {
  const fixture = createFixture(t)
  const idfDir = path.join(fixture.root, 'esp-idf-v6.2-dev')
  const install = await gea(['setup', '--esp-idf', '--idf-version', 'master', '--idf-dir', idfDir, '--dry-run'], fixture, {
    prompt: scriptedPrompt([])
  })
  assert.equal(install.code, 0, install.err)
  assert.match(install.out, new RegExp(`${commandText('git', 'clone', '-b', 'master', '--recursive', 'https://github.com/espressif/esp-idf.git', idfDir)}$`, 'm'))
  const installer = path.join(idfDir, process.platform === 'win32' ? 'install.bat' : 'install.sh')
  assert.match(install.out, new RegExp(`${commandText(installer, 'esp32,esp32s3,esp32p4,esp32s31')}$`, 'm'))
  assert.doesNotMatch(install.out, /esp32[\\/]esp-idf-v6\.2-dev/, 'no second clone into the default S31 directory')
})

test('setup wizard: --idf-version overrides GEA_ESP_IDF_VERSION, which overrides the pin, and the menu describes the resolved version', async (t) => {
  const fixture = createFixture(t)
  const out = capture()
  fakeS31EspIdf(fixture)
  const prompt = scriptedPrompt(['4']) // "Only install/check ESP-IDF toolchain"
  const code = await runGea(['setup'], {
    ...out.io,
    prompt,
    cwd: fixture.appDir,
    env: { ...fixture.env, GEA_ESP_IDF_VERSION: 'v6.0.0' }
  })
  assert.equal(code, 0)
  assert.match(prompt.questions.join('\n'), /Installs or verifies ESP-IDF v6\.0\.0\./)
  assert.match(out.out.join('\n'), /ESP-IDF found: 6\.0\.2 at /, 'an installed 6.0.2 still satisfies a v6.0.0 floor')

  // --idf-version takes precedence over GEA_ESP_IDF_VERSION.
  const winner = await gea(['setup', '--esp-idf', '--idf-version', 'v6.0.4'], fixture, {
    prompt: scriptedPrompt([]),
    env: { ...fixture.env, GEA_ESP_IDF_VERSION: 'v9.9.9' }
  })
  assert.equal(winner.code, 0, winner.err)
  assert.match(winner.out, /ESP-IDF found: 6\.0\.2 at /, 'v6.0.4 shares 6.0.2\'s major.minor, so it is still accepted')
})

test('setup installs the release builds look for, and does not accept a newer one in its place', async (t) => {
  const fixture = createFixture(t)
  fakeS31EspIdf(fixture)
  const out = capture()
  const prompt = scriptedPrompt(['4'])
  const code = await runGea(['setup'], { ...out.io, prompt, cwd: fixture.appDir, env: fixture.env })
  assert.equal(code, 0)
  assert.match(prompt.questions.join('\n'), /Installs or verifies ESP-IDF v6\.0\.2\./)
  assert.match(out.out.join('\n'), /ESP-IDF found: 6\.0\.2 at /)

  // Only a newer release installed where builds search: none would pick it,
  // so setup says what it found and clones the pin.
  const newer = createFixture(t)
  fs.rmSync(path.join(newer.root, 'esp-idf'), { recursive: true })
  const dir = path.join(newer.root, 'esp32', 'esp-idf-v6.1.1')
  fs.mkdirSync(path.join(dir, 'tools', 'cmake'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tools', 'idf.py'), '# fake idf.py\n')
  fs.writeFileSync(path.join(dir, 'tools', 'cmake', 'version.cmake'), 'set(IDF_VERSION_MAJOR 6)\nset(IDF_VERSION_MINOR 1)\nset(IDF_VERSION_PATCH 1)\n')
  const install = await gea(['setup', '--esp-idf', '--dry-run'], newer, {
    prompt: scriptedPrompt([]),
    env: { ...newer.env, IDF_PATH: '', HOME: newer.root, USERPROFILE: newer.root }
  })
  assert.equal(install.code, 0, install.err)
  assert.doesNotMatch(install.out, /ESP-IDF found: 6\.1\.1/)
  assert.match(install.out, /git clone -b v6\.0\.2 /)
})

test('setup wizard reinstalls when the resolved target outgrows what is installed, cloning the resolved tag', async (t) => {
  const fixture = createFixture(t)
  const idfDir = path.join(fixture.root, 'esp-idf-v6.1.0')
  const install = await gea(['setup', '--esp-idf', '--idf-version', 'v6.1.0', '--idf-dir', idfDir, '--dry-run'], fixture, {
    prompt: scriptedPrompt([])
  })
  assert.equal(install.code, 0, install.err)
  assert.match(install.out, new RegExp(`${commandText('git', 'clone', '-b', 'v6.1.0', '--recursive', 'https://github.com/espressif/esp-idf.git', idfDir)}$`, 'm'))
  // ESP-IDF's installer is install.bat on Windows.
  const installer = path.join(idfDir, process.platform === 'win32' ? 'install.bat' : 'install.sh')
  assert.match(install.out, new RegExp(`${commandText(installer, 'esp32,esp32s3,esp32p4')}$`, 'm'))
  assert.match(install.out, new RegExp(`ESP-IDF installed at ${escapeRegex(idfDir)}$`, 'm'))
})

// An installed 6.2-dev checkout where the build looks for the ESP32-S31's
// ESP-IDF; the fixture's IDF_PYTHON_ENV_PATH stands in for its tool venv.
function fakeS31EspIdf(fixture) {
  const dir = path.join(fixture.root, 'esp32', 'esp-idf-v6.2-dev')
  fs.mkdirSync(path.join(dir, 'tools', 'cmake'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tools', 'idf.py'), '# fake idf.py\n')
  fs.writeFileSync(path.join(dir, 'tools', 'cmake', 'version.cmake'), 'set(IDF_VERSION_MAJOR 6)\nset(IDF_VERSION_MINOR 2)\nset(IDF_VERSION_PATCH 0)\n')
  return dir
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// A run of command-line words as the CLI prints them, as a regex source.
function commandText(...parts) {
  return escapeRegex(formatCommand(parts))
}

test('an ESP32 board cannot be configured without an app, and the wizard picks one for the board', async (t) => {
  const fixture = createFixture(t)
  const noApp = capture()
  await assert.rejects(
    runGea(['setup', '--board', 'amoled', '--dry-run'], { ...noApp.io, cwd: fixture.root, env: fixture.env }),
    /builds one app at a time: pass --app <id>.*apps targeting 'amoled': watch/
  )

  // From the project root the wizard cannot infer an app; `watch` is the
  // only one targeting the new board, so it is configured without asking.
  const out = capture()
  const prompt = scriptedPrompt(['1', 'waveshare-amoled-206', 'root-amoled', 'y', '', 'y', 'n'])
  const code = await runGea(['setup', '--dry-run'], {
    ...out.io,
    prompt,
    cwd: fixture.root,
    env: { ...fixture.env, GEA_SERIAL_DEVICES: '/dev/cu.usbmodem101|ESP32-S3 USB/JTAG|USB123' }
  })
  assert.equal(code, 0, out.err.join('\n'))
  const text = out.out.join('\n')
  assert.match(text, /Detected ESP32-S3 USB\/JTAG on \/dev\/cu\.usbmodem101, serial USB123/)
  assert.doesNotMatch(prompt.questions.join('\n'), /USB serial number/)
  assert.match(text, /Initializing board target 'root-amoled' for app 'watch'/)
  assert.match(text, /-DGEA_EMBEDDED_APP=watch/)
  assert.match(text, /Ready: gea flash --board root-amoled --app watch --monitor/)

  // flash from the root, with no app to infer, names the candidates too.
  const flash = capture()
  await assert.rejects(
    runGea(['flash', '--board', 'root-amoled', '--dry-run'], { ...flash.io, cwd: fixture.root, env: fixture.env }),
    /builds one app at a time: pass --app <id>.*apps targeting 'root-amoled': watch/
  )
})

test('a board that is not plugged in is registered without a serial', async (t) => {
  const fixture = createFixture(t)
  const out = capture()
  const prompt = scriptedPrompt(['1', '1', 'later', 'n', '', 'y', 'n'])
  const code = await runGea(['setup', '--dry-run', '--no-initialize'], {
    ...out.io,
    prompt,
    cwd: fixture.appDir,
    env: { ...fixture.env, GEA_SERIAL_DEVICES: '' }
  })
  assert.equal(code, 0, out.err.join('\n'))
  assert.match(out.out.join('\n'), /gea boards discover --save/)
  const boards = readJson(path.join(fixture.root, '.geastack/boards.json'))
  assert.deepEqual(boards.later.transports, {})
})

test('setup does not call a board ready when no app targets it', async (t) => {
  const fixture = createFixture(t)
  const packagePath = path.join(fixture.appDir, 'package.json')
  const packageJson = readJson(packagePath)
  packageJson.gea.targets.esp32 = false
  writeJson(packagePath, packageJson)
  const out = capture()
  const prompt = scriptedPrompt(['1', 'waveshare-amoled-206', 'desk-amoled', 'n', '', 'y', 'n'])
  const code = await runGea(['setup', '--dry-run'], {
    ...out.io,
    prompt,
    cwd: fixture.appDir,
    env: { ...fixture.env, GEA_SERIAL_DEVICES: '' }
  })

  const text = out.out.join('\n')
  assert.equal(code, 0, out.err.join('\n'))
  assert.match(text, /No app in .* targets 'desk-amoled' yet/)
  assert.doesNotMatch(text, /Ready: gea flash/)
  assert.match(text, /Board saved, but not ready to flash yet\. See the note above\./)
  assert.equal(readJson(path.join(fixture.root, '.geastack/boards.json'))['desk-amoled'].target, 'esp32-s3-touch-amoled-2.06')
})

test('setup with no terminal and nothing to configure names the flags instead of crashing', async (t) => {
  const fixture = createFixture(t)
  await assert.rejects(
    gea(['setup'], fixture, { stdin: { isTTY: false } }),
    /needs a terminal.*--board <alias>, --target <id> or --esp-idf/
  )
})

test('read-flash uses the selected serial-less bridge even with another USB board attached', async (t) => {
  const fixture = createFixture(t)
  const port = 'rfc2217://localhost:2217'
  writeJson(path.join(fixture.root, '.geastack', 'boards.json'), {
    bridge: { target: 'esp32-s3-touch-amoled-2.06', adapter: 'esp32-idf', transports: { usbSerial: { port } } }
  })
  const result = await gea(['devctl', 'read-flash', '0', '256', 'header.bin', '--board', 'bridge'], fixture)
  assert.equal(result.code, 0, result.err)
  const read = fixture.calls().find(line => line.includes('read-flash'))
  assert.ok(read?.includes(`-p ${port} `), read)
})
