// Builds an app as an installable program (.geapp) for a Home firmware: the
// app's own code only -- its generated C++, fonts, bundled assets and native
// sources -- compiled position-independent and linked as a RISC-V shared
// object (RISC-V, or Xtensa on the ESP32-S3) with no runtime, framework or libc in it. Home's loader
// (targets/esp32/geapp/geapp_loader.cpp) binds its imports to Home's exports
// on the device.
//
//   gea build --board <alias> --app <id> --geapp [--home <home-id>] [--install]
//
// A program compiles exactly like Home's own app code does: Home's build
// config, Home's compile flags (geatsc_active_archive's), Home's defines. The
// ABI string Home was built with goes into the manifest, and Home refuses a
// program whose string differs.
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { cliBin } from '../context.mjs'
import { CliError, ExitCode, fail } from '../errors.mjs'
import { programEntryName, manifestVersion, readGeapp, writeGeapp } from '../geapp-package.mjs'
import { signGeapp } from '../geapp-sign.mjs'
import { defaultSigning, readIdentity, readJsonFile } from '../signing-identity.mjs'
import { appSummary, appTargetConfig } from '../manifest.mjs'
import { esp32BinaryDir, esp32BuildDir } from './build.mjs'
import { loadSdk, writeSdk } from './geapp-sdk.mjs'

// Where a firmware without the APPS registry command (built before it) keeps
// its apps: the folder layout pushed file by file.
const LEGACY_APPS_DIR = '/nand/apps'
// The program entry Home's loader reads (@geastack/geaos hosts/esp32/geapp_host.h),
// by the core Home's compiler builds for.
export function programTargetKey(compiler) {
  return /xtensa-esp32s3-elf-/.test(path.basename(compiler)) ? 'esp32-xtensa-s3' : 'esp32-riscv32'
}

// The program objects are compiled for the same core as Home, without the
// table-jump extension: a cm.jalt table lives at a fixed address (the jvt CSR),
// which position-independent code cannot share with Home.
function programArch(flags) {
  return flags.map((flag) => (flag.startsWith('-march=') ? flag.replace(/_zcmt(?=_|$)/, '') : flag))
}

// A response file as GCC reads it: whitespace-separated, with double quotes
// grouping and backslash escapes.
function parseResponseFile(text) {
  const args = []
  let current = ''
  let quoted = false
  let any = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\' && i + 1 < text.length) {
      current += text[++i]
      any = true
    } else if (c === '"') {
      quoted = !quoted
      any = true
    } else if (!quoted && /\s/.test(c)) {
      if (any) args.push(current)
      current = ''
      any = false
    } else {
      current += c
      any = true
    }
  }
  if (any) args.push(current)
  return args
}

function expandResponseFiles(args) {
  return args.flatMap((arg) => (arg.startsWith('@') && existsSync(arg.slice(1)) ? expandResponseFiles(parseResponseFile(readFileSync(arg.slice(1), 'utf8'))) : [arg]))
}

function readJson(file, what) {
  if (!existsSync(file)) fail(`${what} not found: ${file}`, ExitCode.missingDependency)
  return JSON.parse(readFileSync(file, 'utf8'))
}

// Home's own compile of its generated app code: the compiler and the flags,
// with Home's app directories taken out.
function homeCompile(homeBinaryDir, homeId, targetDir = '') {
  const rsp = path.join(homeBinaryDir, 'esp-idf', 'main', 'CMakeFiles', 'geatsc_active_archive.CXX.rsp')
  if (!existsSync(rsp)) fail(`Home has not been built (no ${rsp}). Build it first: gea build --board <alias> --app ${homeId}`, ExitCode.missingDependency)
  const commands = readJson(path.join(homeBinaryDir, 'compile_commands.json'), 'Home compile database')
  const homeGenerated = path.join(homeBinaryDir, 'apps', homeId)
  const entry = commands.find((command) => command.command?.includes('geatsc_active_archive.CXX.rsp')) ||
    commands.find((command) => command.file?.startsWith(homeGenerated))
  if (!entry) fail(`Home's compile database has no entry for its generated app code (${homeGenerated}).`, ExitCode.missingDependency)
  const compiler = entry.command.trim().split(/\s+/).find((token) => /g\+\+(\.exe)?$/.test(token))
  if (!compiler) fail(`Could not find the C++ compiler in Home's compile command: ${entry.command}`, ExitCode.missingDependency)
  let flags = expandResponseFiles(parseResponseFile(readFileSync(rsp, 'utf8')))
  // The board's managed_components is a link to whichever build ran last
  // (bindManagedComponents); Home's SDK headers are in Home's own copy.
  if (targetDir) {
    const shared = path.join(targetDir, 'managed_components')
    const own = path.join(homeBinaryDir, 'managed_components')
    flags = flags.map((flag) => flag.split(shared + path.sep).join(own + path.sep))
  }
  return { compiler, flags, homeGenerated }
}

