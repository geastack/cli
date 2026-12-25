import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { parseArgs } from '../src/args.mjs'
import { createContext } from '../src/context.mjs'
import { applySdkconfigPolicy, cmakeValue, ensureConfigured, esp32BinaryDir, esp32BuildDir, linkEsp32BinaryDir, prepareEsp32Build, publishEsp32Output, requireEspIdf } from '../src/esp32/build.mjs'
import { manifestRequestsBleOta, parseAnalysis, resolveAppCapabilities } from '../src/esp32/capabilities.mjs'
import { activateEspIdf, esptoolCommand, findEspIdf, findIdfPythonEnv } from '../src/esp32/idf-env.mjs'
import { DEFAULT_ESP_IDF_VERSION, espIdfVersionForTarget, idfVersionMeetsTarget, idfVersionSatisfiesTarget, resolveEspIdfVersion } from '../src/esp32/idf-version.mjs'
import { flashCompleted, flashOptions } from '../src/esp32/flash.mjs'
import { flashOffsetForBuildImage, loadPartitions, normalizeOtaSlot, partitionByName, sizeToBytes } from '../src/esp32/partitions.mjs'
import { Sdkconfig, prepareBuildLocalSdkconfig, withSdkconfigUnset, withSdkconfigValue } from '../src/esp32/sdkconfig.mjs'
import { quoteCString, wifiConfigContents } from '../src/esp32/wifi-config.mjs'
import { findCurrentApp } from '../src/manifest.mjs'
import { createFixture, venvBinDir } from './helpers/fixture.mjs'

test('CMake arguments carry forward slashes on Windows and are untouched elsewhere', () => {
  assert.equal(cmakeValue('C:\\Users\\me\\app;src/native/main.cpp', 'win32'), 'C:/Users/me/app;src/native/main.cpp')
  assert.equal(cmakeValue('/home/me/app;src/native/main.cpp', 'linux'), '/home/me/app;src/native/main.cpp')
})

test('camera binding enables capture in CMake and component-manager dependency resolution', (t) => {
  const fixture = createFixture(t)
  const compiler = path.join(fixture.installed('compiler'), 'dist/cli.js')
  const original = readFileSync(compiler, 'utf8')
  writeFileSync(compiler, original.replace('bindings=audio;fetch', 'bindings=camera'))
  const ctx = createContext(parseArgs([]), fixture.env, fixture.appDir)
  const app = findCurrentApp(fixture.appDir)
  const selection = {
    target: 'esp32-s3-touch-amoled-2.06', targetDir: fixture.esp32Target,
    idfTarget: 'esp32s3', flashSize: '16MB'
  }
  const camera = prepareEsp32Build({ ctx, selection, app, dryRun: true })
  assert.ok(camera.idfArgs.includes('-DGEA_EMBEDDED_CAPABILITY_CAMERA=1'))
  assert.equal(camera.capabilities.camera, true)
  assert.equal(camera.childEnv.GEA_EMBEDDED_CAPABILITY_CAMERA, undefined)
  writeFileSync(compiler, original)
  const ordinary = prepareEsp32Build({ ctx, selection, app, dryRun: true })
  assert.ok(ordinary.idfArgs.includes('-DGEA_EMBEDDED_CAPABILITY_CAMERA=0'))
  assert.equal(ordinary.capabilities.camera, false)
  assert.equal(ordinary.childEnv.GEA_EMBEDDED_CAPABILITY_CAMERA, undefined)
})

test('RTC follows the RTCPeerConnection binding; explicit H264 exclusion reaches native defines', (t) => {
  const fixture = createFixture(t)
  const compiler = path.join(fixture.installed('compiler'), 'dist/cli.js')
  const original = readFileSync(compiler, 'utf8')
  const ctx = createContext(parseArgs([]), fixture.env, fixture.appDir)
  const app = findCurrentApp(fixture.appDir)
  const selection = {
    target: 'esp32-s3-touch-amoled-2.06', targetDir: fixture.esp32Target,
    idfTarget: 'esp32s3', flashSize: '16MB'
  }
  // A network app that never constructs an RTCPeerConnection links no WebRTC.
  const ordinary = prepareEsp32Build({ ctx, selection, app, dryRun: true })
  assert.equal(ordinary.capabilities.rtc, false)
  assert.ok(ordinary.idfArgs.includes('-DGEA_EMBEDDED_CAPABILITY_RTC=0'))
  assert.equal(ordinary.capabilities.h264, true)
  assert.equal(ordinary.childEnv.GEA_EMBEDDED_CAPABILITY_H264, undefined)
  writeFileSync(compiler, original.replace('bindings=audio;fetch', 'bindings=audio;rtc'))
  const rtc = prepareEsp32Build({ ctx, selection, app, dryRun: true })
  assert.equal(rtc.capabilities.rtc, true)
  assert.equal(rtc.childEnv.GEA_EMBEDDED_CAPABILITY_RTC, undefined)
  assert.ok(rtc.idfArgs.includes('-DGEA_EMBEDDED_CAPABILITY_RTC=1'))
  assert.doesNotMatch(rtc.childEnv.GEA_EMBEDDED_APP_DEFINES ?? '', /GEA_EMBEDDED_RTC_UNUSED/)
  writeFileSync(compiler, original)
  app.defines.push('GEA_EMBEDDED_H264_UNUSED=1')
  const pcmAndJpeg = prepareEsp32Build({ ctx, selection, app, dryRun: true })
  assert.equal(pcmAndJpeg.capabilities.h264, false)
  assert.equal(pcmAndJpeg.childEnv.GEA_EMBEDDED_CAPABILITY_H264, undefined)
  assert.equal(pcmAndJpeg.capabilities.rtc, false)
  assert.equal(pcmAndJpeg.childEnv.GEA_EMBEDDED_CAPABILITY_RTC, undefined)
  assert.ok(pcmAndJpeg.idfArgs.includes('-DGEA_EMBEDDED_CAPABILITY_RTC=0'))
  assert.ok(pcmAndJpeg.idfArgs.includes('-DGEA_EMBEDDED_CAPABILITY_H264=0'))
  assert.match(pcmAndJpeg.childEnv.GEA_EMBEDDED_APP_DEFINES, /GEA_EMBEDDED_H264_UNUSED=1/)
})

test('ESP-IDF activation keeps a single PATH key when the environment spells it Path', (t) => {
  // A Windows environment copied into a plain object carries `Path`, not
  // `PATH`. The activated environment must extend that key rather than add a
  // second one that the child process would pick over it with node and git
  // missing.
  const fixture = createFixture(t)
  const { PATH, ...rest } = fixture.env
  const idf = activateEspIdf({ env: { ...rest, Path: PATH } })
  const pathKeys = Object.keys(idf.env).filter((key) => key.toUpperCase() === 'PATH')
  assert.deepEqual(pathKeys, ['Path'])
  assert.ok(idf.env.Path.startsWith(`${path.join(fixture.env.IDF_PYTHON_ENV_PATH, venvBinDir)}${path.delimiter}/fake/idf-tools/bin${path.delimiter}`))
  assert.ok(idf.env.Path.endsWith(PATH), 'the caller PATH entries survive under the caller spelling')
})

