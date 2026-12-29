// Builds an app as an installable program (.geapp) for a Home firmware: the
// app's own code only -- its generated C++, fonts, bundled assets and native
// sources -- compiled position-independent and linked as a shared object
// per chip (RISC-V or Xtensa) with no runtime, framework or libc in it. Home's loader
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
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { compactXtensaSymbols, prepareXtensaObject } from './xtensa-geapp.mjs'
import { resolveBoardSelection } from '../boards/resolve.mjs'
import { cliBin } from '../context.mjs'
import { CliError, ExitCode, fail } from '../errors.mjs'
import { programEntryName, manifestVersion, readGeapp, writeGeapp } from '../geapp-package.mjs'
import { signGeapp } from '../geapp-sign.mjs'
import { defaultSigning, readIdentity, readJsonFile } from '../signing-identity.mjs'
import { appSummary, appTargetConfig } from '../manifest.mjs'
import { buildEsp32Firmware, esp32BinaryDir, esp32BuildDir, firmwareBuildId, programTargetKey } from './build.mjs'
import { resolveAppCapabilities } from './capabilities.mjs'
import { rewriteObjectFile } from './riscv-pic.mjs'
import { loadSdk, writeSdk } from './geapp-sdk.mjs'

// Where a firmware without the APPS registry command (built before it) keeps
// its apps: the folder layout pushed file by file.
const LEGACY_APPS_DIR = '/nand/apps'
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

// The spec file that keeps a program's thread_local initial-exec (programFlags).
const geappTlsSpecs = (ctx) => path.join(ctx.targetsRoot, 'targets', 'esp32', 'geapp', 'geapp_tls.specs')