function isXtensa(compiler) {
  return /xtensa-/.test(path.basename(compiler))
}

// Xtensa runs program code through the instruction bus, kCodeOffset above its
// data address, and can only load data through the data bus (a load from the
// code alias is a LoadStoreError). The loader moves an address to the
// instruction bus when it falls in the executable segment, so that segment
// must hold code alone. The toolchain's default shared-object script puts
// .rodata, .got.loc and the exception tables beside .text in one R+X segment,
// and it has no -z separate-code layout: a string literal's address went to
// the code alias and the first read of it panicked. This script is that
// default with a page break on each side of .text, which with -z separate-code
// gives .text its own segment; 128-byte pages (an instruction-cache line, what
// the loader aligns the image to) keep the padding small.
export function separateCodeScript(defaultScript) {
  const body = /^=+\n([\s\S]*?)\n=+\s*$/m.exec(defaultScript)?.[1] || ''
  const breakBefore = (text, section) => {
    const anchor = new RegExp(`^(\\s*)(\\${section}\\s+:)`, 'm')
    if (!anchor.test(text)) fail(`The linker's default script has no ${section} output section; cannot place program code alone.`, ExitCode.buildFailed)
    return text.replace(anchor, (_, indent, rest) => `${indent}. = ALIGN (CONSTANT (MAXPAGESIZE));\n${indent}${rest}`)
  }
  return breakBefore(breakBefore(body, '.text'), '.rodata')
}

function xtensaProgramLinkFlags(compiler, objectDir) {
  const ld = compiler.replace(/g\+\+(\.exe)?$/, 'ld$1')
  const verbose = spawnSync(ld, ['-shared', '--verbose'], { encoding: 'utf8' })
  if (verbose.status !== 0) fail(`Cannot read the linker's default script (${ld} --verbose): ${verbose.stderr || verbose.error?.message || ''}`, ExitCode.buildFailed)
  const script = path.join(objectDir, 'program-sections.ld')
  writeFileSync(script, separateCodeScript(verbose.stdout))
  return ['-Wl,-z,separate-code', '-Wl,-z,max-page-size=128', '-Wl,-z,common-page-size=128', `-Wl,-T,${script}`]
}

function programFlags(home, { homeId, homeRoot, generatedDir, includeDirs }) {
  const homeNative = homeRoot ? path.join(homeRoot, 'native') : ''
  const out = []
  for (const flag of programArch(home.flags)) {
    if (flag.startsWith('-I') || flag.startsWith('-iquote')) {
      const dir = flag.replace(/^-I|^-iquote/, '')
      if (dir === home.homeGenerated || (homeNative && dir.startsWith(homeNative)) || (homeRoot && dir.startsWith(homeRoot + path.sep))) continue
    }
    if (/^-DGEA_EMBEDDED_GEAPP_HOST=|^-DGEA_GEAPP_ABI=|^-DGEA_GEAPP_TRUST_ROOTS=|^-DGEA_GEAPP_REVOCATION_URL=|^-DGEA_GEAPP_BUNDLE=/.test(flag)) continue
    // The host app's id names generated headers; the program's own replace them.
    if (flag === `-DGEA_EMBEDDED_APP=${homeId}`) continue
    out.push(flag)
  }
  // Generated code: warnings are geatsc's to fix, not a reason to fail the program.
  // A loaded program has no TLS block: the task's thread pointer addresses
  // Home's, and this toolchain only emits local-exec TLS (offsets fixed at
  // Home's link). A program runs on the runtime loop's thread, so its
  // thread_local scratch (the regex matcher's buffer) is an ordinary static.
  out.push('-Dthread_local=')
  // The ABI record (dwarf-abi.mjs) needs the layout of every Home class the
  // program uses. GCC describes a class with virtual functions only where its
  // vtable is emitted -- in Home, never in the program -- so without this a
  // program calling Home's virtual functions would record nothing to check.
  out.push('-femit-class-debug-always')
  out.push('-Wno-error', '-w', '-fPIC', ...(isXtensa(home.compiler) ? [] : ['-mno-relax']), `-I${generatedDir}`, ...includeDirs.map((dir) => `-I${dir}`))
  return out
}

function run(command, args, { cwd, env, label }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(output) : reject(new CliError(`${label} failed (exit ${code}):\n${output.slice(-6000)}`, ExitCode.buildFailed))))
  })
}