test('ESP-IDF activation runs idf_tools export from the installed python env, never export.sh', (t) => {
  const fixture = createFixture(t)
  assert.equal(findEspIdf(fixture.env), fixture.env.IDF_PATH)
  assert.equal(findIdfPythonEnv(fixture.env.IDF_PATH, fixture.env), fixture.env.IDF_PYTHON_ENV_PATH)
  const idf = activateEspIdf({ env: fixture.env })
  assert.equal(idf.version.full, '6.0.2')
  assert.equal(idf.python, fixture.python)
  assert.equal(idf.env.OPENOCD_SCRIPTS, '/fake/openocd/scripts')
  assert.equal(idf.env.IDF_PATH, fixture.env.IDF_PATH)
  assert.ok(idf.env.PATH.startsWith(`${path.join(fixture.env.IDF_PYTHON_ENV_PATH, venvBinDir)}${path.delimiter}/fake/idf-tools/bin${path.delimiter}`))
  assert.ok(idf.env.PATH.endsWith(fixture.env.PATH), 'the literal $PATH (%PATH% on Windows) placeholder is replaced with the caller PATH')
  assert.deepEqual(esptoolCommand(idf, ['--chip', 'esp32s3']), { command: idf.python, args: ['-m', 'esptool', '--chip', 'esp32s3'] })
  assert.match(fixture.calls().join('\n'), /idf_tools\.py export --format key-value/)
})

test('ESP-IDF discovery keeps stable installs by default and honours a target minimum', (t) => {
  // A preview chip (ESP32-S31) needs IDF master; installing it must not move
  // every other board onto a pre-release toolchain.
  const fixture = createFixture(t)
  const home = path.join(fixture.root, 'idf-home')
  const install = (name, major, minor) => {
    const dir = path.join(home, 'esp32', name)
    mkdirSync(path.join(dir, 'tools', 'cmake'), { recursive: true })
    writeFileSync(path.join(dir, 'tools', 'idf.py'), '')
    writeFileSync(
      path.join(dir, 'tools', 'cmake', 'version.cmake'),
      `set(IDF_VERSION_MAJOR ${major})\nset(IDF_VERSION_MINOR ${minor})\nset(IDF_VERSION_PATCH 0)\n`
    )
    return dir
  }
  const stable = install('esp-idf-v6.0.2', 6, 0)
  const preview = install('esp-idf-v6.2-dev', 6, 2)
  assert.equal(findEspIdf({}, home), stable)
  assert.equal(findEspIdf({}, home, { minVersion: '6.2' }), preview)
  // An explicit IDF_PATH below the target's minimum is passed over, not used.
  assert.equal(findEspIdf({ IDF_PATH: stable }, home, { minVersion: '6.2' }), preview)
  assert.equal(findEspIdf({}, home, { minVersion: '7.0' }), '')
})

test('builds default only Mosaico to 6.2-dev and the board wins over IDF_PATH', (t) => {
  const fixture = createFixture(t)
  const stable = fixture.env.IDF_PATH
  const install = (name, minor, patch) => {
    const dir = path.join(fixture.root, 'esp32', name)
    cpSync(stable, dir, { recursive: true })
    writeFileSync(path.join(dir, 'tools/cmake/version.cmake'), `set(IDF_VERSION_MAJOR 6)\nset(IDF_VERSION_MINOR ${minor})\nset(IDF_VERSION_PATCH ${patch})\n`)
    return dir
  }
  const preview = install('esp-idf-v6.2-dev', 2, 0)
  const newer = install('esp-idf-v6.3.0', 3, 0)
  install('esp-idf-v6.3-dev', 3, 0)
  install('esp-idf-v6.2.0', 2, 0)
  install('esp-idf-v6.0.2-rc1', 0, 2)
  for (const minor of ['6.0', '6.2']) {
    cpSync(fixture.env.IDF_PYTHON_ENV_PATH, path.join(fixture.root, '.espressif/python_env', `idf${minor}_py3.11_env`), { recursive: true })
  }

  const targets = ['esp32-s3-touch-amoled-2.06', 'esp32-s3-touch-amoled-1.8', 'esp32', 'esp32-p4', 'custom-target']
  for (const target of targets) {
    assert.equal(espIdfVersionForTarget(target), '6.0.2')
    const idf = requireEspIdf({ ...fixture.env, IDF_PATH: '', IDF_PYTHON_ENV_PATH: '' }, () => {}, { target, idfVersion: '6.2' })
    assert.equal(idf.idfDir, stable)
    assert.equal(idf.version.full, '6.0.2')
    assert.match(path.basename(idf.pythonEnv), /^idf6\.0_py/)
    assert.equal(idf.env.IDF_PATH, stable)
    assert.equal(idf.env.IDF_PYTHON_ENV_PATH, idf.pythonEnv)
  }

  const target = 'esp32-s31-espressif-mosaico'
  assert.equal(espIdfVersionForTarget(target), '6.2-dev')
  // A composed board on the esp32-s31 base needs the same preview IDF, whatever it is called.
  assert.equal(espIdfVersionForTarget('esp32-s31-waveshare-touch-lcd-4.3c'), '6.2-dev')
  assert.equal(espIdfVersionForTarget({ target: 'my-s31-board', idfTarget: 'esp32s31' }), '6.2-dev')
  const idf = requireEspIdf({ ...fixture.env, IDF_PATH: '', IDF_PYTHON_ENV_PATH: '' }, () => {}, { target })
  assert.equal(idf.idfDir, preview)
  assert.equal(idf.version.majorMinor, '6.2')
  assert.match(path.basename(idf.pythonEnv), /^idf6\.2_py/)
  assert.equal(idf.env.IDF_PATH, preview)

  for (const env of [{}, { GEA_EMBEDDED_IDF_EXPORT: path.join(preview, 'export.sh') }, { ESP_IDF_EXPORT: path.join(preview, 'export.sh') }]) {
    assert.equal(findEspIdf(env, fixture.root, { defaultVersion: '6.0.2' }), stable)
    assert.equal(findEspIdf(env, fixture.root, { defaultVersion: '6.2-dev' }), preview)
  }

  // The board's version wins: IDF_PATH is used only when it is that version,
  // in both directions and whatever newer installation it names.
  for (const override of [stable, preview, newer]) {
    assert.equal(findEspIdf({ IDF_PATH: override }, fixture.root, { defaultVersion: '6.0.2' }), stable)
    assert.equal(findEspIdf({ IDF_PATH: override }, fixture.root, { defaultVersion: '6.2-dev' }), preview)
  }
  const stableLog = []
  const stableShell = requireEspIdf(fixture.env, (line) => stableLog.push(line), { target })
  assert.equal(stableShell.idfDir, preview)
  assert.match(path.basename(stableShell.pythonEnv), /^idf6\.2_py/)
  assert.ok(stableLog.some((line) => line.includes(`Ignoring IDF_PATH=${stable}`)), 'the ignored IDF_PATH is reported')
  const previewLog = []
  const previewShell = requireEspIdf({ ...fixture.env, IDF_PATH: preview, IDF_PYTHON_ENV_PATH: '' }, (line) => previewLog.push(line), { target: targets[0] })
  assert.equal(previewShell.idfDir, stable)
  assert.equal(previewShell.version.full, '6.0.2')
  assert.ok(previewLog.some((line) => line.includes(`Ignoring IDF_PATH=${preview}`)), 'the ignored IDF_PATH is reported')
  const matching = []
  assert.equal(requireEspIdf({ ...fixture.env, IDF_PATH: preview, IDF_PYTHON_ENV_PATH: '' }, (line) => matching.push(line), { target }).idfDir, preview)
  assert.ok(!matching.some((line) => line.includes('Ignoring IDF_PATH')), 'a matching IDF_PATH is not reported as ignored')

  // Neither a newer release nor a release candidate may replace a missing pin.
  rmSync(stable, { recursive: true })
  assert.equal(findEspIdf({}, fixture.root, { defaultVersion: '6.0.2' }), '')
  assert.throws(() => requireEspIdf({ ...fixture.env, IDF_PATH: '' }, () => {}, { target: targets[0] }), /ESP-IDF 6\.0\.2 was not found/)
  rmSync(preview, { recursive: true })
  assert.equal(findEspIdf({}, fixture.root, { defaultVersion: '6.2-dev' }), '')
  assert.throws(() => requireEspIdf(fixture.env, () => {}, { target }), /ESP-IDF 6\.2-dev was not found/)
})

