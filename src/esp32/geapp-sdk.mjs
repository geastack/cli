// SDK package per Home ABI: everything `gea app build` takes from a local Home
// build, in one file, so apps build for a board without building its Home.
//
//   gea app sdk --board <alias> [--out <file.geasdk>]      export from a built Home
//   gea app build --sdk <file.geasdk> <app>                build against it
//
// It holds Home's program SDK description (geapp-sdk.json), its build config,
// its export list, its compiler flags, and every header under every include
// directory those flags name (ESP-IDF, the Gea packages, Home's generated
// config). Paths are stored relative to a few roots, never as this machine's
// absolute paths. The compiler itself is not included: it comes from the
// ESP-IDF tools installed on the building machine (gea setup).
//
// Format: gzip of "GEASDK1\n" + one JSON line (meta and index) + the file data
// back to back in index order.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import { ExitCode, fail } from '../errors.mjs'

const MAGIC = 'GEASDK1\n'
const PLACEHOLDER = '@@GEASDK@@'
const HEADER_EXTENSIONS = new Set(['.h', '.hpp', '.hh', '.hxx', '.inc', '.ipp', '.tcc', '.def'])
const PATH_FLAGS = ['-I', '-isystem', '-iquote', '-idirafter', '-include', '-imacros']

// Every header file under `dir` (recursively), skipping build products.
function headersUnder(dir, out, seen) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'test' || entry.name === 'tests') continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      headersUnder(file, out, seen)
    } else if (entry.isFile() && HEADER_EXTENSIONS.has(path.extname(entry.name))) {
      if (!seen.has(file)) {
        seen.add(file)
        out.push(file)
      }
    }
  }
}

// The include directories and forced includes a flag list names.
function flagPaths(flags) {
  const dirs = []
  const files = []
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]
    // A file another flag names (-specs=<file>, --sysroot files ...).
    const named = /^-[A-Za-z-]+=(\/.+)$/.exec(flag)?.[1]
    if (named && !flag.startsWith('-f') && existsSync(named) && statSync(named).isFile()) files.push(named)
    for (const prefix of PATH_FLAGS) {
      if (!flag.startsWith(prefix)) continue
      const value = flag.length > prefix.length ? flag.slice(prefix.length) : flags[i + 1]
      if (!value || !path.isAbsolute(value)) break
      if (prefix === '-include' || prefix === '-imacros') files.push(value)
      else dirs.push(value)
      break
    }
  }
  return { dirs, files }
}

// Roots the stored paths are relative to: the longest root that holds a path
// names it. Anything else goes under ext/<n>.
function under(absolute, dir) {
  return absolute === dir || absolute.startsWith(dir + path.sep)
}

// Include directories no named root holds become roots of their own
// (ext/<n>), so the files under each keep their layout.
function completeRoots(roots, dirs, files) {
  const out = roots.filter(([, dir]) => dir).map(([name, dir]) => [name, path.resolve(dir)])
  let n = 0
  for (const dir of [...dirs, ...files.map((file) => path.dirname(file))]) {
    const resolved = path.resolve(dir)
    if (!out.some(([, root]) => under(resolved, root))) out.push([`ext/${n++}`, resolved])
  }
  return out
}

function rootMapper(roots) {
  const sorted = [...roots].sort((a, b) => b[1].length - a[1].length)
  return (absolute) => {
    for (const [name, dir] of sorted) {
      if (absolute === dir) return name
      if (absolute.startsWith(dir + path.sep)) return `${name}/${absolute.slice(dir.length + 1).split(path.sep).join('/')}`
    }
    return ''
  }
}

function rewriteFlag(flag, roots) {
  let out = flag
  for (const [name, dir] of [...roots].sort((a, b) => b[1].length - a[1].length)) {
    if (!dir) continue
    out = out.split(path.resolve(dir)).join(`${PLACEHOLDER}/${name}`)
  }
  return out
}

export function writeSdk({ sdk, buildConfig, exportsText, homeAbiText = '', compiler, flags, roots: namedRoots, extraFiles = [], components = null }) {
  const { dirs, files } = flagPaths(flags)
  const roots = completeRoots(namedRoots, dirs, [...files, ...extraFiles])
  const map = rootMapper(roots)
  const headers = []
  const seen = new Set()
  for (const dir of dirs) headersUnder(dir, headers, seen)
  for (const file of [...files, ...extraFiles]) if (existsSync(file) && !seen.has(file)) { seen.add(file); headers.push(file) }
  const entries = headers.map((file) => ({ name: `files/${map(file)}`, data: readFileSync(file) }))
  const unmapped = roots.filter(([name]) => name.startsWith('ext/')).length
  // Flags: every absolute path becomes the SDK placeholder under its root.
  const storedFlags = flags.map((flag) => {
    for (const prefix of PATH_FLAGS) {
      if (flag.startsWith(prefix) && flag.length > prefix.length && path.isAbsolute(flag.slice(prefix.length))) {
        return `${prefix}${PLACEHOLDER}/files/${map(path.resolve(flag.slice(prefix.length)))}`
      }
    }
    return rewriteFlag(flag, roots.map(([name, dir]) => [`files/${name}`, dir]))
  })
  const meta = {
    format: 1,
    abi: sdk.abi,
    board: sdk.board,
    created: new Date().toISOString(),
    compiler: path.win32.basename(compiler),
    // Where ESP-IDF's tools keep it, relative to their tools folder
    // ("xtensa-esp-elf/esp-15.2.0_20251204/xtensa-esp-elf/bin"): never this
    // machine's absolute path.
    compilerTool: toolRelativeDir(compiler),
    flags: storedFlags,
    sdk: { ...sdk, homeRoot: '' },
    buildConfig,
    exports: exportsText,
    // Home's type layouts and export signatures (dwarf-abi.mjs): a program
    // records the ones it was compiled against, and the device checks them.
    homeAbi: homeAbiText ? JSON.parse(homeAbiText) : null,
    // The ESP-IDF components Home's firmware has: an app's own components
    // bring whatever else they require into the program.
    components,
    index: entries.map((entry) => ({ name: entry.name, size: entry.data.length }))
  }
  const header = Buffer.from(MAGIC + JSON.stringify(meta) + '\n')
  return { bytes: gzipSync(Buffer.concat([header, ...entries.map((entry) => entry.data)]), { level: 6 }), files: entries.length, unmapped }
}