async function compileAll(jobs, concurrency) {
  const queue = [...jobs]
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
    while (queue.length) await queue.shift()()
  })
  await Promise.all(workers)
}

function newerThan(target, sources) {
  if (!existsSync(target)) return false
  const time = statSync(target).mtimeMs
  return sources.every((source) => existsSync(source) && statSync(source).mtimeMs <= time)
}

// The files a compiled object was built from, by the compiler's own account
// (-MD): its source and every header it included. Missing, the object is
// treated as stale -- a header changed under an object rebuilt from its .cpp
// alone leaves a program whose type layouts differ from Home's.
export function depfileInputs(text) {
  const body = text.replace(/\\\r?\n/g, ' ')
  const colon = body.search(/:(\s|$)/)
  if (colon < 0) return null
  return body.slice(colon + 1).split(/(?<!\\)\s+/).filter(Boolean).map((name) => name.replace(/\\(.)/g, '$1'))
}

function objectFresh(object, depfile, extra) {
  if (!existsSync(depfile)) return false
  const inputs = depfileInputs(readFileSync(depfile, 'utf8'))
  return inputs !== null && newerThan(object, [...inputs, ...extra])
}

function readelfFor(compiler) {
  return compiler.replace(/g\+\+(\.exe)?$/, 'readelf$1')
}

// The names a program binds from Home: undefined, non-weak dynamic symbols.
// The bytes a program needs once loaded: the end of its highest PT_LOAD
// segment (code, data and zeroed data), as the loader allocates it.
export function programImageBytes(readelfProgramHeaders) {
  let span = 0
  for (const line of readelfProgramHeaders.split('\n')) {
    const m = line.trim().match(/^LOAD\s+0x[0-9a-f]+\s+(0x[0-9a-f]+)\s+0x[0-9a-f]+\s+0x[0-9a-f]+\s+(0x[0-9a-f]+)/i)
    if (m) span = Math.max(span, Number(BigInt(m[1]) + BigInt(m[2])))
  }
  return span
}

// The sections in the executable segment, from `readelf -lW`: the segment
// whose flags include E, matched to its row of the section-to-segment map.
export function executableSegmentSections(readelfProgramHeaders) {
  const lines = readelfProgramHeaders.split('\n')
  const segments = lines.filter((line) => /^\s+[A-Z_]+\s+0x/.test(line)).map((line) => line.trim())
  const index = segments.findIndex((line) => /^LOAD\b/.test(line) && /\bR?W?E\s+0x[0-9a-f]+$/i.test(line))
  if (index < 0) return null
  const row = lines.find((line) => new RegExp(`^\\s+0*${index}\\s`).test(line) && !/0x/.test(line))
  return row ? row.trim().split(/\s+/).slice(1) : []
}

function programImports(readelf, so) {
  const output = spawnSync(readelf, ['--dyn-syms', '-W', so], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout || ''
  const imports = new Set()
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*\d+:\s+[0-9a-f]+\s+\S+\s+(\S+)\s+(\S+)\s+\S+\s+UND\s+(\S+)/)
    if (!match) continue
    const [, , bind, name] = match
    if (bind === 'WEAK' || !name) continue
    imports.add(name.replace(/@.*$/, ''))
  }
  return imports
}

// The names the loader binds specially, never through the export table.
const LOADER_PROVIDED = new Set(['__cxa_atexit'])

function chooseIcon(app) {
  const icons = app.icons || {}
  const sizes = Object.keys(icons).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const size = sizes.find((candidate) => candidate >= 120) ?? sizes[sizes.length - 1]
  return size === undefined ? '' : path.join(app.root, icons[size])
}

async function writeIcon(source, target, ctx) {
  try {
    const { createRequire } = await import('node:module')
    const sharp = createRequire(path.join(ctx.projectRoot, 'package.json'))('sharp')
    await sharp(source).resize(128, 128, { fit: 'cover' }).png().toFile(target)
  } catch {
    copyFileSync(source, target)
  }
}

function devctl(ctx, selection, env, args, { capture = false } = {}) {
  return spawnSync(process.execPath, [cliBin, 'devctl', ...args, '--board', selection.boardName || selection.target], {
    cwd: ctx.projectRoot,
    env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: capture ? 'utf8' : undefined
  })
}

// The volume a new app goes to, from the board's own registry; null when the
// firmware predates it.
export function parseInstallVolume(text) {
  const lines = String(text || '').split(/\r?\n/).filter((line) => /\S/.test(line) && !line.startsWith('flash partition:'))
  if (!lines.length) return null
  const volumes = lines.map((line) => {
    const [id, root, ...flags] = line.trim().split(/\s+/)
    return { id, root, install: line.includes('(install target)'), readOnly: flags.includes('read-only') }
  })
  return volumes.find((v) => v.install && !v.readOnly) || volumes.find((v) => !v.readOnly) || null
}