test('an explicit Python environment from another IDF line is passed over', (t) => {
  const fixture = createFixture(t)
  const envRoot = path.join(fixture.root, '.espressif/python_env')
  const matching = path.join(envRoot, 'idf6.0_py3.11_env')
  const mismatched = path.join(envRoot, 'idf6.2_py3.11_env')
  cpSync(fixture.env.IDF_PYTHON_ENV_PATH, matching, { recursive: true })
  cpSync(fixture.env.IDF_PYTHON_ENV_PATH, mismatched, { recursive: true })
  assert.equal(findIdfPythonEnv(fixture.env.IDF_PATH, { IDF_PYTHON_ENV_PATH: mismatched }, fixture.root), matching)
})

test('switching ESP-IDF installations invalidates the configure signature', async (t) => {
  const fixture = createFixture(t)
  const idf = activateEspIdf({ env: fixture.env })
  const buildDir = path.join(fixture.root, 'configure-build')
  const prepared = {
    buildDir,
    targetDir: fixture.esp32Target,
    sdkconfigFile: path.join(buildDir, 'sdkconfig'),
    defaultsFile: path.join(fixture.esp32Target, 'sdkconfig.defaults'),
    idfArgs: ['-DIDF_TARGET=esp32s3']
  }
  const configure = (selectedIdf) => ensureConfigured({ idf: selectedIdf, prepared, env: selectedIdf.env, stdout: () => {}, stderr: () => {} })
  assert.equal(await configure(idf), true)
  assert.equal(await configure(idf), false)
  const otherDir = path.join(fixture.root, 'esp32/esp-idf-v6.0.2')
  cpSync(idf.idfDir, otherDir, { recursive: true })
  const other = activateEspIdf({ env: { ...fixture.env, IDF_PATH: otherDir } })
  assert.equal(await configure(other), true)
  assert.ok(fixture.calls().some((line) => line.includes(path.join(otherDir, 'tools', 'idf.py')) && line.endsWith(' reconfigure')))
  assert.equal(await configure(other), false)
})

test('pointing the build at another compiler invalidates the configure signature', async (t) => {
  const fixture = createFixture(t)
  const idf = activateEspIdf({ env: fixture.env })
  const buildDir = path.join(fixture.root, 'configure-build')
  const prepared = {
    buildDir,
    targetDir: fixture.esp32Target,
    sdkconfigFile: path.join(buildDir, 'sdkconfig'),
    defaultsFile: path.join(fixture.esp32Target, 'sdkconfig.defaults'),
    idfArgs: ['-DIDF_TARGET=esp32s3']
  }
  const configure = (compilerDir) => ensureConfigured({ idf, prepared, env: { ...idf.env, GEA_COMPILER_DIR: compilerDir }, stdout: () => {}, stderr: () => {} })
  const installed = path.join(fixture.root, 'node_modules/@geastack/compiler')
  const checkout = path.join(fixture.root, 'compiler')
  assert.equal(await configure(installed), true)
  assert.equal(await configure(installed), false)
  assert.equal(await configure(checkout), true)
  assert.equal(await configure(checkout), false)
  assert.equal(fixture.calls().filter((line) => line.endsWith(' reconfigure')).length, 2)
})

test('ESP-IDF version resolution: default pin, env/option override, and the acceptance rules', async () => {
  assert.equal(DEFAULT_ESP_IDF_VERSION, 'v6.0.2')

  // No override: the pin, which is the release every build looks for.
  assert.equal(await resolveEspIdfVersion({ env: {} }), 'v6.0.2')
  assert.equal(espIdfVersionForTarget('esp32-s3-waveshare-amoled-206'), DEFAULT_ESP_IDF_VERSION.slice(1), 'setup and builds name the same release')

  // --idf-version wins outright.
  assert.equal(await resolveEspIdfVersion({ override: 'v6.0.3', env: { GEA_ESP_IDF_VERSION: 'v9.9.9' } }), 'v6.0.3')

  // GEA_ESP_IDF_VERSION wins when no --idf-version is given, and a bare
  // version (no leading v) is normalized so it works as a git tag.
  assert.equal(await resolveEspIdfVersion({ env: { GEA_ESP_IDF_VERSION: '6.1.0-rc1' } }), 'v6.1.0-rc1')

  // A branch is cloned as named: `vmaster` is no ref at all.
  assert.equal(await resolveEspIdfVersion({ override: 'master', env: {} }), 'master')

  // The pinned default is satisfied only by that exact release: a newer one
  // installs cleanly and is then refused by every build.
  assert.equal(idfVersionSatisfiesTarget({ majorMinor: '6.0', full: '6.0.2' }, 'v6.0.2'), true)
  assert.equal(idfVersionSatisfiesTarget({ majorMinor: '6.1', full: '6.1.1' }, 'v6.0.2'), false)
  assert.equal(idfVersionSatisfiesTarget({ majorMinor: '6.0', full: '6.0.1' }, 'v6.0.2'), false)
  assert.equal(idfVersionSatisfiesTarget({ majorMinor: '6.0', full: '6.0.2' }, 'v6.0.0'), true, 'a version asked for by name keeps the floor')

  // For a version asked for by name, acceptance is a floor on major.minor: newer, equal,
  // and a newer major all pass; an older minor or major fails.
  assert.equal(idfVersionMeetsTarget({ majorMinor: '6.0' }, 'v6.0.2'), true)
  assert.equal(idfVersionMeetsTarget({ majorMinor: '6.1' }, 'v6.0.2'), true)
  assert.equal(idfVersionMeetsTarget({ majorMinor: '7.0' }, 'v6.0.2'), true)
  assert.equal(idfVersionMeetsTarget({ majorMinor: '5.4' }, 'v6.0.2'), false)
  assert.equal(idfVersionMeetsTarget({ majorMinor: '6.0' }, 'v6.1.0'), false, 'a user on 6.0 is told to move up to a 6.1 target')
  assert.equal(idfVersionMeetsTarget(null, 'v6.0.2'), false, 'nothing installed never passes')
  assert.equal(idfVersionMeetsTarget({ majorMinor: '6.0' }, ''), true, 'an unresolved target never blocks')
})

