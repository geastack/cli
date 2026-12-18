import { resolveNativeResources } from './native-resources.mjs'
import { resolveNativeLink } from './native-link.mjs'
import path from 'node:path'
import { validateBuildManifest } from './build-config.mjs'
import { createRequire } from 'node:module'

import { loadBoardConfig, normalizeBoardConfig } from './boards/config.mjs'
import { loadTargets } from './boards/targets.mjs'
import { CliError, ExitCode, fail } from './errors.mjs'
import { exists, findUp, isDirectory, listDirectories, readJson } from './fs-utils.mjs'

// App discovery. A Gea app is a package.json with a `gea` block; the project
// root, its apps/ and examples/ children, and any GEA_EXTRA_APP_DIRS entries
// are searched. The normalized shape is the one every consumer (IDF, the
// Pico SDK, geaos, the bundle writer, the launcher generator) reads.

export function readPathList(value) {
  return String(value || '').split(path.delimiter).map((entry) => entry.trim()).filter(Boolean)
}

export function discoverApps(ctx) {
  const roots = [ctx.projectRoot, ...readPathList(ctx.env?.GEA_EXTRA_APP_DIRS)]
  const seen = new Set()
  const apps = []
  for (const root of roots) {
    for (const app of discoverAppsInRoot(root)) {
      if (seen.has(app.root) || apps.some((known) => known.id === app.id)) continue
      seen.add(app.root)
      apps.push(app)
    }
  }
  return apps.sort((a, b) => a.launcher.order - b.launcher.order || a.id.localeCompare(b.id))
}

// A folder under apps/ (or examples/) is either an app (its package.json has a
// `gea` manifest) or a group of related apps: one product made of several apps
// (a device app, its phone companion, a sender) lives in apps/<group>/<app>.
// Groups are one level deep; anything below a group's apps is not scanned.
function appManifestCandidates(container) {
  return listDirectories(container).flatMap((dir) => {
    const manifestPath = path.join(dir, 'package.json')
    if (hasGeaManifest(manifestPath)) return [manifestPath]
    return listDirectories(dir).map((child) => path.join(child, 'package.json'))
  })
}

export function discoverAppsInRoot(root) {
  if (!isDirectory(root)) return []
  const candidates = [
    path.join(root, 'package.json'),
    ...appManifestCandidates(path.join(root, 'apps')),
    ...appManifestCandidates(path.join(root, 'examples'))
  ]
  return candidates.flatMap((manifestPath) => {
    if (!exists(manifestPath)) return []
    try {
      const packageJson = readJson(manifestPath)
      if (!packageJson.gea) return []
      return [normalizeApp(path.dirname(manifestPath), packageJson)]
    } catch {
      return []
    }
  })
}

export function resolveRequestedApp(ctx, parsed, positionals = []) {
  const requested = parsed.options.app || positionals[0]
  if (requested) {
    const id = String(Array.isArray(requested) ? requested.at(-1) : requested)
    const app = findAppById(ctx, id)
    if (!app) fail(`Could not find Gea app '${id}' in ${ctx.projectRoot}.`, ExitCode.usage)
    return app
  }
  const current = findCurrentApp(ctx.cwd)
  if (current) return current
  fail('No app selected. Pass --app <id> or run inside a Gea app folder.', ExitCode.usage)
}

export function findAppById(ctx, id) {
  return discoverApps(ctx).find((app) => app.id === id) || null
}

export function findCurrentApp(cwd) {
  const packageDir = findUp(cwd, (dir) => hasGeaManifest(path.join(dir, 'package.json')))
  if (!packageDir) return null
  return normalizeApp(packageDir, readJson(path.join(packageDir, 'package.json')))
}