// Free space on the volume mounted at `root`, from the board's
// "flash partition: mounted apps at /apps: 9996 KB, 120 KB free" line; null
// when the board does not report it.
export function volumeFreeKb(text, root) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /mounted \S+ at (\S+): \d+ KB, (\d+) KB free/.exec(line)
    if (match && match[1] === root.replace(/\/$/, '')) return Number(match[2])
  }
  return null
}

// One package, pushed to a hidden name in the volume's apps folder and
// committed by the board (GEADEV APPS INSTALL): it checks every entry, the
// target and the ABI before the app replaces the installed one, so a cut
// transfer or a mismatched build never leaves a half-installed app.
function installOnBoard({ ctx, selection, app, env, packageDir, geappFile, log }) {
  // A board that does not answer (still booting from a flash a moment ago,
  // busy) is not a firmware without the registry: ask again, and stop rather
  // than guess a folder (a wrong guess wrote apps to /nand on a board that has
  // none).
  let volumes = devctl(ctx, selection, env, ['apps', 'volumes'], { capture: true })
  if (volumes.status !== 0 && /timed out/.test(`${volumes.stdout || ''}${volumes.stderr || ''}`)) volumes = devctl(ctx, selection, env, ['apps', 'volumes'], { capture: true })
  const answer = `${volumes.stdout || ''}${volumes.stderr || ''}`
  if (volumes.status !== 0 && !/unknown|usage/i.test(answer)) fail(`${selection.boardName || selection.target} did not answer (apps volumes): ${answer.trim().split('\n')[0] || 'no reply'}`, ExitCode.deployFailed)
  const volume = volumes.status === 0 ? parseInstallVolume(volumes.stdout) : null
  if (!volume && !packageDir) fail(`${selection.boardName || selection.target} runs a Home without the app registry; flash a current Home first.`, ExitCode.deployFailed)
  if (volume) {
    const staged = `${volume.root.replace(/\/$/, '')}/apps/.${app.id}.upload`
    // The package is staged next to the installed apps before it replaces
    // one, so it needs its whole size free. Refuse before a long upload that
    // has nowhere to land.
    const freeKb = volumeFreeKb(volumes.stdout, volume.root)
    const needKb = Math.ceil(statSync(geappFile).size / 1024)
    if (freeKb != null && freeKb < needKb) {
      fail(`${volume.id} ${volume.root} has ${freeKb} KB free; ${app.id} needs ${needKb} KB. Uninstall an app first (gea devctl --board ${selection.boardName || selection.target} apps uninstall <id>).`, ExitCode.deployFailed)
    }
    log(`push ${path.basename(geappFile)} -> ${staged} (${volume.id})`)
    if (devctl(ctx, selection, env, ['push', geappFile, staged]).status !== 0) fail('Pushing the package to the board failed.', ExitCode.deployFailed)
    const committed = devctl(ctx, selection, env, ['apps', 'install', staged], { capture: true })
    if (committed.status !== 0) {
      const reason = `${committed.stdout || ''}${committed.stderr || ''}`.trim()
      fail(`The board refused ${app.id}: ${reason || 'no reason given'}`, ExitCode.deployFailed)
    }
    log(`installed ${app.id} on ${volume.id}`)
    return
  }
  log('this firmware has no app registry command; installing as a folder in ' + LEGACY_APPS_DIR)
  for (const file of ['program.so', 'manifest.json', 'icon.png']) {
    const local = path.join(packageDir, file)
    if (!existsSync(local)) continue
    const remote = `${LEGACY_APPS_DIR}/${app.id}/${file}`
    log(`push ${file} -> ${remote}`)
    if (devctl(ctx, selection, env, ['push', local, remote]).status !== 0) fail(`Pushing ${file} to the board failed.`, ExitCode.deployFailed)
  }
}

// Every GeaOS package comes out signed with the identity in
// ~/.geastack/signing.json (signing-identity.mjs), so a device shows who made
// it; with none set, the package is unsigned and devices say so.
function signBuiltPackage(geappFile, env, log) {
  let signing
  try {
    signing = defaultSigning(env)
  } catch (error) {
    fail(`cannot read the signing setup: ${error.message}`, ExitCode.usage)
  }
  if (!signing) return
  try {
    const identity = readIdentity(signing.identity)
    const certificate = signing.certificate ? readJsonFile(signing.certificate) : null
    writeFileSync(geappFile, signGeapp(readFileSync(geappFile), identity, certificate))
    const via = certificate?.issuer ? `, certified by ${certificate.issuer.name}` : certificate ? ', certified' : ', no certificate: devices show it as unverified'
    log(`signed ${path.basename(geappFile)} as ${identity.developer}${via}`)
  } catch (error) {
    fail(`cannot sign ${path.basename(geappFile)} with ${signing.identity}: ${error.message} (GEA_SIGN=0 builds it unsigned)`, ExitCode.usage)
  }
}