export function readSdk(buffer) {
  let raw
  try {
    raw = gunzipSync(buffer)
  } catch {
    fail('Not a .geasdk file (not gzip).', ExitCode.usage)
  }
  if (raw.subarray(0, MAGIC.length).toString() !== MAGIC) fail('Not a .geasdk file.', ExitCode.usage)
  const newline = raw.indexOf(0x0a, MAGIC.length)
  const meta = JSON.parse(raw.subarray(MAGIC.length, newline).toString())
  let offset = newline + 1
  const files = meta.index.map(({ name, size }) => {
    const data = raw.subarray(offset, offset + size)
    offset += size
    return { name, data }
  })
  if (offset !== raw.length) fail('The .geasdk file is truncated or damaged.', ExitCode.usage)
  return { meta, files }
}

// Extracts an SDK once into `cacheRoot/<abi>` and returns what buildGeapp
// needs in place of a Home build.
export function loadSdk(file, cacheRoot) {
  const buffer = readFileSync(file)
  const { meta, files } = readSdk(buffer)
  // Two Home builds can share an ABI string and still differ in what they
  // export: the folder belongs to this SDK's bytes.
  const dir = path.join(cacheRoot, `${meta.board}-${meta.abi}-${createHash('sha256').update(buffer).digest('hex').slice(0, 12)}`)
  const stamp = path.join(dir, '.complete')
  if (!existsSync(stamp)) {
    for (const entry of files) {
      if (!/^files\/[A-Za-z0-9._@+-]/.test(entry.name) || entry.name.split('/').includes('..')) fail(`Unsafe path in the SDK: ${entry.name}`, ExitCode.usage)
      const target = path.join(dir, entry.name)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, entry.data)
    }
    writeFileSync(path.join(dir, 'gea-build-config.json'), JSON.stringify(meta.buildConfig, null, 2))
    writeFileSync(path.join(dir, 'gea_embedded.elf.exports'), meta.exports)
    if (meta.homeAbi) writeFileSync(path.join(dir, 'gea_embedded.elf.abi.json'), JSON.stringify(meta.homeAbi) + '\n')
    writeFileSync(stamp, meta.created)
  }
  const flags = meta.flags.map((flag) => flag.split(PLACEHOLDER).join(dir))
  return {
    dir,
    sdk: meta.sdk,
    home: { compiler: findCompiler(meta), flags, homeGenerated: '' },
    buildConfigFile: path.join(dir, 'gea-build-config.json'),
    exportsFile: path.join(dir, 'gea_embedded.elf.exports'),
    abiFile: meta.homeAbi ? path.join(dir, 'gea_embedded.elf.abi.json') : '',
    components: Array.isArray(meta.components) ? meta.components : null
  }
}

// The SDK's compiler on this machine: where it was, else on PATH, else in
// the ESP-IDF tools folder.
function toolRelativeDir(compiler) {
  // CMake can mix native Windows paths and forward slashes in one command.
  // The win32 parser accepts both, including a POSIX toolchain path.
  const parts = path.win32.dirname(compiler).split(/[\\/]/)
  const at = parts.lastIndexOf('tools')
  return at >= 0 ? parts.slice(at + 1).join('/') : ''
}

export function findCompiler(meta, { env = process.env, home = os.homedir() } = {}) {
  const tools = path.join(env.IDF_TOOLS_PATH || path.join(home, '.espressif'), 'tools')
  if (meta.compilerTool) {
    const exact = path.join(tools, ...meta.compilerTool.split('/'), meta.compiler)
    if (existsSync(exact)) return exact
  }
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, meta.compiler))) return path.join(dir, meta.compiler)
  }
  const found = searchFile(tools, meta.compiler, 6)
  if (found) return found
  fail(`The SDK needs ${meta.compiler}${meta.compilerTool ? ` (ESP-IDF tool ${meta.compilerTool.split('/').slice(0, 2).join(' ')})` : ''}; install ESP-IDF (gea setup) or put it on PATH.`, ExitCode.missingDependency)
}

function searchFile(dir, name, depth) {
  if (depth < 0) return ''
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return ''
  }
  for (const entry of entries) if (entry.isFile() && entry.name === name) return path.join(dir, entry.name)
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const found = searchFile(path.join(dir, entry.name), name, depth - 1)
    if (found) return found
  }
  return ''
}

export function sdkFileName(meta) {
  return `${meta.board}-${meta.abi}.geasdk`
}

export function fileSize(file) {
  return statSync(file).size
}