export function validateApp(app) {
  const errors = []
  try { validateBuildManifest(app.manifest || {}) } catch (error) { errors.push(error.message) }
  if (!app.id) errors.push('gea.id is required')
  if (!app.entry) errors.push('gea.entry is required')
  if (app.entry && !exists(path.join(app.root, app.entry))) errors.push(`gea.entry does not exist: ${app.entry}`)
  if (!app.runtime) errors.push('gea.runtime is required or must default to gea')
  if (!app.targets || typeof app.targets !== 'object' || Array.isArray(app.targets)) errors.push('gea.targets must be an object')
  for (const source of app.nativeSources) {
    if (!resolveAppSourcePath(app.root, source)) errors.push(`gea.nativeSources entry does not exist: ${source}`)
  }
  for (const plugin of app.compilerPlugins) {
    if (!exists(path.join(app.root, plugin))) errors.push(`gea.compilerPlugins entry does not exist: ${plugin}`)
  }
  for (const [target, config] of Object.entries(app.targetConfig)) {
    const where = (field) => `gea.targets.${target}.${field}`
    if (config.nativeSources.length && !TARGET_NATIVE_SOURCE_TARGETS.includes(target)) errors.push(`${where('nativeSources')} is supported only by ${TARGET_NATIVE_SOURCE_TARGETS.join(', ')}; use gea.nativeSources for every target`)
    for (const source of config.nativeSources) {
      if (!resolveAppSourcePath(app.root, source)) errors.push(`${where('nativeSources')} entry does not exist: ${source}`)
    }
    if (config.providers !== null && (typeof config.providers !== 'object' || Array.isArray(config.providers))) errors.push(`${where('providers')} must be an object keyed by capability`)
    else if (Object.keys(config.providers).length && !TARGET_PROVIDER_TARGETS.includes(target)) errors.push(`${where('providers')} is supported only by ${TARGET_PROVIDER_TARGETS.join(', ')}`)
    if (config.tsconfig && !TARGET_TSCONFIG_TARGETS.includes(target)) errors.push(`${where('tsconfig')} is supported only by ${TARGET_TSCONFIG_TARGETS.join(', ')}`)
    else if (config.tsconfig && !exists(path.join(app.root, config.tsconfig))) errors.push(`${where('tsconfig')} does not exist: ${config.tsconfig}`)
    try { resolveNativeResources(app.root, target, config.nativeResources); resolveNativeLink(app.root, target, config) } catch (error) { errors.push(`${where('nativeLibraries/frameworks')}: ${error.message}`) }
    for (const fragment of config.ldFragments) {
      if (!exists(path.join(app.root, fragment))) errors.push(`${where('ldFragments')} entry does not exist: ${fragment}`)
    }
    for (const dir of config.componentDirs) {
      if (!exists(path.join(app.root, dir))) errors.push(`${where('componentDirs')} entry does not exist: ${dir}`)
    }
    for (const name of config.componentRequires) {
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) errors.push(`${where('componentRequires')} is not a component name: ${name}`)
    }
    if (config.sdkconfig && !exists(path.join(app.root, config.sdkconfig))) {
      errors.push(`${where('sdkconfig')} does not exist: ${config.sdkconfig}`)
    }
    const checkPartitions = (table, field) => {
      if (typeof table === 'string' && !exists(path.join(app.root, table))) {
        errors.push(`${where(field)} does not exist: ${table}`)
        return
      }
      if (!table || typeof table !== 'object') return
      for (const [name, partition] of Object.entries(table)) {
        if (!partition.type) errors.push(`${where(field)}.${name} needs a type`)
        if (!partition.size) errors.push(`${where(field)}.${name} needs a size`)
      }
    }
    checkPartitions(config.partitions, 'partitions')
    for (const [target, table] of Object.entries(config.partitionsByTarget)) {
      checkPartitions(table, `partitionsByTarget.${target}`)
    }
  }
  for (const define of app.defines) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:=.*)?$/.test(define)) errors.push(`gea.defines entry is not a valid macro: ${define}`)
  }
  if (Number.isNaN(app.cssDevicePixelRatio)) {
    errors.push(`gea.cssDevicePixelRatio must be a positive number: ${JSON.stringify(app.manifest?.cssDevicePixelRatio)}`)
  }
  if (Number.isNaN(app.designWidth)) {
    errors.push(`gea.designWidth must be a positive number: ${JSON.stringify(app.manifest?.designWidth)}`)
  }
  return errors
}