// A built .geapp (from gea app build, or one someone sent) onto a board.
export function installGeappFile({ ctx, selection, env = ctx.env || process.env, geappFile, stdout = console.log }) {
  const entries = readGeapp(readFileSync(geappFile))
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
  if (!manifestEntry) fail(`${geappFile} has no manifest.json.`, ExitCode.usage)
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  if (typeof manifest.id !== 'string' || !manifest.id) fail(`${geappFile}: its manifest names no app id.`, ExitCode.usage)
  installOnBoard({ ctx, selection, app: { id: manifest.id }, env, packageDir: null, geappFile, log: (line) => stdout(`[geapp] ${line}`) })
  return manifest
}

// What a program builds against: a local Home build, or an SDK package
// (gea app sdk) when `sdkFile` is given.
function homeSource(ctx, selection, env, homeId, sdkFile) {
  if (sdkFile) {
    const loaded = loadSdk(sdkFile, esp32BuildDir(ctx, selection, '.geasdk', env))
    if (loaded.sdk.board !== selection.target) fail(`The SDK is for ${loaded.sdk.board}; this board is ${selection.target}.`, ExitCode.usage)
    return { sdk: loaded.sdk, home: loaded.home, buildConfigFile: loaded.buildConfigFile, exportsFile: loaded.exportsFile, abiFile: loaded.abiFile }
  }
  const homeBinaryDir = esp32BinaryDir(esp32BuildDir(ctx, selection, homeId, env), env)
  return {
    sdk: readJson(path.join(homeBinaryDir, 'geapp-sdk.json'), `Home's program SDK (build ${homeId} first, or pass --sdk <file.geasdk>)`),
    home: homeCompile(homeBinaryDir, homeId, selection.targetDir),
    buildConfigFile: path.join(homeBinaryDir, 'gea-build-config.json'),
    exportsFile: path.join(homeBinaryDir, 'gea_embedded.elf.exports'),
    abiFile: path.join(homeBinaryDir, 'gea_embedded.elf.abi.json'),
    homeBinaryDir
  }
}

// Writes an SDK package from the board's built Home (gea app sdk).
export function exportGeappSdk({ ctx, selection, env = ctx.env || process.env, homeId = 'home', out, stdout = console.log }) {
  if (selection.adapter !== 'esp32-idf') fail('gea app sdk exports ESP32 Home SDKs only.', ExitCode.usage)
  const source = homeSource(ctx, selection, env, homeId, '')
  const exportsText = existsSync(source.exportsFile) ? readFileSync(source.exportsFile, 'utf8') : fail(`Home has no export list (${source.exportsFile}); rebuild Home.`, ExitCode.missingDependency)
  const flags = programFlags(source.home, { homeId, homeRoot: source.sdk.homeRoot, generatedDir: '', includeDirs: [] })
    .filter((flag) => flag !== '-I' && !['-Dthread_local=', '-femit-class-debug-always', '-Wno-error', '-w', '-fPIC', '-mno-relax'].includes(flag))
  const idfComponents = flags.map((flag) => /^-I(.*[/\\]esp-idf[^/\\]*)[/\\]components[/\\]/.exec(flag)?.[1]).find(Boolean)
  if (!existsSync(source.abiFile)) fail(`Home has no ABI tables (${source.abiFile}); rebuild Home.`, ExitCode.missingDependency)
  const { bytes, files, unmapped } = writeSdk({
    sdk: source.sdk,
    buildConfig: readJson(source.buildConfigFile, 'Home build config'),
    exportsText,
    homeAbiText: readFileSync(source.abiFile, 'utf8'),
    compiler: source.home.compiler,
    flags,
    roots: [['idf', idfComponents || ''], ['build', source.homeBinaryDir], ['geastack', path.join(ctx.cwd, 'node_modules', '@geastack')], ['targets', ctx.targetsRoot], ['core', ctx.corePackageDir]]
  })
  const file = path.resolve(ctx.cwd, out || `${source.sdk.board}-${source.sdk.abi}.geasdk`)
  writeFileSync(file, bytes)
  stdout(`[geapp] wrote ${path.relative(ctx.cwd, file)}: ABI ${source.sdk.abi}, ${files} headers, ${(bytes.length / 1048576).toFixed(1)} MB${unmapped ? ` (${unmapped} include roots outside the known trees)` : ''}`)
  return file
}