test('sdkconfig edits are idempotent and keep one line per key', () => {
  let text = 'CONFIG_A=y\n# CONFIG_B is not set\n'
  text = withSdkconfigValue(text, 'CONFIG_B', '3')
  assert.equal(text, 'CONFIG_A=y\nCONFIG_B=3\n')
  assert.equal(withSdkconfigValue(text, 'CONFIG_B', '3'), text)
  text = withSdkconfigUnset(text, 'CONFIG_A')
  assert.equal(text, '# CONFIG_A is not set\nCONFIG_B=3\n')
  assert.equal(withSdkconfigUnset(text, 'CONFIG_A'), text)
})

test('each app build keeps its sdkconfig inside its own build directory', (t) => {
  const fixture = createFixture(t)
  const boardA = path.join(fixture.root, 'board-a')
  const boardB = path.join(fixture.root, 'board-b')
  for (const board of [boardA, boardB]) {
    mkdirSync(board, { recursive: true })
    writeFileSync(path.join(board, 'sdkconfig.defaults'), 'CONFIG_SHARED_DEFAULT=y\n')
    writeFileSync(path.join(board, 'sdkconfig'), 'CONFIG_LEGACY_GLOBAL_SENTINEL=y\n')
  }
  const configure = (board, buildRel, key, value) => {
    const { file, defaultsFile } = prepareBuildLocalSdkconfig(board, buildRel)
    new Sdkconfig(file, defaultsFile).set(key, value).save()
    return file
  }
  const weather = configure(boardA, 'build/app-builds/weather', 'CONFIG_APP_WEATHER', 'y')
  assert.equal(weather, path.join(boardA, 'build/app-builds/weather/sdkconfig'))
  const before = readFileSync(weather, 'utf8')
  configure(boardA, 'build/app-builds/tic-tac-toe', 'CONFIG_APP_GAME', 'y')
  configure(boardB, path.join(fixture.root, 'abs-build'), 'CONFIG_BOARD_B_ONLY', 'y')
  assert.equal(readFileSync(weather, 'utf8'), before)
  assert.equal(readFileSync(path.join(boardA, 'sdkconfig'), 'utf8'), 'CONFIG_LEGACY_GLOBAL_SENTINEL=y\n', 'the target-root sdkconfig is never touched')
  assert.equal(readFileSync(path.join(fixture.root, 'abs-build', 'sdkconfig'), 'utf8'), 'CONFIG_BOARD_B_ONLY=y\n')
  assert.throws(() => prepareBuildLocalSdkconfig(boardA, '../escape'), /Invalid ESP32 build directory/)
})

test('unsetting options a generated sdkconfig does not mention leaves the file untouched', (t) => {
  const fixture = createFixture(t)
  const dir = path.join(fixture.root, 'unset-invisible')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'sdkconfig')
  const defaultsFile = path.join(dir, 'sdkconfig.defaults')
  writeFileSync(defaultsFile, '')
  const generated = '#\n# Automatically generated file. DO NOT EDIT.\n#\nCONFIG_VISIBLE=y\n# CONFIG_OTHER is not set\n'
  writeFileSync(file, generated)
  const stamp = new Date(2000, 0, 1)
  utimesSync(file, stamp, stamp)

  // Invisible options (absent from IDF's output): nothing to write, so the
  // timestamp CMake watches does not move.
  new Sdkconfig(file, defaultsFile).unset('CONFIG_INVISIBLE_A').unset('CONFIG_INVISIBLE_B').unset('CONFIG_OTHER').save()
  assert.equal(readFileSync(file, 'utf8'), generated)
  assert.equal(statSync(file).mtimeMs, stamp.getTime())

  // An unset of a visible option is written.
  new Sdkconfig(file, defaultsFile).unset('CONFIG_VISIBLE').save()
  assert.match(readFileSync(file, 'utf8'), /^# CONFIG_VISIBLE is not set$/m)

  // Alongside any real change, invisible unsets are written too, as before.
  writeFileSync(file, generated)
  new Sdkconfig(file, defaultsFile).set('CONFIG_NEW', 'y').unset('CONFIG_INVISIBLE_A').save()
  const written = readFileSync(file, 'utf8')
  assert.match(written, /^CONFIG_NEW=y$/m)
  assert.match(written, /^# CONFIG_INVISIBLE_A is not set$/m)

  // A file IDF has not generated yet (first build) is written as before.
  writeFileSync(file, '')
  new Sdkconfig(file, defaultsFile).unset('CONFIG_INVISIBLE_A').save()
  assert.equal(readFileSync(file, 'utf8'), '# CONFIG_INVISIBLE_A is not set\n')
})

test('the application image is copied to the output the app or the command names', (t) => {
  const fixture = createFixture(t)
  const ctx = createContext(parseArgs([]), {}, fixture.root)
  const buildDir = path.join(fixture.root, '.gea/build/board/app-builds/pedal')
  mkdirSync(buildDir, { recursive: true })
  const images = { app: path.join(buildDir, 'gea_embedded.bin') }
  writeFileSync(images.app, 'image')
  const app = { root: path.join(fixture.root, 'pedal'), targetConfig: { esp32: { output: 'build/pedalboard.bin' } } }
  const lines = []
  const declared = publishEsp32Output({ ctx, app, images, stdout: (line) => lines.push(line) })
  assert.equal(declared, path.join(fixture.root, 'pedal/build/pedalboard.bin'))
  assert.equal(readFileSync(declared, 'utf8'), 'image')
  assert.ok(lines[0].includes(`Firmware image: ${path.join('pedal', 'build', 'pedalboard.bin')}`), lines[0])
  // The command line wins, relative to where it was typed.
  const explicit = publishEsp32Output({ ctx, app, images, output: 'out/fw.bin', stdout: () => {} })
  assert.equal(readFileSync(path.join(fixture.root, 'out/fw.bin'), 'utf8'), 'image')
  assert.equal(explicit, path.join(fixture.root, 'out/fw.bin'))
  // Nothing declared, nothing copied; a dry run copies nothing either.
  assert.equal(publishEsp32Output({ ctx, app: { root: fixture.root, targetConfig: {} }, images, stdout: () => {} }), '')
  const dry = []
  publishEsp32Output({ ctx, app, images, output: 'dry/fw.bin', dryRun: true, stdout: (line) => dry.push(line) })
  assert.match(dry[0], /\[dry-run\] copy/)
  assert.throws(() => publishEsp32Output({ ctx, app, images, output: true, stdout: () => {} }), /--output needs a file path/)
})

test('build directories are per target and per app, with an optional variant', (t) => {
  const fixture = createFixture(t)
  const ctx = createContext(parseArgs([]), {}, fixture.root)
  const selection = { target: 'esp32-s3-touch-amoled-2.06' }
  assert.equal(esp32BuildDir(ctx, selection, ''), path.join(fixture.root, '.gea/build/esp32-s3-touch-amoled-2.06/default'))
  assert.equal(esp32BuildDir(ctx, selection, 'my app!'), path.join(fixture.root, '.gea/build/esp32-s3-touch-amoled-2.06/app-builds/my_app_'))
  assert.equal(esp32BuildDir(ctx, selection, 'watch', { GEA_IDF_BUILD_VARIANT: 'ninja' }), path.join(fixture.root, '.gea/build/esp32-s3-touch-amoled-2.06/app-builds/watch__variant-ninja'))
  assert.throws(() => esp32BuildDir(ctx, selection, 'watch', { GEA_IDF_BUILD_VARIANT: 'bad variant' }), /GEA_IDF_BUILD_VARIANT/)
})

test('on Windows CMake builds in a short directory named by the build directory, elsewhere in place', () => {
  const buildDir = 'C:\\Users\\me\\code\\examples\\apps\\counter-jsx\\.gea\\build\\esp32-s3-touch-lcd-1.54\\app-builds\\counter-jsx'
  const env = { GEA_HOME: 'C:\\Users\\me\\.geastack' }
  const short = esp32BinaryDir(buildDir, env, 'win32')
  assert.match(short, /^C:\\Users\\me\\\.geastack\\build\\[0-9a-f]{16}$/)
  assert.equal(esp32BinaryDir(buildDir.toUpperCase(), env, 'win32'), short, 'the same directory however it is spelled')
  assert.notEqual(esp32BinaryDir(`${buildDir}__variant-x`, env, 'win32'), short)
  assert.equal(esp32BinaryDir('C:\\gb\\t\\app-builds\\a', { ...env, GEA_PROJECT_BUILD_ROOT: 'C:\\gb' }, 'win32'), 'C:\\gb\\t\\app-builds\\a', 'a chosen build root is used as it is')
  assert.equal(esp32BinaryDir('/home/me/app/.gea/build/t/app-builds/a', env, 'linux'), '/home/me/app/.gea/build/t/app-builds/a')
  assert.equal(esp32BinaryDir('/Users/me/app/.gea/build/t/app-builds/a', env, 'darwin'), '/Users/me/app/.gea/build/t/app-builds/a')
})

test('the build directory links to the short one, kept across builds and fresh after a delete', { skip: process.platform !== 'win32' && 'junctions are Windows-only' }, (t) => {
  const fixture = createFixture(t)
  const env = { GEA_HOME: path.join(fixture.root, 'home') }
  const buildDir = path.join(fixture.root, '.gea/build/board/app-builds/watch')
  const binaryDir = esp32BinaryDir(buildDir, env)
  mkdirSync(buildDir, { recursive: true })
  writeFileSync(path.join(buildDir, 'CMakeCache.txt'), 'from before the move')
  linkEsp32BinaryDir(buildDir, binaryDir)
  assert.ok(!existsSync(path.join(buildDir, 'CMakeCache.txt')), 'an in-place build is replaced')
  writeFileSync(path.join(buildDir, 'gea_embedded.bin'), 'image')
  assert.equal(readFileSync(path.join(binaryDir, 'gea_embedded.bin'), 'utf8'), 'image')
  linkEsp32BinaryDir(buildDir, binaryDir)
  assert.ok(existsSync(path.join(binaryDir, 'gea_embedded.bin')), 'a rebuild reuses the short directory')
  rmSync(path.join(fixture.root, '.gea'), { recursive: true, force: true })
  assert.ok(existsSync(path.join(binaryDir, 'gea_embedded.bin')), 'deleting the build directory removes only the link')
  linkEsp32BinaryDir(buildDir, binaryDir)
  assert.ok(!existsSync(path.join(binaryDir, 'gea_embedded.bin')), 'and the next build starts clean')
})

function policy(t, { boardName = 'amoled', idfTarget = 'esp32s3', defaults = '', appDefaults = '', existing = '', app = { id: 'watch' }, capabilities = {}, bleOta = false, boardConsole = null, boardCamera = null, boardRgbPanel = false }) {
  const fixture = createFixture(t)
  const dir = path.join(fixture.root, 'policy')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'sdkconfig.defaults'), defaults)
  writeFileSync(path.join(dir, 'app.sdkconfig.defaults'), appDefaults)
  writeFileSync(path.join(dir, 'sdkconfig'), existing)
  const sdkconfig = new Sdkconfig(path.join(dir, 'sdkconfig'), path.join(dir, 'sdkconfig.defaults'), path.join(dir, 'app.sdkconfig.defaults'))
  applySdkconfigPolicy(sdkconfig, {
    selection: { boardName, idfTarget, mainTaskStackSize: '', ipcTaskStackSize: '' },
    app,
    capabilities: { network: false, ble: false, bleApi: false, audio: false, ...capabilities },
    bleOta,
    boardConsole,
    boardCamera,
    boardRgbPanel
  })
  return sdkconfig.text
}