export function assertValidApp(app) {
  const errors = validateApp(app)
  if (errors.length > 0) {
    throw new CliError(`ERROR: Invalid Gea app '${app.id || app.root}':\n${errors.map((line) => `  - ${line}`).join('\n')}`, ExitCode.usage)
  }
}

export function targetEnabledForApp(ctx, app, targetOrPlatform) {
  if (!targetOrPlatform) return true
  return appPlatformsForTarget(ctx, targetOrPlatform).some((platform) => Boolean(app.targets?.[platform]))
}

export function assertTargetEnabled(ctx, app, targetOrPlatform) {
  if (targetEnabledForApp(ctx, app, targetOrPlatform)) return

  const platform = appPlatformForTarget(ctx, targetOrPlatform) || targetOrPlatform
  // Without the targets package a board alias cannot be mapped to a platform,
  // and the fallback name would blame the app for a missing dependency.
  if (!knownPlatforms.includes(platform) && !ctx.targetsRoot) {
    fail(`Cannot resolve '${targetOrPlatform}' to a platform: @geastack/targets is not installed in this project (npm i @geastack/targets).`, ExitCode.missingDependency)
  }

  fail(`App '${app.id}' does not enable target '${platform}'.`, ExitCode.targetUnavailable)
}

export const knownPlatforms = Object.freeze(['web', 'esp32', 'rp2350', 'geaos', 'raspberry-pi-os', 'macos', 'ios', 'tvos', 'watchos', 'android', 'windows', 'xbox', 'pebble'])

export function appPlatformForTarget(ctx, targetOrBoard) {
  return appPlatformsForTarget(ctx, targetOrBoard)[0] || ''
}

export function appPlatformsForTarget(ctx, targetOrBoard) {
  if (!targetOrBoard) return []
  if (knownPlatforms.includes(targetOrBoard)) return [targetOrBoard]
  const targets = safeTargets(ctx)
  if (targets[targetOrBoard]?.appPlatform) return targetAppPlatforms(targets[targetOrBoard])
  const boards = safeBoards(ctx)
  const board = boards[targetOrBoard]
  const boardTarget = board?.target
  if (board?.appPlatform) {
    return uniquePlatforms([
      board.appPlatform,
      ...(Array.isArray(board.compatibleAppPlatforms) ? board.compatibleAppPlatforms : []),
      ...(boardTarget && targets[boardTarget] ? targetAppPlatforms(targets[boardTarget]).slice(1) : [])
    ])
  }
  if (boardTarget && targets[boardTarget]?.appPlatform) return targetAppPlatforms(targets[boardTarget])
  return [targetOrBoard]
}

// The app's directory, absolute. Consumers (CMake, the apple and geaos build
// scripts) take it as given; nothing joins it onto anything.
export function appRootFor(ctx, app) {
  return app.root
}

// `root;entry;runtime;nativeSource...` -- the one line CMake splits on ';'.
// Every target joins a native source onto the app root, so a source named by
// package (`@scope/pkg/native/x.cpp`) goes out as its resolved file relative to
// that root; an app-relative source is unchanged.
export function appCmakeMeta(ctx, app) {
  const root = appRootFor(ctx, app)
  const nativeSources = app.nativeSources.map((source) => {
    const resolved = resolveAppSourcePath(app.root, source)
    return resolved && resolved !== path.resolve(app.root, source) ? path.relative(root, resolved).split(path.sep).join('/') : source
  })
  return [root, app.entry, app.runtime, ...nativeSources].join(';')
}

// Defines and linker fragments travel in their own variables rather than being
// appended to the meta line: that line is positional and its tail is already
// the native-source list, so a fourth kind of entry there could not be told
// apart from a source. Both are ';'-joined for CMake's list syntax; fragment
// paths are resolved against the app root so CMake needs no path logic.
export function appCmakeDefines(app) {
  return app.defines.join(';')
}