export async function buildGeapp({ ctx, selection, app, env = ctx.env || process.env, homeId = 'home', install = false, sdkFile = '', stdout = console.log, stderr = console.error }) {
  if (selection.adapter !== 'esp32-idf') fail('--geapp builds programs for ESP32 Home firmware only.', ExitCode.usage)
  if (app.id === homeId) fail(`${app.id} is the Home firmware itself; build it without --geapp.`, ExitCode.usage)
  const log = (line) => stdout(`[geapp] ${line}`)

  const source = homeSource(ctx, selection, env, homeId, sdkFile)
  const { sdk, home } = source
  const readelf = readelfFor(home.compiler)

  const summary = appSummary(ctx, app)
  const config = appTargetConfig(app, 'esp32', selection.target)
  const outDir = path.join(esp32BuildDir(ctx, selection, app.id, env), 'geapp')
  const generatedDir = path.join(outDir, 'gen')
  const objectDir = path.join(outDir, 'obj')
  const packageDir = path.join(outDir, 'package', app.id)
  mkdirSync(generatedDir, { recursive: true })
  mkdirSync(objectDir, { recursive: true })
  rmSync(packageDir, { recursive: true, force: true })
  mkdirSync(packageDir, { recursive: true })

  if (config.prebuild) {
    log(`prebuild: ${config.prebuild}`)
    const result = spawnSync(config.prebuild, { cwd: app.root, shell: true, stdio: 'inherit', env })
    if (result.status !== 0) fail(`App prebuild exited ${result.status}: ${config.prebuild}`, ExitCode.buildFailed)
  }

  // TSX -> C++, the same pipeline Home's own app went through, with Home's
  // build settings so the program's code agrees with Home's about every type.
  const displayWidth = home.flags.find((flag) => flag.startsWith('-DGEA_EMBEDDED_DISPLAY_WIDTH='))?.split('=')[1]
  const displayHeight = home.flags.find((flag) => flag.startsWith('-DGEA_EMBEDDED_DISPLAY_HEIGHT='))?.split('=')[1]
  const fontViewportArgs = displayWidth && displayHeight
    ? ['--font-viewport-width', displayWidth, '--font-viewport-height', displayHeight]
    : []
  const fontRatio = home.flags.find((flag) => flag.startsWith('-DGEA_EMBEDDED_CSS_DEVICE_PIXEL_RATIO='))?.split('=')[1]
    || sdk.cssDevicePixelRatio || '1.0'
  const emitArgs = [
    path.join(ctx.corePackageDir, 'scripts', 'build-gea-vite-geatsc.mjs'),
    '--build-config', source.buildConfigFile,
    '--app-dir', app.root,
    '--entry', app.entry,
    '--cpp-board', sdk.board,
    '--out-dir', generatedDir,
    '--geatsc-bin', path.join(ctx.compilerPackageDir, 'dist', 'cli.js'),
    ...fontViewportArgs,
    '--font-device-pixel-ratio', fontRatio,
    '--pixel-panel-endian', '1',
    '--gea-ir-backend',
    '--cpp-prelude-symbol', 'gea_plugin_cpp_register_prelude',
    // Home calls it between unmounting the program and its static destructors
    // (program::Hooks::releaseGlobals), so what the program held is collected.
    '--release-globals-symbol', 'gea_program_release_globals',
    ...app.compilerPlugins.flatMap((plugin) => ['--extra-geatsc-plugin', path.join(app.root, plugin)])
  ]
  log(`compiling ${app.id} to C++ against Home ${sdk.home} (ABI ${sdk.abi})`)
  await run(process.execPath, emitArgs, { cwd: app.root, env: { ...env, GEA_BUILD_CONFIG_JSON: source.buildConfigFile }, label: 'geatsc' })

  const sourceList = path.join(generatedDir, 'geatsc-sources.txt')
  const generated = readFileSync(sourceList, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
  const nativeSources = summary.nativeSourcePaths
  const sources = [
    ...generated,
    path.join(generatedDir, 'gea_embedded_font_generated.cpp'),
    path.join(generatedDir, 'gea_embedded_assets_generated.cpp'),
    ...nativeSources
  ].filter((source) => existsSync(source))
  const includeDirs = [...new Set(nativeSources.map((source) => path.dirname(source)))]
  const flags = programFlags(home, { homeId, homeRoot: sdk.homeRoot, generatedDir, includeDirs })
  const flagsFile = path.join(objectDir, 'cxxflags.rsp')
  const flagsText = flags.map((flag) => (/[\s"\\]/.test(flag) ? `"${flag.replace(/(["\\])/g, '\\$1')}"` : flag)).join('\n') + '\n'
  const flagsChanged = !existsSync(flagsFile) || readFileSync(flagsFile, 'utf8') !== flagsText
  if (flagsChanged) writeFileSync(flagsFile, flagsText)

  const crtDir = path.join(ctx.targetsRoot, 'targets', 'esp32', 'geapp')
  const objects = []
  const jobs = []
  const objectFor = (source, index) => path.join(objectDir, `${String(index).padStart(3, '0')}-${path.basename(source).replace(/\.[^.]+$/, '')}.o`)
  sources.forEach((source, index) => {
    const object = objectFor(source, index)
    objects.push(object)
    const depfile = object.replace(/\.o$/, '.d')
    if (!flagsChanged && objectFresh(object, depfile, [source, sourceList])) return
    jobs.push(async () => {
      log(`c++ ${path.relative(ctx.projectRoot, source)}`)
      await run(home.compiler, [`@${flagsFile}`, '-MD', '-MF', depfile, '-c', source, '-o', object], { cwd: generatedDir, env, label: `compiling ${source}` })
    })
  })
  const crtFlags = programArch(home.flags).filter((flag) => /^-march=|^-mabi=|^-mtune=|^-specs=/.test(flag))
  const crtBegin = path.join(objectDir, 'crtbegin.o')
  const crtEnd = path.join(objectDir, 'crtend.o')
  jobs.push(() => run(home.compiler.replace(/g\+\+(\.exe)?$/, 'gcc$1'), [...crtFlags, '-fPIC', '-O2', '-c', path.join(crtDir, 'geapp_crtbegin.c'), '-o', crtBegin], { env, label: 'crtbegin' }))
  jobs.push(() => run(home.compiler.replace(/g\+\+(\.exe)?$/, 'gcc$1'), [...crtFlags, '-c', path.join(crtDir, 'geapp_crtend.S'), '-o', crtEnd], { env, label: 'crtend' }))
  await compileAll(jobs, Math.max(2, Math.min(os.availableParallelism?.() || 4, 8)))

  // No libc, no libstdc++, no libgcc: every one of those comes from Home, so
  // the program shares Home's heap, its runtime's singletons and its unwinder.
  const so = path.join(packageDir, 'program.so')
  log('linking program.so')
  // No -specs: picolibc's specs bring its startup files, libraries and linker
  // script, all of which belong to Home.
  const linkFlags = crtFlags.filter((flag) => !flag.startsWith('-specs='))
  await run(home.compiler, [
    ...linkFlags, '-shared', '-nostdlib', '-fPIC',
    '-Wl,--eh-frame-hdr', '-Wl,--hash-style=sysv', '-Wl,-z,noexecstack',
    // Xtensa: code alone in the executable segment, so the loader can tell
    // the addresses it must move to the instruction bus from data addresses.
    ...(isXtensa(home.compiler) ? xtensaProgramLinkFlags(home.compiler, objectDir) : ['-Wl,--no-relax']),
    '-o', so, crtBegin, ...objects, crtEnd
  ], { env, label: 'link' })

  if (isXtensa(home.compiler)) {
    const headers = spawnSync(readelf, ['-lW', so], { encoding: 'utf8' }).stdout || ''
    const code = executableSegmentSections(headers)
    const strays = (code || []).filter((name) => !/^\.(text|init|fini|plt)/.test(name))
    if (!code || strays.length) fail(`program.so's executable segment holds ${strays.join(', ') || 'nothing readable'} beside its code; the loader would move those addresses to the instruction bus, where data cannot be read.`, ExitCode.buildFailed)
  }

  // Debug info stays in the unstripped copy beside the objects (for addr2line
  // against a crash); the board gets the loadable image and its dynamic symbols.
  copyFileSync(so, path.join(objectDir, 'program.debug.so'))
  await run(home.compiler.replace(/g\+\+(\.exe)?$/, 'strip$1'), ['--strip-all', so], { env, label: 'strip' })

  // Every import must be something Home exports.
  const exportsList = source.exportsFile
  if (!existsSync(exportsList)) fail(`Home has no export list (${exportsList}); rebuild Home.`, ExitCode.missingDependency)
  const exported = new Set(readFileSync(exportsList, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean))
  const imports = programImports(readelf, so)
  const missing = [...imports].filter((name) => !exported.has(name) && !LOADER_PROVIDED.has(name)).sort()
  if (missing.length) {
    stderr(`[geapp] ${app.id} imports ${missing.length} symbol(s) Home does not export:`)
    stderr(missing.slice(0, 40).map((name) => `  ${name}`).join('\n') + (missing.length > 40 ? `\n  ... ${missing.length - 40} more` : ''))
    fail(`Home exports its framework, libc and libstdc++; these are none of them. If Home is older than the framework ${app.id} builds against, rebuild Home (gea build --board <alias> --app ${homeId}) and flash it.`, ExitCode.buildFailed)
  }

  const targetKey = programTargetKey(home.compiler)
  // What the program was compiled against (type layouts, the signatures of
  // what it imports), from its DWARF: checked here against Home, and packaged
  // so the device checks it against whatever firmware it later runs on.
  if (!source.abiFile || !existsSync(source.abiFile)) {
    fail(source.abiFile ? `Home has no ABI tables (${source.abiFile}); rebuild Home (gea build --board <alias> --app ${homeId}).` : 'This SDK predates program ABI records; export it again from its Home (gea app sdk).', ExitCode.missingDependency)
  }
  const dwarfAbi = await import(pathToFileURL(path.join(ctx.targetsRoot, 'targets', 'esp32', 'geapp', 'dwarf-abi.mjs')).href)
  const abiRecord = dwarfAbi.programAbiEntry(
    dwarfAbi.abiFacts(readFileSync(path.join(objectDir, 'program.debug.so'))),
    imports,
    dwarfAbi.readHomeAbi(source.abiFile, { readFileSync })
  )
  const differ = [...abiRecord.layoutMismatches, ...abiRecord.signatureMismatches]
  if (differ.length) {
    stderr(differ.slice(0, 20).map((name) => `  ${name}`).join('\n') + (differ.length > 20 ? `\n  ... ${differ.length - 20} more` : ''))
    fail(`${app.id} was compiled against headers that differ from the ones Home was built with (${abiRecord.layoutMismatches.length} type layouts, ${abiRecord.signatureMismatches.length} signatures). Rebuild Home from the same sources, or build against its SDK.`, ExitCode.buildFailed)
  }
  const abiEntryName = dwarfAbi.abiEntryName(targetKey)
  mkdirSync(path.join(packageDir, path.dirname(abiEntryName)), { recursive: true })
  writeFileSync(path.join(packageDir, abiEntryName), abiRecord.entry)
  const imageBytes = programImageBytes(spawnSync(readelf, ['-lW', so], { encoding: 'utf8' }).stdout || '')
  if (!imageBytes) fail(`${app.id}: the linked program has no loadable segment (${so}).`, ExitCode.buildFailed)
  const manifest = {
    id: app.id,
    name: app.name || app.id,
    version: manifestVersion(app.version),
    abi: sdk.abi,
    present: config.display?.present === 'async' ? 'async' : 'sync',
    programBytes: { [targetKey]: imageBytes }
  }
  // gea.targets.esp32.geapp: what the app asks of GeaOS. Permissions are
  // checked by the board (an unknown name refuses the app); pinAssets keeps
  // its assets in memory so it survives its card being pulled.
  const geaos = config.geapp || {}
  if (Array.isArray(geaos.permissions) && geaos.permissions.length) manifest.permissions = geaos.permissions.map(String)
  if (geaos.pinAssets === true) manifest.pinAssets = true
  const icon = chooseIcon(app)
  const iconFile = path.join(packageDir, 'icon.png')
  if (icon && existsSync(icon)) await writeIcon(icon, iconFile, ctx)
  if (existsSync(iconFile)) manifest.icon = 'icon.png'
  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  writeFileSync(path.join(packageDir, 'manifest.json'), manifestText)
  // The same app as one file, to copy onto a card or send over the air:
  // <volume>/apps/<id>.geapp.
  const geappFile = path.join(outDir, 'package', `${app.id}.geapp`)
  writeFileSync(geappFile, writeGeapp([
    ['manifest.json', manifestText],
    ...(existsSync(iconFile) ? [['icon.png', readFileSync(iconFile)]] : []),
    [programEntryName(targetKey), readFileSync(so)],
    [abiEntryName, abiRecord.entry]
  ]))
  signBuiltPackage(geappFile, env, log)
  const size = statSync(so).size
  log(`${app.id}: ${(size / 1024).toFixed(0)} KiB program, ABI ${sdk.abi} (${abiRecord.layouts} type layouts, ${abiRecord.signatures} import signatures recorded) -> ${packageDir} and ${geappFile}`)

  if (install) installOnBoard({ ctx, selection, app, env, packageDir, geappFile, log })
  return { packageDir, geappFile, manifest }
}