test('the Bluetooth speaker builds Classic Bluetooth on Bluedroid, the USB drive its storage class', (t) => {
  const speaker = policy(t, { idfTarget: 'esp32s31', capabilities: { bluetooth_speaker: true, audio: true }, existing: 'CONFIG_BT_NIMBLE_ENABLED=y\n' })
  for (const key of ['BT_ENABLED', 'BT_BLUEDROID_ENABLED', 'BT_CLASSIC_ENABLED', 'BTDM_CTRL_MODE_BR_EDR_ONLY', 'BT_A2DP_ENABLE', 'BT_AVRCP_ENABLED']) {
    assert.match(speaker, new RegExp(`^CONFIG_${key}=y$`, 'm'))
  }
  assert.match(speaker, /^# CONFIG_BT_NIMBLE_ENABLED is not set$/m)
  assert.doesNotMatch(speaker, /TINYUSB/)
  assert.match(policy(t, { idfTarget: 'esp32s31', capabilities: { usb_drive: true } }), /^CONFIG_TINYUSB_MSC_ENABLED=y$/m)
})

test('S3 driver bounce buffers leave SRAM for networking and respect app cache overrides', (t) => {
  const panel = { boardRgbPanel: { driverBounce: true, restartInVsync: false } }
  const network = { ...panel, capabilities: { network: true } }
  assert.match(policy(t, network), /^CONFIG_ESP32S3_DATA_CACHE_32KB=y$/m)
  assert.match(policy(t, panel), /^CONFIG_ESP32S3_DATA_CACHE_64KB=y$/m)
  assert.match(policy(t, { ...network, appDefaults: 'CONFIG_ESP32S3_DATA_CACHE_64KB=y\n' }), /^CONFIG_ESP32S3_DATA_CACHE_64KB=y$/m)
})

test('the sdkconfig policy sets development logging, stacks and the S3 instruction cache', (t) => {
  const text = policy(t, {})
  assert.match(text, /^CONFIG_ESP_MAIN_TASK_STACK_SIZE=32768$/m)
  assert.match(text, /^CONFIG_ESP_IPC_TASK_STACK_SIZE=16384$/m)
  assert.match(text, /^CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y$/m)
  assert.match(text, /^# CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB is not set$/m)
  assert.match(text, /^CONFIG_LOG_DEFAULT_LEVEL_INFO=y$/m)
  assert.match(text, /^CONFIG_LOG_DEFAULT_LEVEL=3$/m)
  assert.match(text, /^CONFIG_LOG_MAXIMUM_LEVEL=3$/m)
  assert.doesNotMatch(text, /CONFIG_LOG_MAXIMUM_LEVEL_(?:ERROR|WARN|INFO)/, 'choices invisible at the default level are not rewritten')
  assert.match(text, /^# CONFIG_GEA_EMBEDDED_PRODUCTION_LOCKDOWN is not set$/m)
  assert.match(text, /^CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_ENABLE=y$/m)
  assert.match(text, /^CONFIG_COMPILER_OPTIMIZATION_ASSERTION_LEVEL=2$/m)
  assert.match(text, /^CONFIG_BOOTLOADER_LOG_LEVEL_INFO=y$/m)
  assert.doesNotMatch(text, /CONFIG_BT_ENABLED/, 'a no-BLE build only rewrites CONFIG_BT_ENABLED when the bt component exposes it')
  assert.doesNotMatch(policy(t, { idfTarget: 'esp32p4' }), /INSTRUCTION_CACHE/)

  // An app that needs SRAM0's IRAM-only region more than it needs frame time
  // says so in its own defaults, and the policy stops overruling it. A board
  // default is not the app asking -- boards already get 32 KB by policy.
  const small = policy(t, { appDefaults: 'CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB=y\n', existing: 'CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y\n' })
  assert.match(small, /^CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB=y$/m)
  assert.match(small, /^# CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB is not set$/m)
  const boardCache = policy(t, { defaults: 'CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB=y\n' })
  assert.match(boardCache, /^CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y$/m)
})

test('https resumes TLS sessions with session tickets unless the app turns them off', (t) => {
  const key = 'CONFIG_ESP_TLS_CLIENT_SESSION_TICKETS'
  assert.match(policy(t, {}), new RegExp(`^${key}=y$`, 'm'))
  assert.match(policy(t, { appDefaults: `${key}=n\n`, existing: `${key}=y\n` }), new RegExp(`^${key}=n$`, 'm'), "the app's own choice stands")
  assert.match(policy(t, { defaults: `# ${key} is not set\n` }), new RegExp(`^${key}=y$`, 'm'), 'a board line is overruled')
})

test("an app's own defaults outrank the board's internal-memory policy", (t) => {
  // The generated sdkconfig outranks every defaults file, so a value the policy
  // writes is not a tie-break -- it is the last word, and without this an app
  // could never change these however it edited its own defaults.
  const appDefaults = [
    'CONFIG_ESP_MAIN_TASK_STACK_SIZE=8192',
    'CONFIG_ESP_IPC_TASK_STACK_SIZE=2048',
    'CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384',
    ''
  ].join('\n')
  const text = policy(t, { appDefaults, existing: 'CONFIG_ESP_MAIN_TASK_STACK_SIZE=32768\n' })
  assert.match(text, /^CONFIG_ESP_MAIN_TASK_STACK_SIZE=8192$/m)
  assert.match(text, /^CONFIG_ESP_IPC_TASK_STACK_SIZE=2048$/m)
  assert.match(text, /^CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384$/m)

  // A board default is not the app asking: the board's own policy value stands.
  const boardOnly = policy(t, { defaults: 'CONFIG_ESP_MAIN_TASK_STACK_SIZE=8192\n' })
  assert.match(boardOnly, /^CONFIG_ESP_MAIN_TASK_STACK_SIZE=32768$/m)
})

test('an app that runs its own Bluetooth stack keeps the controller the Gea BLE API never asked for', (t) => {
  const appDefaults = 'CONFIG_BT_ENABLED=y\nCONFIG_BT_NIMBLE_ENABLED=y\n'
  // Sticky state from a build configured before the app asked for Bluetooth:
  // the generated sdkconfig outranks any defaults file, so the policy has to
  // undo its own earlier line rather than leave the app's request unheard.
  const text = policy(t, { appDefaults, existing: '# CONFIG_BT_ENABLED is not set\n' })
  assert.match(text, /^CONFIG_BT_ENABLED=y$/m)
  // The board asking is not the app asking: a board default alone is still a
  // no-BLE build, and the whole bt component stays out of it.
  const boardOnly = policy(t, { defaults: 'CONFIG_BT_ENABLED=y\n', existing: 'CONFIG_BT_ENABLED=y\n' })
  assert.match(boardOnly, /^# CONFIG_BT_ENABLED is not set$/m)
  // The app's defaults answer questions about the app; the board still answers
  // its own.
  const layered = policy(t, { defaults: 'CONFIG_BT_NIMBLE_MAX_CONNECTIONS=4\n', appDefaults, capabilities: { ble: true, bleApi: true } })
  assert.match(layered, /^CONFIG_BT_NIMBLE_MAX_CONNECTIONS=4$/m)
})

test('the generated sdkconfig is rebuilt when the defaults it came from change', (t) => {
  const fixture = createFixture(t)
  const board = path.join(fixture.root, 'board')
  mkdirSync(board, { recursive: true })
  writeFileSync(path.join(board, 'sdkconfig.defaults'), 'CONFIG_BOARD=y\n')
  const appDefaults = path.join(fixture.root, 'app.sdkconfig.defaults')
  writeFileSync(appDefaults, 'CONFIG_APP_ONE=y\n')
  const first = prepareBuildLocalSdkconfig(board, 'build/app', appDefaults)
  assert.equal(first.regenerated, false)
  // Whatever IDF generated last time, including answers the defaults have since
  // stopped asking for.
  writeFileSync(first.file, 'CONFIG_APP_ONE=y\nCONFIG_APP_STALE=y\n')
  assert.equal(prepareBuildLocalSdkconfig(board, 'build/app', appDefaults).regenerated, false, 'unchanged inputs keep the generated file')
  assert.equal(readFileSync(first.file, 'utf8'), 'CONFIG_APP_ONE=y\nCONFIG_APP_STALE=y\n')
  // Deleting a line from the defaults is a change like any other: the derived
  // file goes, so the setting it used to carry cannot outlive it.
  writeFileSync(appDefaults, '')
  const after = prepareBuildLocalSdkconfig(board, 'build/app', appDefaults)
  assert.equal(after.regenerated, true)
  assert.equal(readFileSync(after.file, 'utf8'), '')
  writeFileSync(path.join(board, 'sdkconfig.defaults'), 'CONFIG_BOARD=n\n')
  assert.equal(prepareBuildLocalSdkconfig(board, 'build/app', appDefaults).regenerated, false, 'an empty generated file has nothing to throw away')
})

test('removing PSRAM XIP from the board invalidates the previous sdkconfig', (t) => {
  const { root } = createFixture(t)
  const definition = path.join(root, 'board.json')
  writeFileSync(path.join(root, 'sdkconfig.defaults'), '')
  const prepare = () => prepareBuildLocalSdkconfig(root, 'build/app', '', '', definition)
  writeFileSync(definition, JSON.stringify({ psram: { xip: true } }))
  const { file } = prepare()
  writeFileSync(file, 'CONFIG_SPIRAM_XIP_FROM_PSRAM=y\n')
  assert.equal(prepare().regenerated, false)
  writeFileSync(definition, JSON.stringify({ psram: { xip: false } }))
  assert.equal(prepare().regenerated, true)
  assert.equal(readFileSync(file, 'utf8'), '')
})

test('assertions follow the board: sticks3 disables, silent defaults stay silent', (t) => {
  const sticks = policy(t, { boardName: 'sticks3' })
  assert.match(sticks, /^CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_DISABLE=y$/m)
  assert.match(sticks, /^CONFIG_COMPILER_OPTIMIZATION_ASSERTION_LEVEL=0$/m)
  const silent = policy(t, { defaults: 'CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT=y\n' })
  assert.match(silent, /^CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT=y$/m)
  assert.match(silent, /^CONFIG_COMPILER_OPTIMIZATION_ASSERTION_LEVEL=1$/m)
})

test('BLE apps inherit the board NimBLE policy; BLE-OTA-only builds use one link', (t) => {
  const defaults = 'CONFIG_BT_NIMBLE_MAX_CONNECTIONS=4\nCONFIG_BT_NIMBLE_ROLE_CENTRAL=y\nCONFIG_BT_NIMBLE_ROLE_OBSERVER=y\n'
  const api = policy(t, { defaults, capabilities: { ble: true, bleApi: true } })
  assert.match(api, /^CONFIG_BT_ENABLED=y$/m)
  assert.match(api, /^CONFIG_BT_NIMBLE_ENABLED=y$/m)
  assert.match(api, /^# CONFIG_BT_BLUEDROID_ENABLED is not set$/m)
  assert.match(api, /^CONFIG_BT_NIMBLE_MAX_CONNECTIONS=4$/m)
  assert.match(api, /^CONFIG_BT_NIMBLE_ROLE_CENTRAL=y$/m)
  assert.match(api, /^CONFIG_BT_NIMBLE_ROLE_OBSERVER=y$/m)

  const otaOnly = policy(t, { defaults, capabilities: { ble: true, bleApi: false }, bleOta: true })
  assert.match(otaOnly, /^CONFIG_BT_NIMBLE_MAX_CONNECTIONS=1$/m)
  assert.match(otaOnly, /^# CONFIG_BT_NIMBLE_ROLE_CENTRAL is not set$/m)
  assert.match(otaOnly, /^# CONFIG_BT_NIMBLE_ROLE_OBSERVER is not set$/m)

  const disabled = policy(t, { existing: 'CONFIG_BT_ENABLED=y\n' })
  assert.match(disabled, /^# CONFIG_BT_ENABLED is not set$/m)
})

test('app capabilities come from the compiler analysis plus the manifest', (t) => {
  assert.deepEqual(parseAnalysis('noise\nbindings=audio;ble\nfeatures=https\n'), { bindings: ['audio', 'ble'], features: ['https'] })
  assert.equal(manifestRequestsBleOta({ gea: { ota: { ble: true } } }), true)
  assert.equal(manifestRequestsBleOta({ gea: { ota: { ble: false } } }), false)
  assert.equal(manifestRequestsBleOta({ scripts: { ota: 'x' } }), false, 'an npm script named ota must not enable the BLE firmware service')

  const fixture = createFixture(t)
  const ctx = createContext(parseArgs([]), fixture.env, fixture.appDir)
  const app = findCurrentApp(fixture.appDir)
  const capabilities = resolveAppCapabilities(ctx, app, { env: fixture.env })
  assert.deepEqual(capabilities, { network: true, ble: false, bleApi: false, audio: true, camera: false, deviceIo: true, aec: false, bindings: ['audio', 'fetch'], features: [] })
  const call = fixture.calls().find((line) => line.startsWith('compiler '))
  assert.equal(call, `compiler analyze ${path.join(fixture.appDir, 'index.tsx')} --plugin ${path.join(fixture.installed('geatsc-plugin-gea'), 'dist', 'index.js')}`)
})

test('Wi-Fi OTA keeps an offline app reachable without adding network bindings', (t) => {
  const fixture = createFixture(t)
  const ctx = createContext(parseArgs([]), fixture.env, fixture.appDir)
  const app = findCurrentApp(fixture.appDir)
  const compiler = path.join(fixture.installed('compiler'), 'dist', 'cli.js')
  writeFileSync(compiler, readFileSync(compiler, 'utf8').replace('bindings=audio;fetch', 'bindings='))
  app.packageJson.gea.ota = { wifi: true }
  assert.deepEqual(resolveAppCapabilities(ctx, app, { env: fixture.env }), {
    network: true, ble: false, bleApi: false, audio: false, camera: false, deviceIo: true, aec: false, bindings: [], features: []
  })
  for (const wifi of [false, undefined, 'true']) {
    app.packageJson.gea.ota = { wifi }
    assert.equal(resolveAppCapabilities(ctx, app, { env: fixture.env }).network, false)
  }
})

test('wifi config is generated from the app .env as C string literals', () => {
  assert.equal(quoteCString('a"b\\c\n'), '"a\\"b\\\\c\\n"')
  const generated = wifiConfigContents({ GEA_WIFI_SSID: 'test network', GEA_WIFI_PASSWORD: 'secret' })
  assert.match(generated, /GEA_EMBEDDED_WIFI_SSID "test network"/)
  assert.match(generated, /GEA_EMBEDDED_WIFI_PASSWORD "secret"/)
  assert.match(generated, /GEA_EMBEDDED_WIFI_EARLY_CONNECT 1/)
  assert.match(wifiConfigContents({}), /GEA_EMBEDDED_WIFI_EARLY_CONNECT 0/)
})

test('partition tables answer slot offsets, sizes and build image offsets', (t) => {
  const fixture = createFixture(t)
  const partitions = loadPartitions(fixture.esp32Target)
  assert.equal(partitionByName(partitions, 'ota_1').offset, '0x210000')
  assert.equal(sizeToBytes(partitionByName(partitions, 'ota_0').size), 0x200000)
  assert.equal(sizeToBytes('64K'), 65536)
  assert.equal(sizeToBytes('2M'), 2097152)
  assert.equal(normalizeOtaSlot('1'), 'ota_1')
  assert.equal(normalizeOtaSlot('ota_2'), 'ota_2')
  assert.throws(() => partitionByName(partitions, 'ota_9'), /was not found/)
  const buildDir = path.join(fixture.root, 'build')
  mkdirSync(buildDir, { recursive: true })
  writeFileSync(path.join(buildDir, 'flash_args'), '--flash_mode dio\n0x0 bootloader/bootloader.bin\n0x8000 partition_table/partition-table.bin\n')
  assert.equal(flashOffsetForBuildImage(buildDir, path.join(buildDir, 'bootloader/bootloader.bin'), '0x1000'), '0x0')
  assert.equal(flashOffsetForBuildImage(buildDir, path.join(buildDir, 'missing.bin'), '0x2000'), '0x2000')

  // An ESP32-S31 boots from 0x2000. A Windows image path (`bootloader\...`)
  // must still find flash_args' `/` spelling instead of falling back to 0x0.
  const s31 = path.join(fixture.root, 'build-s31')
  mkdirSync(s31, { recursive: true })
  writeFileSync(path.join(s31, 'flash_args'), '--flash-mode dio\n0x8000 partition_table/partition-table.bin\n0x2000 bootloader/bootloader.bin\n')
  assert.equal(flashOffsetForBuildImage(s31, `${s31}${path.sep}bootloader\\bootloader.bin`, '0x0'), '0x2000')
  assert.equal(flashOffsetForBuildImage(s31, `${s31}${path.sep}partition_table\\partition-table.bin`, '0x0'), '0x8000')
})

test('a USB-Serial-JTAG board is restarted by its watchdog, not by the reset pin', () => {
  // The pin sequence that ends esptool's hard reset is the one that enters ROM
  // download mode, and the chip can stay there instead of booting the app it
  // just verified -- a dark panel that looks like a bad image.
  const jtag = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32s3' } })
  assert.equal(jtag.after, 'watchdog-reset')

  // A chip without the peripheral is flashed through a UART bridge, where the
  // reset pin is the only thing that can restart it.
  const bridged = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32' } })
  assert.equal(bridged.after, 'hard-reset')

  // esptool 4 (ESP-IDF 5) has no watchdog reset to ask for.
  const old = flashOptions({}, { idf: { version: { major: 5 } }, selection: { idfTarget: 'esp32s3' } })
  assert.equal(old.after, 'hard-reset')

  // --no-reset means leave the chip where esptool left it, whatever the board.
  const held = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32s3' }, noReset: true })
  assert.equal(held.after, 'no-reset')
})

test('an ESP32-S31 is reset by the CLI after the write, with the download flag cleared', () => {
  // esptool's S31 watchdog reset leaves FORCE_DOWNLOAD_BOOT set, so the write
  // must end without one and the CLI clears the flag and resets the chip.
  const s31 = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32s31' } })
  assert.equal(s31.after, 'no-reset')
  assert.equal(s31.s31FullReset, true)

  const held = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32s31' }, noReset: true })
  assert.equal(held.after, 'no-reset')
  assert.equal(held.s31FullReset, false)

  const s3 = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32s3' } })
  assert.equal(s3.s31FullReset, false)
})

test('an ESP32-S31 behind a USB-UART bridge is reset on the bridge pins like any bridged board', () => {
  // The Waveshare 4.3C's USB connector is a CH343: the strapping pins put the
  // chip in and out of the ROM downloader, so esptool's RTS reset boots the app.
  const bridged = flashOptions({}, { idf: { version: { major: 6 } }, selection: { idfTarget: 'esp32s31', usbBridge: 'ch343' } })
  assert.equal(bridged.after, 'hard-reset')
  assert.equal(bridged.s31FullReset, false)
})


test('USB teardown errors count as success only after every requested image verifies', (t) => {
  const fixture = createFixture(t)
  const images = [[0, 32], [0x20000, 64], [0x8000, 16], [0xf000, 16]]
  const args = ['--chip', 'esp32s3', '-b', '921600', 'write-flash', '--flash-size', '16MB']
  for (const [offset, bytes] of images) {
    const file = path.join(fixture.root, `${offset}.bin`)
    writeFileSync(file, Buffer.alloc(bytes))
    args.push('0x' + offset.toString(16), file)
  }
  const logFile = path.join(fixture.root, 'gea-flash.log')
  const wrote = ([offset, bytes]) => `Wrote ${bytes} bytes (8 compressed) at 0x${offset.toString(16)} in 0.1 seconds.\nVerifying written data...\nHash of data verified.\n`
  const header = 'esptool v5.3\n'
  const reset = 'Hard resetting with a watchdog...\n'
  const check = (log) => { writeFileSync(logFile, log); return flashCompleted(logFile, args) }
  const complete = header + images.map(wrote).join('') + reset
  assert.equal(check(complete + "Could not configure port: (6, 'Device not configured')\n"), true)

  // Observed hardware failure: only the bootloader verifies, the app stops at
  // 14.7%, and esptool still prints a reset banner from its error cleanup.
  const incomplete = header + wrote(images[0]) + "Writing 'app.bin' at 0x00020000...\nWriting at 0x000bd8f8 14.7%\nLost connection, retrying...\nA serial exception error occurred: Device not configured\n" + reset
  assert.equal(check(incomplete), false)
  assert.equal(check(complete + incomplete), false, 'an earlier successful attempt cannot hide the latest failure')
  assert.equal(check(header + images.slice(0, -1).map(wrote).join('') + reset), false)
  assert.equal(check(complete.replaceAll('Hash of data verified.\n', '')), false)
  assert.equal(check(complete.replace('Wrote 64 bytes', 'Wrote 8 bytes')), false)
  assert.equal(check(complete.replace('at 0x20000', 'at 0x30000')), false)
  assert.equal(check(complete.replaceAll('\n', '\r\n')), true)
  assert.equal(check(complete + incomplete.replace('esptool v5.3', '\x1b[31mesptool v5.3\x1b[0m')), false)
  writeFileSync(logFile, complete + 'Cannot open port\n' + reset)
  assert.equal(flashCompleted(logFile, args, Buffer.byteLength(complete)), false, 'current invocation cannot reuse prior verification even without a version banner')
})

test('a build directory configured from another CMake project loses its cache', async () => {
  const { dropCacheFromOtherSource } = await import('../src/esp32/build.mjs')
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const root = mkdtempSync(path.join(os.tmpdir(), 'gea-cache-'))
  try {
    const build = path.join(root, 'build')
    const moved = path.join(root, 'old-target')
    const current = path.join(root, 'new-target')
    for (const dir of [build, path.join(build, 'CMakeFiles'), moved, current]) mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${current}\n`)
    assert.equal(dropCacheFromOtherSource(build, current), false)
    assert.ok(existsSync(path.join(build, 'CMakeCache.txt')))
    writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${moved}\n`)
    assert.equal(dropCacheFromOtherSource(build, current), true)
    assert.ok(!existsSync(path.join(build, 'CMakeCache.txt')))
    assert.ok(!existsSync(path.join(build, 'CMakeFiles')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a composed board drops the esp32-p4 base\'s own console and camera sensor', (t) => {
  // The base project (Waveshare 7-inch) runs a CUSTOM UART at 921600 with a
  // secondary USB-Serial/JTAG console, and enables its OV5647.
  const defaults = [
    'CONFIG_ESP_CONSOLE_UART_CUSTOM=y',
    'CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y',
    'CONFIG_ESP_CONSOLE_UART_BAUDRATE=921600',
    'CONFIG_CAMERA_OV5647=y',
    'CONFIG_CAMERA_OV5647_MIPI_RAW10_1280x960_BINNING_45FPS=y'
  ].join('\n') + '\n'
  const text = policy(t, {
    idfTarget: 'esp32p4',
    defaults,
    boardConsole: { transport: 'uart', uart: 0, baud: 115200 },
    boardCamera: { sensor: 'sc2336', mode: 'MIPI_RAW8_1024x600_30FPS' }
  })
  assert.match(text, /^# CONFIG_ESP_CONSOLE_UART_CUSTOM is not set$/m)
  assert.match(text, /^# CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG is not set$/m)
  assert.match(text, /^CONFIG_ESP_CONSOLE_SECONDARY_NONE=y$/m)
  assert.match(text, /^CONFIG_ESP_CONSOLE_UART_DEFAULT=y$/m)
  assert.match(text, /^CONFIG_ESP_CONSOLE_UART_BAUDRATE=115200$/m)
  assert.match(text, /^# CONFIG_CAMERA_OV5647 is not set$/m)
  assert.match(text, /^CONFIG_CAMERA_SC2336=y$/m)
  assert.match(text, /^CONFIG_CAMERA_SC2336_MIPI_RAW8_1024x600_30FPS=y$/m)
})