// A board's block (gea.targets.<target>.boards.<board-id>) may overrule the
// board settings an app picks for itself: psram and display merge over the
// target-wide value, a nonzero flashFreq replaces it, and a board's own
// `sdkconfig` file is used in place of the target-wide one.
export function appTargetConfig(app, target, boardId = '') {
  const config = app.targetConfig?.[target] || emptyTargetConfig()
  const board = boardId ? config.boardSettings?.[boardId] : null
  if (!board) return config
  return {
    ...config,
    psram: board.psram ? { ...config.psram, ...board.psram } : config.psram,
    flashFreq: board.flashFreq || config.flashFreq,
    sdkconfig: board.sdkconfig || config.sdkconfig,
    display: board.display ? { ...config.display, ...board.display } : config.display
  }
}

// Paths a target's config names are relative to the app; absolute them once
// here so no build backend has to know where the app lives.
export function appTargetPaths(app, target, field) {
  return appTargetConfig(app, target)[field].map((entry) => path.join(app.root, entry))
}

export function appCmakeLdFragments(app, target = 'esp32') {
  return appTargetPaths(app, target, 'ldFragments').join(';')
}

export function appSummary(ctx, app) {
  return {
    id: app.id,
    name: app.name,
    packageName: app.packageName,
    version: app.version,
    root: appRootFor(ctx, app),
    entry: app.entry,
    runtime: app.runtime,
    targets: app.targets,
    icons: app.icons,
    nativeSources: app.nativeSources,
    // Absolute, already resolved: a target consuming these must not re-join
    // them to the app root, because a package entry does not live there.
    nativeSourcePaths: app.nativeSources.map((source) => resolveAppSourcePath(app.root, source)).filter((resolved) => resolved !== null),
    // The same for gea.targets.<target>.nativeSources, keyed by target.
    targetNativeSourcePaths: Object.fromEntries(Object.entries(app.targetConfig).map(([target, config]) => [target, config.nativeSources.map((source) => resolveAppSourcePath(app.root, source)).filter((resolved) => resolved !== null)])),
    compilerPlugins: app.compilerPlugins,
    defines: app.defines,
    cssDevicePixelRatio: app.cssDevicePixelRatio,
    designWidth: app.designWidth,
    targetConfig: app.targetConfig,
    nativeResources: Object.fromEntries(Object.keys(app.targets).map(target => [target, resolveNativeResources(app.root,target,appTargetConfig(app,target).nativeResources)])),
    nativeLink: Object.fromEntries(Object.keys(app.targets).map(target => [target, resolveNativeLink(app.root, target, appTargetConfig(app, target))])),
    launcher: app.launcher
  }
}

function safeTargets(ctx) {
  try {
    return loadTargets(ctx)
  } catch {
    return {}
  }
}

function safeBoards(ctx) {
  try {
    return normalizeBoardConfig(loadBoardConfig(ctx))
  } catch {
    return {}
  }
}

function hasGeaManifest(packagePath) {
  try {
    return exists(packagePath) && Boolean(readJson(packagePath).gea)
  } catch {
    return false
  }
}

function targetAppPlatforms(targetInfo) {
  return uniquePlatforms([
    targetInfo.appPlatform,
    ...(Array.isArray(targetInfo.compatibleAppPlatforms) ? targetInfo.compatibleAppPlatforms : [])
  ])
}

function uniquePlatforms(values) {
  const out = []
  for (const value of values) {
    if (!value || out.includes(value)) continue
    out.push(value)
  }
  return out
}

function packageId(packageName) {
  const last = String(packageName || '').split('/').pop() || ''
  return last.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'app'
}

function normalizeTargets(raw) {
  if (Array.isArray(raw)) return Object.fromEntries(raw.map((name) => [String(name), true]))
  if (!raw || typeof raw !== 'object') return {}
  const out = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!name) continue
    if (value && typeof value === 'object') out[name] = value.enabled !== false
    else out[name] = value === true
  }
  return out
}

function normalizeIcons(raw) {
  if (!raw || typeof raw !== 'object') return {}
  const icons = {}
  for (const [size, file] of Object.entries(raw)) {
    const numericSize = Number(size)
    if (!Number.isInteger(numericSize) || numericSize <= 0) continue
    if (typeof file !== 'string' || file.length === 0) continue
    icons[numericSize] = file
  }
  return icons
}

