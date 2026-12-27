import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// ESP-IDF's generated sdkconfig is mutable build state. It lives beside the
// CMake cache that owns it (inside the app's own build directory), so
// configuring one app can never rewrite another app's configuration or the
// stale target-root sdkconfig old builds left behind. The file starts empty:
// a partial sdkconfig is valid Kconfig input and IDF fills everything else
// from sdkconfig.defaults on the first configure.
export function prepareBuildLocalSdkconfig(targetDir, buildDir, appDefaultsFile = '', clockSignature = '', targetDefinition = '', boardDefaultsFile = '') {
  const normalized = path.normalize(buildDir)
  if (!buildDir || normalized === '..' || normalized.startsWith(`..${path.sep}`) || normalized.split(path.sep).includes('..')) {
    throw new Error(`Invalid ESP32 build directory: ${buildDir}`)
  }
  const file = path.isAbsolute(buildDir) ? path.join(buildDir, 'sdkconfig') : path.join(targetDir, buildDir, 'sdkconfig')
  const defaultsFile = path.join(targetDir, 'sdkconfig.defaults')
  if (!existsSync(defaultsFile)) throw new Error(`ESP32 sdkconfig defaults not found: ${defaultsFile}`)
  mkdirSync(path.dirname(file), { recursive: true })
  // The generated sdkconfig outranks every defaults file, so once a build
  // directory exists it answers questions the defaults have since changed their
  // mind about -- and DELETING a line from a defaults file could never take
  // effect at all. It is derived state, not an answer anyone typed, so it is
  // thrown away whenever the files it was derived from change and IDF builds it
  // again. The stamp is what makes that a change and not a rebuild every time.
  const stamp = `${file}.inputs`
  const inputs = createHash('sha256')
    .update(readFileSync(defaultsFile))
    // A board can stop requesting an option (for example PSRAM XIP).
    // IDF would otherwise retain its previous answer in the app build.
    .update(targetDefinition ? readFileSync(targetDefinition) : Buffer.alloc(0))
    // The board's own defaults, read after the base's (its extension folder).
    .update(boardDefaultsFile ? readFileSync(boardDefaultsFile) : Buffer.alloc(0))
    .update(clockSignature)
    .update('\0')
    .update(appDefaultsFile && existsSync(appDefaultsFile) ? readFileSync(appDefaultsFile) : Buffer.alloc(0))
    .digest('hex')
  const generated = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const stale = generated !== '' && (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== inputs)
  if (stale) rmSync(file, { force: true })
  if (!existsSync(file)) writeFileSync(file, '')
  writeFileSync(stamp, inputs)
  return { file, defaultsFile, regenerated: stale }
}

function splitLines(text) {
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function withSdkconfigValue(text, key, value) {
  const lines = splitLines(text)
  const wanted = `${key}=${value}`
  if (lines.includes(wanted)) return text
  const out = []
  let written = false
  for (const line of lines) {
    if (line.startsWith(`${key}=`) || line === `# ${key} is not set`) {
      if (!written) {
        out.push(wanted)
        written = true
      }
      continue
    }
    out.push(line)
  }
  if (!written) out.push(wanted)
  return `${out.join('\n')}\n`
}

export function withSdkconfigUnset(text, key) {
  const lines = splitLines(text)
  const unset = `# ${key} is not set`
  if (lines.includes(unset) && !lines.some((line) => line.startsWith(`${key}=`))) return text
  const out = []
  let written = false
  for (const line of lines) {
    if (line.startsWith(`${key}=`) || line === unset) {
      if (!written) {
        out.push(unset)
        written = true
      }
      continue
    }
    out.push(line)
  }
  if (!written) out.push(unset)
  return `${out.join('\n')}\n`
}

// `over` read after `base`, as ESP-IDF reads a SDKCONFIG_DEFAULTS list: each
// option `over` sets or unsets replaces the line `base` has for it.
export function layerSdkconfigDefaults(base, over) {
  let text = base
  for (const line of splitLines(over)) {
    const set = /^(CONFIG_\w+)=(.*)$/.exec(line)
    const unset = /^# (CONFIG_\w+) is not set$/.exec(line)
    if (set) text = withSdkconfigValue(text, set[1], set[2])
    else if (unset) text = withSdkconfigUnset(text, unset[1])
  }
  return text
}

function matchSdkconfigValue(text, key) {
  return text.match(new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=(.*)$`, 'm'))?.[1] ?? ''
}

export class Sdkconfig {
  // `appDefaultsFile` is gea.targets.esp32.sdkconfig -- the app's own defaults,
  // layered over the board's. It is kept separate from the board text because
  // the policy has to be able to ask which of the two asked for a setting.
  // `boardDefaultsFile` is a composed board's own defaults (its extension
  // folder), read after the base's: where both name an option, the board's
  // line is the one that stands.
  constructor(file, defaultsFile, appDefaultsFile = '', boardDefaultsFile = '') {
    this.file = file
    this.defaultsFile = defaultsFile
    this.appDefaultsFile = appDefaultsFile
    this.text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    this.defaults = existsSync(defaultsFile) ? readFileSync(defaultsFile, 'utf8') : ''
    if (boardDefaultsFile && existsSync(boardDefaultsFile)) this.defaults = layerSdkconfigDefaults(this.defaults, readFileSync(boardDefaultsFile, 'utf8'))
    this.appDefaults = appDefaultsFile && existsSync(appDefaultsFile) ? readFileSync(appDefaultsFile, 'utf8') : ''
  }

  set(key, value) {
    this.text = withSdkconfigValue(this.text, key, value)
    return this
  }

  unset(key) {
    this.text = withSdkconfigUnset(this.text, key)
    return this
  }

  has(pattern) {
    return pattern.test(this.text)
  }

  defaultValue(key) {
    return this.appDefaultValue(key) || matchSdkconfigValue(this.defaults, key)
  }

  defaultIsSet(key) {
    return this.defaultValue(key) === 'y'
  }

  // Only what the app's own defaults file asked for, ignoring the board's.
  appDefaultValue(key) {
    return matchSdkconfigValue(this.appDefaults, key)
  }

  appDefaultIsSet(key) {
    return this.appDefaultValue(key) === 'y'
  }

  save() {
    const current = existsSync(this.file) ? readFileSync(this.file, 'utf8') : null
    if (current === this.text) return
    if (current !== null && onlyUnsetsInvisibleOptions(current, this.text)) return
    writeFileSync(this.file, this.text)
  }
}

// IDF's configure step writes every option that is visible in the current
// configuration, set or not, and drops every line for one that is not (its
// dependencies are off). So when a file IDF generated would only gain
// "# CONFIG_X is not set" lines for options it does not mention, those options
// are invisible and the lines change nothing -- but writing them made the next
// build reconfigure the app and the bootloader, IDF drop them again, and the
// build after that write them again: a full reconfigure on every build (on the
// P4 boards: console UART pins, ESP32P4_REV_MIN_*, FLASHFREQ_26M). Any other
// change writes the whole text as before, so an option another setting makes
// visible in the same pass still gets its unset.
function onlyUnsetsInvisibleOptions(current, next) {
  if (!current.includes('# Automatically generated file. DO NOT EDIT.')) return false
  const mentioned = (key) => current.includes(`\n${key}=`) || current.includes(`\n# ${key} is not set\n`)
  const kept = splitLines(next).filter((line) => {
    const unset = /^# (CONFIG_\S+) is not set$/.exec(line)
    return !(unset && !mentioned(unset[1]))
  })
  return kept.join('\n') === splitLines(current).join('\n')
}