function programFlags(home, { homeId, homeRoot, generatedDir, includeDirs, tlsSpecs }) {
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
  // thread_local stays thread-local: a program's Worker runs on its own task,
  // and the runtime's per-thread state (the active realm, the allocation
  // pools) must be that task's. Initial-exec reads each variable's offset
  // from the GOT, where the loader writes Home's offset for a variable Home
  // also has and a place in Home's program TLS area for the program's own.
  // picolibc.specs would force local-exec, which a shared object cannot use.
  out.push(`-specs=${tlsSpecs}`)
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
// The program's PT_TLS segment from readelf -lW (null when it has none): its
// thread-local variables, which the loader places in an area of every task's
// TLS block (geapp_loader.cpp, "Thread-local storage").
export const PROGRAM_TLS_BYTES = 64
export function programThreadLocals(readelfProgramHeaders) {
  for (const line of readelfProgramHeaders.split('\n')) {
    const m = line.trim().match(/^TLS\s+0x[0-9a-f]+\s+0x[0-9a-f]+\s+0x[0-9a-f]+\s+(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+\S+\s+(0x[0-9a-f]+)/i)
    if (m) return { filesz: Number(m[1]), memsz: Number(m[2]), align: Number(m[3]) }
  }
  return null
}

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
const LOADER_PROVIDED = new Set(['__cxa_atexit', '__cxa_thread_atexit'])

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

// The ESP-IDF components in Home's build, or null when it has no record.
function homeComponentNames(homeBinaryDir) {
  const file = path.join(homeBinaryDir, 'project_description.json')
  if (!existsSync(file)) return null
  return Object.keys(JSON.parse(readFileSync(file, 'utf8')).build_component_info || {})
}

// What a program builds against: a local Home build, or an SDK package
// (gea app sdk) when `sdkFile` is given.
function homeSource(ctx, selection, env, homeId, sdkFile) {
  if (sdkFile) {
    const loaded = loadSdk(sdkFile, esp32BuildDir(ctx, selection, '.geasdk', env))
    return { sdk: loaded.sdk, home: loaded.home, buildConfigFile: loaded.buildConfigFile, exportsFile: loaded.exportsFile, abiFile: loaded.abiFile, sdkDir: loaded.dir, components: loaded.components }
  }
  const homeBinaryDir = esp32BinaryDir(esp32BuildDir(ctx, selection, homeId, env), env)
  const sdk = readJson(path.join(homeBinaryDir, 'geapp-sdk.json'), `Home's program SDK (build ${homeId} first, or pass --sdk <file.geasdk>)`)
  const build = firmwareBuildId(readFileSync(path.join(homeBinaryDir, 'gea_embedded.bin')), readFileSync(path.join(homeBinaryDir, 'gea_embedded.elf')))
  if (sdk.geaos?.build !== build) fail('Home SDK does not match the linked firmware. Rebuild Home.', ExitCode.missingDependency)
  return {
    sdk,
    home: homeCompile(homeBinaryDir, homeId, selection.targetDir),
    buildConfigFile: path.join(homeBinaryDir, 'gea-build-config.json'),
    exportsFile: path.join(homeBinaryDir, 'gea_embedded.elf.exports'),
    abiFile: path.join(homeBinaryDir, 'gea_embedded.elf.abi.json'),
    homeBinaryDir,
    components: homeComponentNames(homeBinaryDir)
  }
}

// Writes an SDK package from the board's built Home (gea app sdk).
export function exportGeappSdk({ ctx, selection, env = ctx.env || process.env, homeId = 'home', out, stdout = console.log }) {
  if (selection.adapter !== 'esp32-idf') fail('gea app sdk exports ESP32 Home SDKs only.', ExitCode.usage)
  const source = homeSource(ctx, selection, env, homeId, '')
  const exportsText = existsSync(source.exportsFile) ? readFileSync(source.exportsFile, 'utf8') : fail(`Home has no export list (${source.exportsFile}); rebuild Home.`, ExitCode.missingDependency)
  const flags = programFlags(source.home, { homeId, homeRoot: source.sdk.homeRoot, generatedDir: '', includeDirs: [], tlsSpecs: geappTlsSpecs(ctx) })
    .filter((flag) => flag !== '-I' && !flag.endsWith('geapp_tls.specs') && !['-femit-class-debug-always', '-Wno-error', '-w', '-fPIC', '-mno-relax'].includes(flag))
  const idfComponents = flags.map((flag) => /^-I(.*[/\\]esp-idf[^/\\]*)[/\\]components[/\\]/.exec(flag)?.[1]).find(Boolean)
  if (!existsSync(source.abiFile)) fail(`Home has no ABI tables (${source.abiFile}); rebuild Home.`, ExitCode.missingDependency)
  const { bytes, files, unmapped } = writeSdk({
    sdk: source.sdk,
    buildConfig: readJson(source.buildConfigFile, 'Home build config'),
    exportsText,
    homeAbiText: readFileSync(source.abiFile, 'utf8'),
    compiler: source.home.compiler,
    flags,
    components: source.components,
    roots: [['idf', idfComponents || ''], ['build', source.homeBinaryDir], ['geastack', path.join(ctx.cwd, 'node_modules', '@geastack')], ['targets', ctx.targetsRoot], ['core', ctx.corePackageDir]]
  })
  const file = path.resolve(ctx.cwd, out || `${source.sdk.board}-${source.sdk.abi}.geasdk`)
  writeFileSync(file, bytes)
  stdout(`[geapp] wrote ${path.relative(ctx.cwd, file)}: ABI ${source.sdk.abi}, ${files} headers, ${(bytes.length / 1048576).toFixed(1)} MB${unmapped ? ` (${unmapped} include roots outside the known trees)` : ''}`)
  return file
}

// A compile_commands.json "command": POSIX shell words.
function splitCommand(command) {
  const args = []
  let current = ''
  let any = false
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote === "'") {
      if (c === "'") quote = ''
      else current += c
    } else if (quote === '"') {
      if (c === '"') quote = ''
      else if (c === '\\' && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) current += command[++i]
      else current += c
    } else if (c === "'" || c === '"') {
      quote = c
      any = true
    } else if (c === '\\' && i + 1 < command.length) {
      current += command[++i]
      any = true
    } else if (/\s/.test(c)) {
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

// The ESP-IDF components an app brings (gea.targets.esp32.componentDirs) and
// whatever they require that Home's firmware does not have -- esp-dl and its
// model, say -- compiled into the program. They come from the app's own
// ESP-IDF configuration for this board (configured here if needed), which
// knows every source, define and include each component builds with; each
// is compiled as that build would, against Home's sdkconfig and Home's
// framework headers, position-independent. The app's own components are
// linked whole (their code is what the program calls); the rest go into an
// archive, so only what is used is linked. A prebuilt library in one of them
// is taken apart and, on RISC-V, its absolute addressing rewritten
// PC-relative (riscv-pic.mjs), since it was not built for a shared object.
async function buildAppComponents({ ctx, selection, app, env, config, source, home, programBaseFlags, objectDir, log, stdout, stderr }) {
  if (!config.componentDirs.length) return { objects: [], archives: [] }
  if (!source.components) fail(`${app.id} brings ESP-IDF components (gea.targets.esp32.componentDirs), and this ${source.sdkDir ? 'SDK' : 'Home build'} does not record which components Home has; ${source.sdkDir ? 'export it again from its Home (gea app sdk)' : 'rebuild Home'}.`, ExitCode.usage)
  log(`configuring ${app.id}'s ESP-IDF components for ${selection.target}`)
  const prepared = await buildEsp32Firmware({ ctx, selection, app, env, configureOnly: true, stdout, stderr })
  const appBinaryDir = prepared.binaryDir || prepared.buildDir
  const appProject = readJson(path.join(appBinaryDir, 'project_description.json'), `${app.id}'s ESP-IDF project description`)
  const appComponents = appProject.build_component_info || {}
  const homeComponents = Object.fromEntries(source.components.map((name) => [name, true]))

  // What the app's components require, transitively, that Home lacks.
  const ownDirs = config.componentDirs.map((dir) => path.resolve(app.root, dir))
  const isOwn = (name) => ownDirs.some((dir) => (appComponents[name]?.dir || '').startsWith(dir + path.sep))
  const roots = [...config.componentRequires, ...Object.keys(appComponents).filter(isOwn)]
  const wanted = new Set()
  const queue = [...roots]
  while (queue.length) {
    const name = queue.shift()
    if (wanted.has(name) || !appComponents[name] || homeComponents[name]) continue
    wanted.add(name)
    queue.push(...(appComponents[name].reqs || []), ...(appComponents[name].priv_reqs || []))
  }
  if (!wanted.size) return { objects: [], archives: [] }
  log(`components: ${[...wanted].sort().join(', ')}`)

  // Compile commands of those components.
  const database = readJson(path.join(appBinaryDir, 'compile_commands.json'), `${app.id}'s compile database`)
  const componentOf = (entry) => /(?:^|\/)esp-idf\/([^/]+)\/CMakeFiles\/__idf_\1\.dir\//.exec((entry.output || '').split(path.sep).join('/'))?.[1]
  const entries = database.filter((entry) => wanted.has(componentOf(entry)))

  // Sources the build writes (a model embedded as assembly) are made here.
  const missing = entries.filter((entry) => !existsSync(entry.file)).map((entry) => path.relative(appBinaryDir, entry.file))
  if (missing.length) {
    log(`generating ${missing.length} build-time source(s)`)
    await run('cmake', ['--build', appBinaryDir, '--target', ...missing], { cwd: appBinaryDir, env: prepared.childEnv || env, label: 'generating component sources' })
  }

  // Home's sdkconfig, Home's framework headers and Home's GEA_* settings in
  // place of the app build's, so everything agrees with the firmware it runs on.
  const homeConfig = home.flags.find((flag) => flag.startsWith('-I') && existsSync(path.join(flag.slice(2), 'sdkconfig.h')))
  const appConfig = `-I${path.join(appBinaryDir, 'config')}`
  if (!homeConfig) fail('Home\'s compile flags name no sdkconfig.h folder; cannot compile the app\'s components against Home\'s configuration.', ExitCode.missingDependency)
  const geastackDir = (flags) => flags.map((flag) => /^-I(.*[/\\]node_modules[/\\]@geastack[/\\])/.exec(flag)?.[1]).find(Boolean)
  const sdkGeastack = source.sdkDir ? path.join(source.sdkDir, 'files', 'geastack') + path.sep : ''
  const homeGeastack = geastackDir(home.flags) || (sdkGeastack && existsSync(sdkGeastack) ? sdkGeastack : '')
  const homeDefines = programBaseFlags.filter((flag) => flag.startsWith('-DGEA_'))
  const xtensa = isXtensa(home.compiler)
  // A header folder the app's build generated (mbedtls's configured
  // headers, say) is taken from Home's build instead, where it has one.
  const homeBuildRoot = source.homeBinaryDir || (source.sdkDir ? path.join(source.sdkDir, 'files', 'build') : '')
  const fromHomeBuild = (dir) => {
    if (!homeBuildRoot || !dir.startsWith(appBinaryDir + path.sep)) return dir
    const mapped = path.join(homeBuildRoot, path.relative(appBinaryDir, dir))
    return existsSync(mapped) ? mapped : dir
  }
  const compileArgs = (entry) => {
    const words = splitCommand(entry.command)
    // Response files (the toolchain's flags) are read in place.
    const argv = [words[0], ...expandResponseFiles(words.slice(1))]
    const out = []
    const appGeastack = geastackDir(argv)
    for (let i = 1; i < argv.length; i++) {
      let arg = argv[i]
      if (arg.startsWith('-I') && arg !== appConfig) arg = `-I${fromHomeBuild(arg.slice(2))}`
      if (arg === '-o' || arg === '-c' || arg === '-MF' || arg === '-MT' || arg === '-MQ') { i++; continue }
      if (arg === '-MD' || arg === '-MMD' || arg === entry.file || /^-Werror/.test(arg) || arg.startsWith('-DGEA_') || /^-f(no-)?pic$|^-f(no-)?PIC$/.test(arg)) continue
      if (arg === appConfig) { if (homeConfig) out.push(homeConfig); continue }
      // Framework headers come from Home's copy; a component's own headers
      // (the board's managed_components sit under @geastack/targets too) stay.
      if (appGeastack && homeGeastack && arg.startsWith(`-I${appGeastack}`) && !arg.includes(`${path.sep}managed_components${path.sep}`)) {
        const mapped = `${homeGeastack}${arg.slice(2 + appGeastack.length)}`
        if (existsSync(mapped)) { out.push(`-I${mapped}`); continue }
      }
      out.push(arg.startsWith('-march=') ? programArch([arg])[0] : arg)
    }
    const cxx = /\+\+(\.exe)?$/.test(argv[0])
    return { compiler: argv[0], args: [...out, ...homeDefines, `-specs=${geappTlsSpecs(ctx)}`, ...(cxx ? ['-femit-class-debug-always'] : []), '-w', '-fPIC', ...(xtensa ? [] : ['-mno-relax'])] }
  }

  const componentDir = path.join(objectDir, 'components')
  mkdirSync(componentDir, { recursive: true })
  const objects = []
  const libraryObjects = []
  const jobs = []
  entries.forEach((entry, index) => {
    const name = componentOf(entry)
    const object = path.join(componentDir, `${name}-${String(index).padStart(4, '0')}-${path.basename(entry.file).replace(/\.[^.]+$/, '')}.o`)
    ;(isOwn(name) ? objects : libraryObjects).push(object)
    const { compiler, args } = compileArgs(entry)
    const rsp = object.replace(/\.o$/, '.rsp')
    const text = args.map((flag) => (/[\s"\\]/.test(flag) ? `"${flag.replace(/(["\\])/g, '\\$1')}"` : flag)).join('\n') + '\n'
    const changed = !existsSync(rsp) || readFileSync(rsp, 'utf8') !== text
    if (changed) writeFileSync(rsp, text)
    const depfile = object.replace(/\.o$/, '.d')
    if (!changed && objectFresh(object, depfile, [entry.file])) return
    jobs.push(async () => {
      log(`${path.basename(compiler).replace(/^.*-(g\+\+|gcc)$/, '$1') === 'gcc' ? 'cc ' : 'c++'} [${name}] ${path.basename(entry.file)}`)
      await run(compiler, [`@${rsp}`, '-MD', '-MF', depfile, '-c', entry.file, '-o', object], { cwd: entry.directory || appBinaryDir, env, label: `compiling ${entry.file}` })
    })
  })
  await compileAll(jobs, Math.max(2, Math.min(os.availableParallelism?.() || 4, 8)))

  const ar = home.compiler.replace(/g\+\+(\.exe)?$/, 'ar$1')
  const archives = []
  if (libraryObjects.length) {
    const archive = path.join(componentDir, 'libgeapp-components.a')
    rmSync(archive, { force: true })
    await run(ar, ['rcs', archive, ...libraryObjects], { env, label: 'archiving components' })
    archives.push(archive)
  }

  // Prebuilt libraries on the app's link line from those components' folders.
  const ninja = readFileSync(path.join(appBinaryDir, 'build.ninja'), 'utf8')
  const dirs = [...wanted].map((name) => appComponents[name].dir).filter(Boolean)
  const prebuilt = [...new Set(ninja.match(/(?:^|\s)(\/[^\s]+\.a)(?=\s|$)/gm)?.map((token) => token.trim()) || [])]
    .filter((file) => existsSync(file) && dirs.some((dir) => file.startsWith(dir + path.sep)))
  for (const library of prebuilt) {
    const name = path.basename(library, '.a')
    const dir = path.join(objectDir, 'prebuilt', name)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    await run(ar, ['x', library], { cwd: dir, env, label: `unpacking ${name}` })
    const members = readdirSync(dir).map((member) => path.join(dir, member))
    if (!xtensa) {
      for (const member of members) {
        // A member that cannot be rewritten safely stays as it was: it only
        // matters if the program links it, and then the link names it.
        let result = null
        try {
          result = rewriteObjectFile(member)
        } catch (error) {
          stderr(`[geapp] ${name}: left as built: ${error.message}`)
          continue
        }
        if (result) log(`${name}: ${path.basename(member)}: ${result.pairs} absolute address(es) made PC-relative${result.hidden.length ? `, ${result.hidden.length} reference(s) bound inside the program` : ''}`)
      }
    }
    const archive = path.join(objectDir, 'prebuilt', `${name}-pic.a`)
    rmSync(archive, { force: true })
    await run(ar, ['rcs', archive, ...members], { env, label: `archiving ${name}` })
    archives.push(archive)
  }
  return { objects, archives }
}

// The sections of an object that hold writable data -- a buffer, a lock, a
// function-local static and its guard. Such data must be Home's one copy: a
// second one in the program would be silently out of step with it. Relocated
// read-only data (.data.rel.ro) and DW.ref personality pointers are not state.
function writableSections(readelf, object) {
  const sections = spawnSync(readelf, ['-SW', object], { encoding: 'utf8' }).stdout || ''
  return sections.split('\n')
    .map((line) => /\]\s+(\.(?:s?data|s?bss|tdata|tbss)\S*)\s+\S+\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)/.exec(line))
    .filter((m) => m && Number.parseInt(m[2], 16) > 0 && !m[1].includes('DW.ref.') && !m[1].startsWith('.data.rel.ro'))
    .map((m) => m[1])
}

// A toolchain function the program calls that Home does not export -- Home
// links only what its own code reaches, and the keep list leaves out library
// members that call what the firmware lacks (libstdc++'s float to_chars needs
// nl_langinfo for its long double path) -- is linked into the program from
// the same library Home's would come from, made position-independent. Only a
// member without writable data qualifies: anything with state (a buffer, a
// lock, errno) must be Home's one copy, never a second one in the program.
async function addToolchainMembers({ home, crtFlags, flagsFile, missing, toolchain, objectDir, env, log, stderr }) {
  const archFlags = crtFlags.filter((flag) => /^-march=|^-mabi=/.test(flag))
  const nm = home.compiler.replace(/g\+\+(\.exe)?$/, 'nm$1')
  const readelf = readelfFor(home.compiler)
  const ar = home.compiler.replace(/g\+\+(\.exe)?$/, 'ar$1')
  const dir = path.dirname(toolchain.archive)
  mkdirSync(dir, { recursive: true })
  let added = 0
  const wanted = new Set(missing)
  for (const library of ['libstdc++.a', 'libsupc++.a', 'libm.a', 'libc.a', 'libgcc.a']) {
    if (!wanted.size) break
    const file = (spawnSync(home.compiler, [...archFlags, `-print-file-name=${library}`], { encoding: 'utf8' }).stdout || '').trim()
    if (!file || !path.isAbsolute(file) || !existsSync(file)) continue
    const defined = spawnSync(nm, ['-A', '-g', '--defined-only', file], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout || ''
    const members = new Map()
    for (const line of defined.split('\n')) {
      const match = /^[^:]+:([^:]+):[0-9a-f]*\s+([TDRBWV])\s+(\S+)$/.exec(line)
      if (!match || !wanted.has(match[3])) continue
      // A weak definition is a template instantiation libstdc++'s headers
      // declare `extern template`. Its member also holds the facet ids and
      // vtables, which are Home's, so the function alone is instantiated in
      // the program (see addToolchainInstantiations).
      if (/[WV]/.test(match[2])) {
        if (library === 'libstdc++.a') {
          wanted.delete(match[3])
          toolchain.instantiations.add(match[3])
        }
        continue
      }
      if (!members.has(match[3])) members.set(match[3], match[1])
    }
    for (const [name, member] of members) {
      wanted.delete(name)
      const key = `${path.basename(library, '.a')}-${member}`
      if (toolchain.members.has(key)) continue
      const target = path.join(dir, key)
      const bytes = spawnSync(ar, ['p', file, member], { maxBuffer: 1 << 28 }).stdout
      if (!bytes?.length) continue
      writeFileSync(target, bytes)
      const state = writableSections(readelf, target)
      if (state.length) {
        stderr(`[geapp] ${name} is in ${library}(${member}), which has its own state (${state.join(', ')}); it must come from Home.`)
        rmSync(target, { force: true })
        continue
      }
      if (!isXtensa(home.compiler)) rewriteObjectFile(target)
      toolchain.members.set(key, target)
      log(`${name}: linking ${library}(${member}) into the program; Home does not export it`)
      added++
    }
  }
  added += await addToolchainInstantiations({ home, flagsFile, toolchain, env, log, stderr })
  if (added) {
    rmSync(toolchain.archive, { force: true })
    await run(ar, ['rcs', toolchain.archive, ...toolchain.members.values()], { env, label: 'archiving toolchain members' })
  }
  return added
}

// libstdc++'s explicit instantiations (the wchar_t streams and facets
// std::wregex needs) are weak, and Home's --gc-sections keeps only the ones
// Home calls. Each missing one is instantiated again in the program from its
// demangled signature -- `template <signature>;` -- against the same headers;
// everything with state it reaches (facet ids, vtables, VTTs) is still
// imported from Home. A signature that does not compile as an explicit
// instantiation is left missing, and the import check names it.
async function addToolchainInstantiations({ home, flagsFile, toolchain, env, log, stderr }) {
  const pending = [...toolchain.instantiations].filter((name) => !toolchain.instantiated.has(name))
  if (!pending.length) return 0
  const cxxfilt = home.compiler.replace(/g\+\+(\.exe)?$/, 'c++filt$1')
  const demangled = (spawnSync(cxxfilt, pending, { encoding: 'utf8' }).stdout || '').split('\n')
  const dir = path.dirname(toolchain.archive)
  const headers = ['locale', 'sstream', 'istream', 'ostream', 'string', 'regex', 'iomanip', 'fstream']
  const prelude = headers.map((header) => `#include <${header}>`).join('\n') + '\n'
  let added = 0
  for (const [index, name] of pending.entries()) {
    toolchain.instantiated.add(name)
    const signature = (demangled[index] || '').trim()
    if (!signature || signature === name) continue
    const key = `instantiate-${toolchain.members.size}`
    const source = path.join(dir, `${key}.cpp`)
    const object = path.join(dir, `${key}.o`)
    // The demangler spells a function template's return type but not that of
    // a member of a class template (`basic_stringbuf<wchar_t>::_M_stringbuf_init`
    // returns void), so a signature that fails as written is tried as void.
    let compiled = false
    let failure = ''
    for (const declaration of [signature, `void ${signature}`]) {
      writeFileSync(source, `${prelude}template ${declaration};\n`)
      try {
        await run(home.compiler, [`@${flagsFile}`, '-c', source, '-o', object], { env, label: `instantiating ${signature}` })
        compiled = true
        break
      } catch (error) {
        failure ||= String(error.message).split('\n').find((line) => /error:/.test(line)) || 'compile failed'
      }
    }
    if (!compiled) {
      stderr(`[geapp] ${name} could not be instantiated in the program: ${failure}`)
      continue
    }
    const state = writableSections(readelfFor(home.compiler), object)
    if (state.length) {
      stderr(`[geapp] ${signature} has its own state (${state.join(', ')}); it must come from Home, so it is not instantiated in the program.`)
      rmSync(object, { force: true })
      continue
    }
    toolchain.members.set(key, object)
    log(`${signature}: instantiated in the program; Home does not export it`)
    added++
  }
  return added
}

// gea.targets.esp32.geapp.statusBar, checked here so a typo fails the build
// rather than being refused by the board at install.
function geappStatusBar(value, appId) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) fail(`${appId}: geapp.statusBar must be an object ({ transparent, style }).`, ExitCode.usage)
  const out = {}
  if (value.transparent !== undefined) {
    if (typeof value.transparent !== 'boolean') fail(`${appId}: geapp.statusBar.transparent must be true or false.`, ExitCode.usage)
    out.transparent = value.transparent
  }
  if (value.style !== undefined) {
    if (value.style !== 'light' && value.style !== 'dark') fail(`${appId}: geapp.statusBar.style must be "light" or "dark".`, ExitCode.usage)
    out.style = value.style
  }
  return Object.keys(out).length ? out : null
}

// A firmware SDK describes one chip. Compile in the corresponding build
// directories, then sign and optionally install the complete package once.
export async function buildGeapp({ ctx, selection, app, env = ctx.env || process.env, homeId = 'home', install = false, sdkFiles = [], stdout = console.log, stderr = console.error }) {
  if (selection.adapter !== 'esp32-idf') fail('--geapp builds programs for ESP32 Home firmware only.', ExitCode.usage)
  if (app.id === homeId) fail(`${app.id} is the Home firmware itself; build it without --geapp.`, ExitCode.usage)
  const log = line => stdout(`[geapp] ${line}`)
  const sources = (sdkFiles.length ? sdkFiles : ['']).map(file => homeSource(ctx, selection, env, homeId, file))
  const selected = sources.find(source => source.sdk.idfTarget === selection.idfTarget)
  if (!selected) fail(`No SDK for ${selection.idfTarget} (${selection.target}).`, ExitCode.usage)
  const keys = new Set()
  for (const { sdk } of sources) {
    if (!sdk.geaos?.version || !/^[0-9a-f]{12}$/.test(sdk.geaos.build) || !sdk.abi || sdk.targetKey !== programTargetKey(sdk.idfTarget))
      fail('Incomplete Home SDK. Rebuild Home and export the SDK again.', ExitCode.usage)
    if (keys.has(sdk.targetKey)) fail(`More than one SDK for ${sdk.targetKey}.`, ExitCode.usage)
    keys.add(sdk.targetKey)
  }
  const config = appTargetConfig(app, 'esp32', selection.target)
  const programs = []
  for (const source of sources) {
    const board = source === selected ? selection : resolveBoardSelection({ ctx, targetName: source.sdk.board })
    if (board.idfTarget !== source.sdk.idfTarget) fail(`Wrong chip in SDK for ${board.target}.`, ExitCode.usage)
    const targetConfig = appTargetConfig(app, 'esp32', board.target)
    if ((targetConfig.display?.present || 'sync') !== (config.display?.present || 'sync'))
      fail('All programs in one package must use the same presentation mode.', ExitCode.usage)
    programs.push(await buildProgram({ ctx, selection: board, app, env, homeId, source, config: targetConfig, log, stdout, stderr }))
  }
  const { packageDir, outDir } = programs.find(program => program.sdk === selected.sdk)
  const manifest = {
    id: app.id,
    name: app.name || app.id,
    version: manifestVersion(app.version),
    ...programMetadata(programs),
    present: config.display?.present === 'async' ? 'async' : 'sync'
  }
  // gea.targets.esp32.geapp: what the app asks of GeaOS. Permissions are
  // checked by the board (an unknown name refuses the app); pinAssets keeps
  // its assets in memory so it survives its card being pulled; statusBar is
  // how GeaOS's status bar starts, before the app's first frame
  // ({ transparent: true, style: 'dark' }).
  const geaos = config.geapp || {}
  if (Array.isArray(geaos.permissions) && geaos.permissions.length) manifest.permissions = geaos.permissions.map(String)
  if (geaos.pinAssets === true) manifest.pinAssets = true
  const statusBar = geappStatusBar(geaos.statusBar, app.id)
  if (statusBar) manifest.statusBar = statusBar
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
    ...programs.flatMap(({ sdk, so, abiEntryName, record }) => [
      [programEntryName(sdk.targetKey), readFileSync(so)], [abiEntryName, record]
    ])
  ]))
  signBuiltPackage(geappFile, env, log)
  log(`${app.id}: ${[...keys].join(', ')} -> ${geappFile}`)
  if (install) installOnBoard({ ctx, selection, app, env, packageDir: programs.length === 1 ? packageDir : null, geappFile, log })
  return { packageDir, geappFile, manifest }
}

// One program has one identity. With multiple programs no ABI, release
// or ELF digest can stand for the whole file.
export function programMetadata(programs) {
  const identities = {}
  const programBytes = {}
  for (const { sdk, imageBytes } of programs) {
    identities[sdk.targetKey] = { abi: sdk.abi, geaos: sdk.geaos }
    programBytes[sdk.targetKey] = imageBytes
  }
  return programs.length === 1
    ? { ...identities[programs[0].sdk.targetKey], programBytes }
    : { targets: identities, programBytes }
}

async function buildProgram({ ctx, selection, app, env, homeId, source, config, log, stdout, stderr }) {
  const { sdk, home } = source
  const readelf = readelfFor(home.compiler)

  const summary = appSummary(ctx, app)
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
  // Glyph baking the board config chose for Home (a 1-bit panel's crisp glyphs,
  // a four-gray panel's 2-bit atlas); 0 or absent is the default bake.
  const homeDefine = (name) => home.flags.find((flag) => flag.startsWith(`-D${name}=`))?.split('=')[1]
  const fontArgs = [['GEA_EMBEDDED_FONT_SUPERSAMPLE', '--font-supersample'], ['GEA_EMBEDDED_FONT_ATLAS_BITS', '--font-atlas-bits']]
    .flatMap(([define, option]) => {
      const value = homeDefine(define)
      return value && value !== '0' ? [option, value] : []
    })
  const emitArgs = [
    path.join(ctx.corePackageDir, 'scripts', 'build-gea-vite-geatsc.mjs'),
    '--build-config', source.buildConfigFile,
    '--app-dir', app.root,
    '--entry', app.entry,
    '--out-dir', generatedDir,
    '--geatsc-bin', path.join(ctx.compilerPackageDir, 'dist', 'cli.js'),
    ...fontViewportArgs,
    '--font-device-pixel-ratio', fontRatio,
    ...fontArgs,
    '--pixel-panel-endian', homeDefine('GEA_EMBEDDED_PIXEL_PANEL_ENDIAN'),
    '--gea-ir-backend',
    '--cpp-prelude-symbol', 'gea_plugin_cpp_register_prelude',
    // Home calls it between unmounting the program and its static destructors
    // (program::Hooks::releaseGlobals), so what the program held is collected.
    '--release-globals-symbol', 'gea_program_release_globals',
    ...app.compilerPlugins.flatMap((plugin) => ['--extra-geatsc-plugin', path.join(app.root, plugin)])
  ]
  log(`compiling ${app.id} to C++ against Home ${sdk.home} (ABI ${sdk.abi})`)
  await run(process.execPath, emitArgs, { cwd: app.root, env: { ...env, GEA_BUILD_CONFIG_JSON: source.buildConfigFile }, label: 'geatsc' })

  // A program compiles against Home's runtime: a Worker in a Home built
  // without realms throws on the device and resets it. Refuse here instead.
  if (resolveAppCapabilities(ctx, app, { env }).features.includes('worker-realms') && !home.flags.includes('-DGEA_RUNTIME_REALMS=1')) {
    fail(`${app.id} starts a Worker, but Home ${sdk.home} was built without worker realms. Set "workers": true in Home's gea.targets.esp32.geapp, rebuild and flash Home, then build ${app.id} again.`, ExitCode.buildFailed)
  }

  const sourceList = path.join(generatedDir, 'geatsc-sources.txt')
  const generated = readFileSync(sourceList, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
  const nativeSources = [...summary.nativeSourcePaths, ...(summary.targetNativeSourcePaths?.esp32 || [])]
  const sources = [
    ...generated,
    path.join(generatedDir, 'gea_embedded_font_generated.cpp'),
    path.join(generatedDir, 'gea_embedded_assets_generated.cpp'),
    ...nativeSources
  ].filter((source) => existsSync(source))
  const includeDirs = [...new Set(nativeSources.map((source) => path.dirname(source)))]
  const flags = programFlags(home, { homeId, homeRoot: sdk.homeRoot, generatedDir, includeDirs, tlsSpecs: geappTlsSpecs(ctx) })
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
  const components = await buildAppComponents({ ctx, selection, app, env, config, source, home, programBaseFlags: flags, objectDir, log, stdout, stderr })

  // No libc, no libstdc++, no libgcc: every one of those comes from Home, so
  // the program shares Home's heap, its runtime's singletons and its unwinder.
  const so = path.join(packageDir, 'program.so')
  // Every import must be something Home exports.
  const exportsList = source.exportsFile
  if (!existsSync(exportsList)) fail(`Home has no export list (${exportsList}); rebuild Home.`, ExitCode.missingDependency)
  const exported = new Set(readFileSync(exportsList, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean))
  // Keep old SDKs on their original link path. The symbol-ID loader also
  // supports resolving shared runtime aliases by their individual IDs.
  const symbolIds = isXtensa(home.compiler) && exported.has('geapp_find_export_id_v1')
  const shareRuntime = env.GEA_GEAPP_SHARED_RUNTIME === undefined
    ? symbolIds
    : isXtensa(home.compiler) && env.GEA_GEAPP_SHARED_RUNTIME === '1'

  // No -specs: picolibc's specs bring its startup files, libraries and linker
  // script, all of which belong to Home.
  const linkFlags = crtFlags.filter((flag) => !flag.startsWith('-specs='))
  const programObjects = [...objects, ...components.objects]
  const linkCopies = []
  let imports
  let missing
  try {
    if (shareRuntime) {
      const { PROGRAM_HOOK_NAMES, PROGRAM_HOOK_PREFIXES } = await import(pathToFileURL(path.join(crtDir, 'home-exports.mjs')).href)
      const visible = new Set([...PROGRAM_HOOK_NAMES, 'gea_program_release_globals'])
      for (const [index, file] of programObjects.entries()) {
        const buf = readFileSync(file)
        if (!prepareXtensaObject(buf, exported, visible, PROGRAM_HOOK_PREFIXES)) continue
        const copy = path.join(objectDir, `program-${index}.o`)
        writeFileSync(copy, buf)
        linkCopies.push(copy)
        programObjects[index] = copy
      }
      const versionFile = path.join(objectDir, 'program.exports')
      writeFileSync(versionFile, `{ global:\n${[...visible].map((name) => `  "${name}";`).join('\n')}\nlocal: *; };\n`)
      linkFlags.push('-Wl,--gc-sections', `-Wl,--version-script=${versionFile}`)
    }
    const toolchain = { archive: path.join(objectDir, 'toolchain', 'libgeapp-toolchain.a'), members: new Map(), instantiations: new Set(), instantiated: new Set() }
    for (let round = 0; ; round++) {
      log(round ? `linking program.so again with ${toolchain.members.size} toolchain member(s)` : 'linking program.so')
      const archives = [...components.archives, ...(toolchain.members.size ? [toolchain.archive] : [])]
      await run(home.compiler, [
        ...linkFlags, '-shared', '-nostdlib', '-fPIC',
        '-Wl,--eh-frame-hdr', '-Wl,--hash-style=sysv', '-Wl,-z,noexecstack',
        // Xtensa: code alone in the executable segment, so the loader can tell
        // the addresses it must move to the instruction bus from data addresses.
        ...(isXtensa(home.compiler) ? xtensaProgramLinkFlags(home.compiler, objectDir) : ['-Wl,--no-relax']),
        // A toolchain member is linked whole; what of it the program does not
        // reach (and what that would import) is dropped.
        ...(toolchain.members.size ? ['-Wl,--gc-sections'] : []),
        '-o', so, crtBegin, ...programObjects,
        // A component's symbols stay inside the program (--exclude-libs): Home
        // never calls them, and a preemptible symbol would route its hand-written
        // tail jumps (`j other_kernel`) through a PLT stub out of their reach.
        ...(archives.length ? [`-Wl,--exclude-libs,${archives.map((file) => path.basename(file)).join(':')}`, '-Wl,--start-group', ...archives, '-Wl,--end-group'] : []),
        crtEnd
      ], { env, label: 'link' })
      imports = programImports(readelf, so)
      missing = [...imports].filter((name) => !exported.has(name) && !LOADER_PROVIDED.has(name)).sort()
      if (!missing.length || round >= 8) break
      if (!await addToolchainMembers({ home, crtFlags, flagsFile, missing, toolchain, objectDir, env, log, stderr })) break
    }
  } finally {
    for (const copy of linkCopies) rmSync(copy, { force: true })
  }

  if (isXtensa(home.compiler)) {
    const headers = spawnSync(readelf, ['-lW', so], { encoding: 'utf8' }).stdout || ''
    const code = executableSegmentSections(headers)
    const strays = (code || []).filter((name) => !/^\.(text|init|fini|plt)/.test(name))
    if (!code || strays.length) fail(`program.so's executable segment holds ${strays.join(', ') || 'nothing readable'} beside its code; the loader would move those addresses to the instruction bus, where data cannot be read.`, ExitCode.buildFailed)
  }

  // Debug info stays in the unstripped copy beside the objects (for addr2line
  // against a crash); the board gets the loadable image and its dynamic symbols.
  copyFileSync(so, path.join(objectDir, 'program.debug.so'))
  // Xtensa's strip keeps linker property and literal records by default.
  // These non-allocated sections are only needed in program.debug.so.
  const stripFlags = shareRuntime ? ['-R', '.xt.prop', '-R', '.xt.lit'] : []
  await run(home.compiler.replace(/g\+\+(\.exe)?$/, 'strip$1'), ['--strip-all', ...stripFlags, so], { env, label: 'strip' })

  if (missing.length) {
    stderr(`[geapp] ${app.id} imports ${missing.length} symbol(s) Home does not export:`)
    stderr(missing.slice(0, 40).map((name) => `  ${name}`).join('\n') + (missing.length > 40 ? `\n  ... ${missing.length - 40} more` : ''))
    fail(`Home exports its framework, libc and libstdc++; these are none of them. If Home is older than the framework ${app.id} builds against, rebuild Home (gea build --board <alias> --app ${homeId}) and flash it.`, ExitCode.buildFailed)
  }

  const targetKey = sdk.targetKey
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
  const programHeaders = spawnSync(readelf, ['-lW', so], { encoding: 'utf8' }).stdout || ''
  const threadLocals = programThreadLocals(programHeaders)
  if (threadLocals && (threadLocals.filesz || threadLocals.memsz > PROGRAM_TLS_BYTES || threadLocals.align > 16)) {
    fail(threadLocals.filesz
      ? `${app.id} has thread_local variables with initial values (${threadLocals.filesz} bytes); a program's start zero in every task. Initialize them on first use instead.`
      : `${app.id} needs ${threadLocals.memsz} bytes of thread-local storage aligned to ${threadLocals.align}; programs get ${PROGRAM_TLS_BYTES} aligned to 16 (readelf -sW ${path.join(objectDir, 'program.debug.so')} lists them as TLS).`, ExitCode.buildFailed)
  }
  const imageBytes = programImageBytes(programHeaders)
  if (!imageBytes) fail(`${app.id}: the linked program has no loadable segment (${so}).`, ExitCode.buildFailed)
  // A compact image uses the same mapped span. Finish ELF and ABI checks
  // first and keep old SDKs on standard ELF, including old Home firmware.
  if (symbolIds) {
    const original = readFileSync(so)
    const compact = compactXtensaSymbols(original, dwarfAbi.fnv1a64, exported.has('geapp_find_export_id_v2'), exported.has('geapp_find_export_id_v3'))
    if (compact !== original) {
      writeFileSync(so, compact)
      log(`compact loader metadata saved ${original.length - compact.length} bytes`)
    }
  }
  const size = statSync(so).size
  log(`${targetKey}: ${(size / 1024).toFixed(0)} KiB program, ABI ${sdk.abi} (${abiRecord.layouts} type layouts, ${abiRecord.signatures} import signatures recorded)`)
  return { sdk, imageBytes, so, abiEntryName, record: abiRecord.entry, packageDir, outDir }
}