function normalizeLauncher(raw) {
  if (!raw || typeof raw !== 'object') return { description: '', order: 0, accent: '', hidden: false }
  return {
    description: typeof raw.description === 'string' ? raw.description : '',
    order: Number.isFinite(raw.order) ? raw.order : 0,
    accent: typeof raw.accent === 'string' ? raw.accent : '',
    hidden: raw.hidden === true
  }
}

function normalizeManifestRelativePath(value, allowParent = false) {
  const normalized = path.posix.normalize(String(value || '').replaceAll('\\', '/'))
  if (!normalized || normalized === '.' || normalized === '..') return ''
  if (path.posix.isAbsolute(normalized) || (allowParent !== true && normalized.startsWith('../'))) return ''
  if ((allowParent !== true && normalized.includes('/../')) || normalized.includes(';')) return ''
  return normalized
}

// A nativeSources entry is either a path relative to the app or a file in one of its
// packages. App-relative wins when it exists, so nothing already declared can
// change meaning; anything else is handed to node resolution, which is what
// lets an app name `@geastack/native-webgl-angle/native/audio_host.mm` instead
// of keeping a wrapper .mm whose only content is an #include of it. Those
// wrappers had to spell a path relative to the app, and the path they spelled
// only resolved for an app living inside the geastack tree.
export function resolveAppSourcePath(root, source) {
  const local = path.resolve(root, source)
  if (exists(local)) return local
  if (source.startsWith('./') || source.startsWith('../') || path.isAbsolute(source)) return null
  try {
    return createRequire(path.join(root, 'package.json')).resolve(source)
  } catch {
    return null
  }
}

// Targets whose build consumes per-target gea.targets.<target>.nativeSources,
// gea.targets.<target>.providers (runtime implementations a package requires,
// staged with the executable). The other targets take gea.nativeSources only.
const TARGET_NATIVE_SOURCE_TARGETS = ['windows', 'ios', 'tvos', 'android']
// Targets whose build passes gea.targets.<target>.tsconfig (the TypeScript
// project the compiler reads the program under) to the compiler.
const TARGET_TSCONFIG_TARGETS = ['windows', 'ios', 'tvos', 'macos']
const TARGET_PROVIDER_TARGETS = ['windows']

export function normalizeNativeSources(raw) {
  if (!Array.isArray(raw)) return []
  // Shared native code can live beside an app's directory. These are explicit
  // compiler inputs, unlike app assets, and resolveAppSourcePath/validateApp
  // must see missing sibling files instead of silently dropping the entries.
  const sources = raw.map((source) => normalizeManifestRelativePath(source, true)).filter((source) => /\.(?:c|cc|cpp|cxx|m|mm|S|pio)$/.test(source))
  return [...new Set(sources)]
}

// Preprocessor macros the app needs applied to the WHOLE native build, not just
// its own sources: a value such as a cache-slot count changes the layout of a
// framework type, so the framework and the app must agree on it or the two
// disagree about a struct's size at link. Accepts either an object
// ({ GEA_X: 4, GEA_Y: 'text' }) or an array of ready-made `NAME=value` strings,
// and normalizes both to the array form CMake consumes. A boolean true becomes
// a bare define.
// A CSS device pixel ratio the APP declares: how many physical pixels one CSS px
// in its own stylesheets is worth. It reaches two places that have to agree --
// the layout ratio Application::init receives
// (GEA_EMBEDDED_CSS_LAYOUT_DEVICE_PIXEL_RATIO) and the ratio geatsc bakes glyph
// atlases at (GEA_EMBEDDED_CSS_DEVICE_PIXEL_RATIO, which a board otherwise
// declares for itself). Absent, both keep their defaults, so an app that
// declares nothing builds exactly as before. NaN marks a malformed value for
// validateApp to report; 0 means "not declared".
export function normalizeCssDevicePixelRatio(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const ratio = typeof raw === 'string' ? Number(raw) : raw
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : NaN
}

// The logical CSS width the app's stylesheets were authored against. Unlike
// cssDevicePixelRatio -- a FIXED ratio a board declares -- this is the app's own
// design width, and the targets that render at an arbitrary size (phone screens,
// a resizable desktop window) derive their device pixel ratio from it:
// dpr = viewportWidth / designWidth. That scales a fixed-px layout uniformly to
// whatever panel it lands on, because the engine multiplies every CSS px by the
// ratio (ui::cssPixelLength). Absent, each target keeps its own default ratio, so
// an app that declares nothing builds exactly as before. NaN marks a malformed
// value for validateApp to report; 0 means "not declared".
export function normalizeDesignWidth(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const width = typeof raw === 'string' ? Number(raw) : raw
  return typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : NaN
}

export function normalizeDefines(raw) {
  const entries = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue
      entries.push(item.trim())
    }
  } else if (raw && typeof raw === 'object') {
    for (const [name, value] of Object.entries(raw)) {
      if (value === false || value === null || value === undefined) continue
      entries.push(value === true ? name.trim() : `${name.trim()}=${value}`)
    }
  }
  return [...new Set(entries.filter(Boolean))]
}


function emptyTargetConfig() {
  return { nativeSources: [], providers: {}, tsconfig: '', nativeIncludeDirectories: [], nativeSystemLibraries: [], nativeResources: {}, nativeLibraries: [], frameworks: [], ldFragments: [], componentDirs: [], componentRequires: [], linkOptions: [], embedFiles: {}, partitions: null, partitionsByTarget: {}, sdkconfig: '', psram: null, flashFreq: 0, display: null, boardSettings: {}, prebuild: '', output: '', geapp: null }
}

function normalizeStringList(raw) {
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : []
  return [...new Set(list.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim()))]
}

// `{ symbol: path }` -- the key is the name the firmware refers to the bytes by,
// the value the file they come from. One field covers both of ESP-IDF's spellings
// (EMBED_FILES, and target_add_binary_data with a RENAME_TO).
function normalizeEmbedFiles(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const files = {}
  for (const [symbol, file] of Object.entries(raw)) {
    if (typeof file === 'string' && file.trim()) files[symbol] = normalizeManifestRelativePath(file)
  }
  return files
}

// Either a path to an existing ESP-IDF partition CSV, or the table itself. The
// object form keeps a partition's payload on the same line as its size, so a
// name cannot be misspelled into a silent no-op and the fit can be checked
// before the flash rather than during it.
function normalizePartitions(raw) {
  if (typeof raw === 'string' && raw.trim()) return normalizeManifestRelativePath(raw)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const table = {}
  for (const [name, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object') continue
    table[name] = {
      type: String(entry.type || ''),
      subtype: String(entry.subtype ?? ''),
      size: String(entry.size || ''),
      offset: entry.offset === undefined ? '' : String(entry.offset),
      flags: String(entry.flags || ''),
      data: typeof entry.data === 'string' ? normalizeManifestRelativePath(entry.data) : ''
    }
  }
  return Object.keys(table).length > 0 ? table : null
}

// One app, boards with different flash. The app's needs are the same -- the same
// slots holding the same things -- but a table that runs past the end of a
// smaller chip cannot be written to it, and the app is the only party that knows
// what its slots are for. Keyed by target id rather than board alias: an alias
// is one machine's name for a board, a target id is the board.
function normalizePartitionsByTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const byTarget = {}
  for (const [target, table] of Object.entries(raw)) {
    const normalized = normalizePartitions(table)
    if (normalized) byTarget[target] = normalized
  }
  return byTarget
}

// A target entry is `true` for "enabled with defaults" or an object that both
// enables the target and configures it. Keeping the two together makes the
// contradictory state -- a disabled target carrying configuration -- impossible
// to write.
function normalizeTargetConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const configs = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!name || !value || typeof value !== 'object' || value.enabled === false) continue
    configs[name] = {
      nativeSources: normalizeNativeSources(value.nativeSources),
      providers: value.providers ?? {},
      tsconfig: typeof value.tsconfig === 'string' && value.tsconfig.trim() ? normalizeManifestRelativePath(value.tsconfig) : '',
      nativeIncludeDirectories: value.nativeIncludeDirectories ?? [],
      nativeSystemLibraries: value.nativeSystemLibraries ?? [],
      nativeResources: value.nativeResources ?? {},
      nativeLibraries: value.nativeLibraries ?? [],
      frameworks: value.frameworks ?? [],
      ldFragments: normalizeStringList(value.ldFragments).filter((entry) => entry.endsWith('.lf')).map(normalizeManifestRelativePath),
      componentDirs: normalizeStringList(value.componentDirs).map(normalizeManifestRelativePath),
      componentRequires: normalizeStringList(value.componentRequires),
      linkOptions: normalizeStringList(value.linkOptions),
      embedFiles: normalizeEmbedFiles(value.embedFiles),
      partitions: normalizePartitions(value.partitions),
      partitionsByTarget: normalizePartitionsByTarget(value.partitionsByTarget),
      sdkconfig: typeof value.sdkconfig === 'string' && value.sdkconfig.trim() ? normalizeManifestRelativePath(value.sdkconfig) : '',
      // Board settings an app may overrule for itself: its PSRAM wiring and
      // clock (merged over the board's `psram`), and the flash clock.
      psram: value.psram && typeof value.psram === 'object' && !Array.isArray(value.psram) ? { ...value.psram } : null,
      flashFreq: Number(value.flashFreq) || 0,
      // How the RGB panel's repaints reach PSRAM, for apps that redraw the whole
      // screen every frame (games): { copyBack: 'dma', bounceRows, gridStrips }.
      display: value.display && typeof value.display === 'object' && !Array.isArray(value.display) ? { ...value.display } : null,
      boardSettings: normalizeBoardSettings(value.boards),
      prebuild: typeof value.prebuild === 'string' ? value.prebuild.trim() : '',
      output: typeof value.output === 'string' && value.output.trim() ? normalizeManifestRelativePath(value.output) : '',
      // Installable programs: { host: true } makes this app Home, the firmware
      // that loads them (it then carries every engine feature, and the
      // capabilities named here, for the programs it runs).
      geapp: value.geapp && typeof value.geapp === 'object' && !Array.isArray(value.geapp) ? { ...value.geapp } : null
    }
  }
  return configs
}

function normalizeBoardSettings(boards) {
  if (!boards || typeof boards !== 'object' || Array.isArray(boards)) return {}
  const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : null)
  return Object.fromEntries(Object.entries(boards).filter(([, board]) => object(board)).map(([id, board]) => [id, { psram: object(board.psram), flashFreq: Number(board.flashFreq) || 0, sdkconfig: typeof board.sdkconfig === 'string' && board.sdkconfig.trim() ? normalizeManifestRelativePath(board.sdkconfig) : '', display: object(board.display) }]))
}

export function normalizeApp(root, packageJson) {
  const gea = packageJson.gea || {}
  const id = typeof gea.id === 'string' && gea.id ? gea.id : packageId(packageJson.name)
  return {
    id,
    name: typeof gea.name === 'string' && gea.name ? gea.name : packageJson.name || id,
    packageName: packageJson.name || id,
    version: packageJson.version || '0.0.0',
    root: path.resolve(root),
    entry: typeof gea.entry === 'string' && gea.entry ? gea.entry : 'index.tsx',
    runtime: typeof gea.runtime === 'string' && gea.runtime ? gea.runtime : 'gea',
    targets: normalizeTargets(gea.targets),
    icons: normalizeIcons(gea.icons),
    nativeSources: normalizeNativeSources(gea.nativeSources),
    compilerPlugins: normalizeStringList(gea.compilerPlugins).map(normalizeManifestRelativePath),
    defines: normalizeDefines(gea.defines),
    cssDevicePixelRatio: normalizeCssDevicePixelRatio(gea.cssDevicePixelRatio),
    designWidth: normalizeDesignWidth(gea.designWidth),
    targetConfig: normalizeTargetConfig(gea.targets),
    launcher: normalizeLauncher(gea.launcher),
    manifest: gea,
    packageJson
  }
}
