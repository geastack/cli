import fs from 'node:fs'
import path from 'node:path'
import { resolveInstalledPackageDir } from './context.mjs'
import { resolveAppCapabilities, withBoardPeripherals } from './esp32/capabilities.mjs'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { CliError, ExitCode } from './errors.mjs'

// Public, typed build choices. Reachability/packing facts are compiler output,
// never user options. Keep option names independent of application identity.
import { resolveOverclock, validateOverclock } from './overclock.mjs'

export const buildOptions = {
  'compiler.moduleGraph': { values: ['auto', 'compile', 'only', 'disabled'] },
  'compiler.allowAny': { type: 'boolean' },
  'compiler.staticCssRules': { type: 'boolean' },
  'compiler.staticCssTape': { type: 'boolean' },
  'compiler.staticCssTapeMinChunk': { type: 'integer', min: 1 },
  'compiler.translationUnits': { values: ['default', 'per-file', 'balanced'] },
  'compiler.storeRelowering': { type: 'boolean' },
  'compiler.heapMiB': { type: 'integer', min: 512 },
  'compiler.generatedCodeOptimization': { values: ['O0', 'O1', 'O2', 'O3', 'Os', 'Og'] },
  'compiler.numberPrecision': { values: ['float64', 'float32'], macro: 'GEA_NUMBER_FLOAT', encode: v => v === 'float32' ? 1 : undefined },
  'ui.styleStorage': { values: ['inline', 'shared'], macro: 'GEA_EMBEDDED_SHARED_STYLES', encode: v => Number(v === 'shared') },
  'ui.layoutCacheSlots': { type: 'integer', min: 1, macro: 'GEA_LAYOUT_MEMO_SLOTS' },
  'renderer.bandedUi': { type: 'boolean', deprecated: true },
  'renderer.framebuffer': { values: ['full', 'none', 'auto'], macro: 'GEA_EMBEDDED_DISPLAY_BANDED_UI', encode: v => v === 'auto' ? undefined : Number(v === 'none') },
  'renderer.fuseReplayFlush': { boardScoped: true, type: 'boolean', macro: 'GEA_EMBEDDED_DISPLAY_FUSE_REPLAY_FLUSH' },
  'renderer.subtreeRevealChecks': { type: 'boolean', macro: 'GEA_EMBEDDED_SUBTREE_REVEAL_CHECK' },
  'renderer.recordInlinePositions': { type: 'boolean', macro: 'GEA_EMBEDDED_SKIP_POSITION_INLINE_RECORD', encode: v => Number(!v) },
  'renderer.adaptiveCoalescing': { type: 'boolean', macro: 'GEA_EMBEDDED_FLUSH_ADAPTIVE_COALESCE' },
  'renderer.broadDirtyBounds': { type: 'boolean', macro: 'GEA_EMBEDDED_BROAD_DIRTY_BBOX' },
  'display.layerCache': { type: 'boolean' },
  'display.width': { type: 'integer', min: 1 },
  'display.height': { type: 'integer', min: 1 },
  'display.framebufferStream': { values: ['independent', 'continuous'], macro: 'GEA_EMBEDDED_DISPLAY_CO5300_FRAMEBUFFER_CS_HELD_STREAM', encode: v => Number(v === 'continuous') },
  'display.presentStream': { boardScoped: true, values: ['independent', 'continuous'], macro: 'GEA_EMBEDDED_DISPLAY_CO5300_PRESENT_CS_HELD_STREAM', encode: v => Number(v === 'continuous') },
  'display.flushPoolBytes': { type: 'integer', macro: 'GEA_EMBEDDED_DISPLAY_FLUSH_POOL_BYTES' },
  // Where things live on a chip with little memory of its own. Vector loops in
  // RAM are not fetched through the instruction cache; the UI's own state in
  // external RAM leaves the chip's to the app.
  'memory.vectorLoops': { values: ['flash', 'ram'], macro: 'GEA_LANES_ON_CHIP', encode: v => Number(v === 'ram') },
  'memory.uiState': { values: ['ram', 'psram'], macro: 'GEA_EMBEDDED_UI_STATE_EXTERNAL', encode: v => Number(v === 'psram') },
  'diagnostics.performanceCounters': { type: 'boolean', macro: 'GEA_EMBEDDED_PERF' },
  'diagnostics.frameTiming': { type: 'boolean', macro: 'GEA_EMBEDDED_FRAME_SCHEDULER_PERF_LITE' },
  'services.wifi': { values: ['auto', 'disabled'], macro: 'GEA_EMBEDDED_WIFI_DISABLED', encode: v => v === 'disabled' ? 1 : undefined },
  // Native toolchain choices of desktop targets that compile and link the
  // program themselves (see the target's documentation for each one's effect).
  // Paths are relative to the app; patterns are regular expressions matched
  // against a source's path with forward slashes.
  'native.jobs': { type: 'integer', min: 0 },
  'native.arch': { values: ['default', 'AVX2', 'AVX512'] },
  'native.debugInfo': { values: [false, true, 'lines'] },
  'native.lto': { values: ['off', 'thin'] },
  'native.ltoJobs': { type: 'integer', min: 0 },
  'native.ltoCache': { type: 'string' },
  'native.ltoExcludeSources': { type: 'string' },
  'native.unoptimizedSources': { type: 'string' },
  'native.pgo': { values: ['off', 'generate', 'use'] },
  'native.pgoProfile': { type: 'string' },
  'native.package': { values: ['none', 'zip'] },
}
const macros = new Map(Object.entries(buildOptions).filter(([, spec]) => spec.macro).map(([key, spec]) => [spec.macro, key]))
const removedEnvironment = {
  GEA_WEB_DEVICE_PIXEL_RATIO: 'cssDevicePixelRatio',
  GEA_WEB_DIRECT_CANVAS: null,
  GEA_WEB_DIRECT_CANVAS_CODEGEN: null,
  GEA_THREE_MODULE_GRAPH: 'compiler.moduleGraph',
  GEA_THREE_MODULE_GRAPH_ONLY: 'compiler.moduleGraph',
  GEA_THREE_MODULE_GRAPH_COMPILE: 'compiler.moduleGraph',
  GEA_VITE_MODULE_GRAPH: 'compiler.moduleGraph',
  GEA_STATIC_CSS_RULES: 'compiler.staticCssRules',
  GEA_STATIC_CSS_TAPE: 'compiler.staticCssTape',
  GEA_STATIC_CSS_TAPE_MIN_CHUNK: 'compiler.staticCssTapeMinChunk',
  GEA_CPP_TRANSLATION_UNITS: 'compiler.translationUnits',
  GEA_PER_FILE_UNITS: 'compiler.translationUnits',
  GEA_SKIP_STORE_RELOWER: 'compiler.storeRelowering',
  GEA_EMBEDDED_NUMBER_F32: 'compiler.numberPrecision',
  GEA_CPP_MINIMAL_GLOBAL_OBJECT: 'compiler (obsolete: no active consumer)',
  GEA_EMBEDDED_DIRECT_CANVAS_CONTEXT: null,
  GEA_BOARD_OPTIMIZE_BOUNCING_BALLS_JSX: 'renderer / compiler',
  GEA_BOARD_GEATSC_OPTIMIZATION: 'compiler.generatedCodeOptimization',
  GEA_BOARD_FUSE_REPLAY_FLUSH: 'renderer.fuseReplayFlush',
  GEA_BOARD_ADAPTIVE_COALESCE: 'renderer.adaptiveCoalescing',
  GEA_BOARD_BROAD_DIRTY_BBOX: 'renderer.broadDirtyBounds',
  GEA_BOARD_FRAMEBUFFER_CS_HELD_STREAM: 'display.framebufferStream',
  GEA_BOARD_PRESENT_CS_HELD_STREAM: 'display.presentStream',
}
for (const [macro, key] of macros) removedEnvironment[macro] ||= key

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function fail(message) { throw Object.assign(new CliError(message), { exitCode: ExitCode.usage }) }
export function buildVariable(key) { return 'GEA_BUILD_' + key.replaceAll('.', '_').replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase() }
function flatten(raw, where) {
  if (raw === undefined) return {}
  if (!isObject(raw)) fail(`${where} must be an object`)
  const out = {}
  for (const [group, fields] of Object.entries(raw)) {
    if (!Object.keys(buildOptions).some(key => key.startsWith(group + '.'))) fail(`Unknown setting ${where}.${group}`)
    if (!isObject(fields)) fail(`${where}.${group} must be an object`)
    for (const [name, value] of Object.entries(fields)) {
      const key = group + '.' + name
      const spec = buildOptions[key]
      if (!spec) fail(`Unknown setting ${where}.${key}`)
      if (spec.values ? !spec.values.includes(value)
        : spec.type === 'integer' ? !Number.isSafeInteger(value) || typeof value !== "number" || value < (spec.min || 0)
        : typeof value !== spec.type) {
        fail(`${where}.${key} must be ${spec.values?.join(' | ') || (spec.type === 'integer' ? 'a non-negative safe integer' : spec.type)}`)
      }
      if (key === 'renderer.bandedUi') {
        if ('framebuffer' in fields) fail(where + '.renderer cannot specify both framebuffer and deprecated bandedUi')
        out['renderer.framebuffer'] = value ? 'none' : 'full'
      } else out[key] = value
    }
  }
  return out
}
function ratio(value, where) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) fail(`${where} must be a positive number`)
  return value
}
function boardDefines(raw, where) {
  if (raw === undefined) return []
  if (!isObject(raw)) fail(`${where} must be an object`)
  return Object.entries(raw).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
        !['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value)) ||
        /[;\n\r]/.test(String(value))) fail(`${where}.${name} must be a valid native define`)
    return `${name}=${typeof value === 'boolean' ? Number(value) : value}`
  })
}
function validateLayerCache(display, where) {
  if (display?.layerCache !== undefined && typeof display.layerCache !== 'boolean')
    fail(where + '.display.layerCache must be a boolean')
}
export function validateBuildManifest(manifest) {
  flatten(manifest.build, 'gea.build')
  for (const [platform, target] of Object.entries(manifest.targets || {})) {
    if (!isObject(target)) continue
    const where = 'gea.targets.' + platform
    if (target.overclock !== undefined) {
      if (platform !== 'esp32' && platform !== 'rp2350') fail(where + '.overclock requires esp32 or rp2350')
      validateOverclock(target.overclock, where + '.overclock')
    }
    if (platform === 'esp32') validateLayerCache(target.display, where)
    flatten(target.build, where + '.build')
    if (target.cssDevicePixelRatio !== undefined) ratio(target.cssDevicePixelRatio, where + '.cssDevicePixelRatio')
    if (target.boards === undefined) continue
    if (!isObject(target.boards)) fail(where + '.boards must be an object')
    for (const [id, board] of Object.entries(target.boards)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) || !isObject(board)) fail(where + '.boards must contain board IDs mapped to objects')
      for (const key of Object.keys(board)) if (!['build', 'cssDevicePixelRatio', 'defines', 'buttons', 'psram', 'flashFreq', 'display', 'sdkconfig', ...(platform === 'esp32' || platform === 'rp2350' ? ['overclock'] : [])].includes(key)) fail(`Unknown setting ${where}.boards.${id}.${key}`)
      if (board.overclock !== undefined) validateOverclock(board.overclock, where + '.boards.' + id + '.overclock')
      if (platform === 'esp32') validateLayerCache(board.display, where + '.boards.' + id)
      boardDefines(board.defines, where + '.boards.' + id + '.defines')
      flatten(board.build, where + '.boards.' + id + '.build')
      if (board.cssDevicePixelRatio !== undefined) ratio(board.cssDevicePixelRatio, where + '.boards.' + id + '.cssDevicePixelRatio')
    }
  }
}
export function assertNoBuildEnvironment(env = {}) {
  for (const [name, key] of Object.entries(removedEnvironment)) {
    if (env[name] !== undefined && key === null) fail(`${name} was removed; canvas runtime selection is inferred from app capabilities. Remove the override.`)
    if (env[name] !== undefined) fail(`${name} is no longer a build override. Remove it from the environment and set gea.build.${key} in package.json (or a target/board override).`)
  }
}
function unflatten(flat) {
  const out = {}
  for (const [key, value] of Object.entries(flat)) {
    const [group, name] = key.split('.')
    ;(out[group] ||= {})[name] = value
  }
  return out
}
function legacyValue(key, literal) {
  const spec = buildOptions[key]
  // Legacy input remains readable until apps migrate. A typed setting and a
  // raw define for the same choice are always an error, even if they agree.
  for (const value of spec.values || (spec.type === 'boolean' ? [false, true] : [Number(literal)])) {
    if (String(spec.encode ? spec.encode(value) : typeof value === 'boolean' ? Number(value) : value) === literal) return value
  }
  fail(`Invalid legacy define for ${key}; use its typed package.json build setting`)
}
export function normalizePsramMode(value) {
  if (value == null) return ''
  const mode = String(value).trim().toLowerCase()
  if (!['octal', 'quad', 'none', 'in-package'].includes(mode)) fail('Invalid psram.mode ' + value)
  return mode
}

/**
 * @param {{ app?: object | null, platform: string, board?: string, targetsRoot?: string, targetBase?: string, targetDefinition?: string, env?: Record<string, string | undefined>, capabilities?: object, boardContext?: object }} input
 */
export function resolveBuildConfig({ app, platform, board = '', targetsRoot = '', targetBase = '', targetDefinition = '', env = {}, capabilities, boardContext }) {
  assertNoBuildEnvironment(env)
  const manifest = app?.manifest || {}
  validateBuildManifest(manifest)
  const catalogPath = path.join(targetsRoot, 'build-config.json')
  const catalog = targetsRoot && fs.existsSync(catalogPath) ? JSON.parse(fs.readFileSync(catalogPath, 'utf8')) : {}
  const boardConfig = catalog.boards?.[board] || catalog.boards?.[targetBase] || {}
  const platformConfig = catalog.platforms?.[platform] || {}
  const supported = new Set([...(platformConfig.supported || []), ...(boardConfig.supported || [])])
  if (supported.has('renderer.bandedUi')) supported.add('renderer.framebuffer')
  const flat = {}, origins = {}, inapplicable = {}, explicit = new Set()
  const apply = (raw, origin, user = false, base = false) => {
    for (const [key, value] of Object.entries(flatten(raw, origin))) {
      if (user && !supported.has(key)) {
        // A shared base may express panel preferences for several drivers.
        // Keep unsupported driver preferences out of native defines, and expose
        // their provenance in `gea config`. A concrete board override must work.
        if (base && buildOptions[key].boardScoped) {
          inapplicable[key] = { value, origin: origin + '.' + key, reason: 'unsupported by selected target' }
          continue
        }
        fail(`${origin}.${key} is not supported by ${board || platform}; it would have no effect`)
      }
      const alias = key === 'renderer.framebuffer' && raw?.renderer?.bandedUi !== undefined
      if (user && alias) console.warn(`${origin}.renderer.bandedUi is deprecated. Use renderer.framebuffer = "${value}" instead.`)
      flat[key] = value
      origins[key] = origin + '.' + (alias ? 'renderer.bandedUi' : key)
      if (user) explicit.add(key)
    }
  }
  apply(platformConfig.defaults, 'platform defaults')
  apply(boardConfig.defaults, 'board defaults')
  // Composed boards inherit their base's memory wiring unless they supply
  // a mode. Read the same board definition for inspection and compilation.
  let panelInterface
  let automaticFramebuffer = 'full'
  const registry = path.join(targetsRoot, 'targets.json')
  const entry = targetsRoot && fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8'))[board] : null
  if (supported.has('renderer.framebuffer')) {
    const file = targetDefinition || (entry?.definition && path.resolve(targetsRoot, entry.definition))
    const definition = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
    panelInterface = definition?.chips?.display?.interface
    let wiring = definition?.psram ?? entry?.psram ?? boardConfig.psram
    // Fixed ESP-IDF targets describe their external memory in sdkconfig.defaults.
    // Avoid duplicating that hardware fact in the renderer catalog.
    if (platform === 'esp32' && entry?.targetPath && wiring == null) {
      const defaults = path.resolve(targetsRoot, entry.targetPath, 'sdkconfig.defaults')
      if (fs.existsSync(defaults)) {
        const sdk = fs.readFileSync(defaults, 'utf8')
        wiring = /^CONFIG_SPIRAM=y\s*$/m.test(sdk)
      }
    }
    const settings = manifest.targets?.[platform]
    const override = settings?.boards?.[board]?.psram?.mode ?? settings?.psram?.mode
    const mode = normalizePsramMode(override ?? wiring?.mode)
    if (mode === 'none' || (!mode && wiring === false)) automaticFramebuffer = 'none'
    // Older catalogs supplied a fixed boolean default before memory detection.
    if (!flat['renderer.framebuffer'] || origins['renderer.framebuffer'].endsWith('.bandedUi')) {
      flat['renderer.framebuffer'] = 'auto'
      origins['renderer.framebuffer'] = 'automatic PSRAM selection'
    }
  }
  const target = isObject(manifest.targets?.[platform]) ? manifest.targets[platform] : {}
  const boardOverride = target.boards?.[board] || {}
  const profile = catalog.boards?.[board]?.overclock ?? catalog.clockProfiles?.[entry?.clockProfile]
  const overclock = platform === 'esp32' || platform === 'rp2350'
    ? resolveOverclock(platform, board, profile, target, boardOverride, boardContext) : undefined
  apply(manifest.build, 'gea.build', true, true)
  apply(target.build, 'gea.targets.' + platform + '.build', true, true)
  apply(boardOverride.build, 'gea.targets.' + platform + '.boards.' + board + '.build', true)
  const passthroughDefines = []
  const seenLegacy = new Set()
  const overrides = boardDefines(boardOverride.defines, 'gea.targets.' + platform + '.boards.' + board + '.defines')
  const overridden = new Set(overrides.map(define => define.split('=')[0]))
  const selectedDefines = [...(app?.defines || []).filter(define => !overridden.has(define.split('=')[0])), ...overrides]
  for (const define of selectedDefines) {
    const [name, ...rest] = define.split('=')
    if (platform === 'rp2350' && ['GEA_RP2350_SYS_CLOCK_KHZ', 'GEA_RP2350_VREG_VOLTAGE'].includes(name))
      fail(name + ' is controlled by overclock.clockSpeeds.cpu')
    if (name === 'GEA_CPP_MINIMAL_GLOBAL_OBJECT' || name === 'GEA_EMBEDDED_NUMBER_F32') fail(`${name} is obsolete and has no active consumer; remove it from gea.defines`)
    if (['GEA_EMBEDDED_DIRECT_CANVAS_CONTEXT', 'GEA_EMBEDDED_FULL_BOOT_SERVICES'].includes(name)) fail(`${name} is inferred from app capabilities; remove it from gea.defines`)
    const key = macros.get(name)
    if (!key || !supported.has(key)) { passthroughDefines.push(define); continue }
    if (seenLegacy.has(key)) fail(`Conflicting legacy definitions for ${key}`)
    seenLegacy.add(key)
    if (explicit.has(key)) fail(`gea.defines.${name} conflicts with ${origins[key]}; keep only the typed setting`)
    flat[key] = legacyValue(key, rest.length ? rest.join('=') : '1')
    origins[key] = 'gea.defines.' + name + ' (legacy)'
  }
  if (flat['renderer.framebuffer'] === 'auto') flat['renderer.framebuffer'] = automaticFramebuffer
  for (const [key, allowed] of Object.entries(boardConfig.constraints || {})) {
    if (flat[key] !== undefined && !allowed.includes(flat[key])) fail(`${board} requires ${key} to be ${allowed.join(' | ')}`)
  }
  let cssDevicePixelRatio = app?.cssDevicePixelRatio || boardConfig.cssDevicePixelRatio || platformConfig.cssDevicePixelRatio || 0
  let cssOrigin = app?.cssDevicePixelRatio ? 'gea.cssDevicePixelRatio' : boardConfig.cssDevicePixelRatio ? 'board defaults' : platformConfig.cssDevicePixelRatio ? 'platform defaults' : 'target default'
  for (const [value, origin] of [[target.cssDevicePixelRatio, 'gea.targets.' + platform], [boardOverride.cssDevicePixelRatio, 'gea.targets.' + platform + '.boards.' + board]]) {
    if (value !== undefined) { cssDevicePixelRatio = ratio(value, origin + '.cssDevicePixelRatio'); cssOrigin = origin + '.cssDevicePixelRatio' }
  }
  const defines = [...passthroughDefines]
  const managedDefines = []
  for (const [key, value] of Object.entries(flat)) {
    const spec = buildOptions[key]
    if (!spec.macro) continue
    const encoded = spec.encode ? spec.encode(value) : typeof value === 'boolean' ? Number(value) : value
    if (encoded !== undefined) managedDefines.push(`${spec.macro}=${encoded}`)
  }
  if (platform === 'rp2350' && overclock) {
    managedDefines.push('GEA_RP2350_SYS_CLOCK_KHZ=' + overclock.clockSpeeds.cpu * 1000)
    if (overclock.regulatorMillivolts) managedDefines.push('GEA_RP2350_VREG_VOLTAGE=VREG_VOLTAGE_1_20')
  }
  // Resolve the display option here so gea config and firmware builds agree.
  if (platform === 'esp32') {
    const layerCache = boardOverride.display?.layerCache ?? target.display?.layerCache
    if (layerCache !== undefined) {
      const key = 'display.layerCache'
      const macro = 'GEA_EMBEDDED_DISPLAY_LAYER_CACHE'
      if (defines.some(d => d.startsWith(macro + '='))) fail(macro + ' conflicts with display.layerCache')
      if (layerCache && (boardOverride.display?.present ?? target.display?.present) !== 'async')
        fail('display.layerCache requires display.present to be async')
      flat[key] = layerCache
      origins[key] = boardOverride.display?.layerCache !== undefined
        ? 'gea.targets.esp32.boards.' + board + '.' + key : 'gea.targets.esp32.' + key
      managedDefines.push(macro + '=' + Number(layerCache))
    }
  }
  const inferred = inferRuntime(app, platform, capabilities, boardConfig.inference || platformConfig.inference)
  if (flat['renderer.framebuffer'] === 'none') {
    if (panelInterface && panelInterface !== 'qspi')
      fail('renderer.framebuffer="none" requires a controller with display RAM. ' + panelInterface + ' scanout requires a framebuffer.')
    if (inferred.runtime.mode === 'canvas' || flat['display.layerCache'] ||
        defines.includes('GEA_EMBEDDED_DISPLAY_ROTATE_LANDSCAPE=1'))
      fail('renderer.framebuffer="none" cannot use direct Canvas, a layer cache or framebuffer rotation. Select framebuffer="full" or remove the incompatible option.')
  }
  if ((boardConfig.inference || platformConfig.inference)?.canvasOnly) {
    managedDefines.push(`GEA_EMBEDDED_DIRECT_CANVAS_CONTEXT=${Number(inferred.runtime.mode === 'canvas')}`)
    if (platform === 'esp32' && inferred.runtime.mode === 'canvas' && !managedDefines.some(d => d.startsWith('GEA_EMBEDDED_WIFI_DISABLED='))) managedDefines.push('GEA_EMBEDDED_WIFI_DISABLED=1')
  }
  defines.push(...managedDefines)
  const selectedCapabilities = capabilities && {
    ...capabilities,
    lora: (capabilities.bindings || []).some(binding => binding === 'lora' || binding === 'lorawan') ||
      (platform === 'esp32' && Array.isArray(target.componentRequires) && target.componentRequires.includes('RadioLib')),
    aec: Boolean(capabilities.audio && (defines.includes('GEA_AUDIO_ECHO_CANCELLATION=1') ||
      (capabilities.aec && !defines.includes('GEA_AUDIO_ECHO_CANCELLATION=0')))),
    rtc: capabilities.network && (capabilities.bindings || []).includes('rtc'),
    websocket: capabilities.network && (capabilities.bindings || []).includes('websocket'),
    h264: capabilities.network && !defines.includes('GEA_EMBEDDED_H264_UNUSED=1'),
  }
  // Music arrives at 44.1 kHz from practically every phone; the 16 kHz default
  // is meant for speech.
  if (selectedCapabilities?.bluetooth_speaker && !selectedCapabilities.aec && !defines.some(define => define.startsWith('GEA_AUDIO_DEVICE_SAMPLE_RATE=')))
    defines.push('GEA_AUDIO_DEVICE_SAMPLE_RATE=44100')
  if (selectedCapabilities?.aec) {
    for (const name of ['GEA_AUDIO_ECHO_CANCELLATION', 'GEA_AUDIO_FULL_DUPLEX']) {
      if (!defines.some(define => define.startsWith(name + '='))) defines.push(name + '=1')
    }
  }
  return { platform, board, ...(overclock && { overclock }), inferred, settings: unflatten(flat), origins, inapplicable, defines, managedDefines, cssDevicePixelRatio, cssDevicePixelRatioOrigin: cssOrigin, ...(selectedCapabilities && { capabilities: selectedCapabilities }) }
}

function inferRuntime(app, platform, capabilities, target) {
  let reason = 'target does not implement the canvas-only runtime'
  if (target?.canvasOnly && capabilities) {
    const features = capabilities?.features || []
    const proofs = features.filter(f => f.startsWith('runtime-analysis-'))
    const native = app?.manifest || {}
    const platformNative = typeof native.targets?.[platform] === 'object' ? native.targets[platform] : {}
    const extensionKeys = ['nativeSources', 'nativeLibraries', 'nativeIncludeDirectories', 'nativeSystemLibraries', 'nativeResources', 'frameworks', 'componentDirs', 'componentRequires', 'linkOptions', 'compilerPlugins']
    if (!proofs.length || proofs.some(p => p !== 'runtime-analysis-v1')) reason = 'no supported complete runtime analysis'
    else if (!features.includes('runtime-canvas-only')) reason = 'app requires the full runtime or source analysis is inconclusive'
    else if (extensionKeys.some(key => Array.isArray(native[key]) && native[key].length || Array.isArray(platformNative[key]) && platformNative[key].length) || Object.keys(platformNative.nativeResources || {}).length) reason = 'native extensions cannot be proven independent of the UI and services'
    else if (capabilities.network || capabilities.ble || capabilities.audio || (capabilities.bindings || []).some(b => b !== 'display')) reason = 'app requires host services outside the canvas runtime'
    else return { runtime: { mode: 'canvas', reason: 'complete source analysis proves direct display drawing without UI or host services' } }
  }
  return { runtime: { mode: 'full', reason } }
}

// Use the same analyzer for inspection and script targets as ESP32 preparation.
// Missing/older proof markers retain the full runtime; no app name is involved.
export function resolveAppBuildConfig(input) {
  const { app, platform, env = {} } = input
  let capabilities = input.capabilities
  if (!capabilities && app?.runtime === 'gea' && ['esp32', 'web'].includes(platform)) {
    // External apps can have a different plugin installed beside their sources.
    // Inspect them with the same project toolchain as prepareEsp32Build.
    capabilities = resolveAppCapabilities(input.boardContext?.ctx ?? {
      compilerPackageDir: env.GEA_COMPILER_DIR || resolveInstalledPackageDir('@geastack/compiler', app.root),
      pluginPackageDir: env.GEA_PLUGIN_DIR || resolveInstalledPackageDir('@geastack/geatsc-plugin-gea', app.root),
      env,
    }, app, { env })
    if (platform === 'esp32') capabilities = withBoardPeripherals(capabilities, input.targetDefinition ? JSON.parse(fs.readFileSync(input.targetDefinition, 'utf8')) : null)
  }
  return resolveBuildConfig({ ...input, capabilities })
}

export function renderBuildCmake(resolved) {
  const lines = ['# Generated by gea from package.json. Do not edit.']
  for (const [key, value] of Object.entries(flatten(resolved.settings, 'resolved build'))) {
    lines.push(`set(${buildVariable(key)} "${typeof value === 'boolean' ? Number(value) : value}")`)
  }
  // A normal CMake variable is scoped to this configure, unlike a sticky cache entry.
  if (resolved.overclock?.clockSpeeds.display) lines.push(`set(GEA_CUSTOM_QSPI_PCLK_HZ ${resolved.overclock.clockSpeeds.display * 1_000_000})`)
  lines.push(`set(GEA_APP_CANVAS_ONLY "${Number(resolved.inferred?.runtime.mode === 'canvas')}")`)
  if (resolved.capabilities) lines.push('set(GEA_APP_CAPABILITY_ANALYSIS_VERSION 1)')
  for (const [name, enabled] of Object.entries(resolved.capabilities || {})) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || typeof enabled !== 'boolean') continue
    lines.push(`set(GEA_EMBEDDED_CAPABILITY_${name.toUpperCase()} ${Number(enabled)} CACHE BOOL "Analyzed app capability" FORCE)`)
  }
  if (resolved.capabilityDependencies) {
    lines.push('set(GEA_APP_CAPABILITY_DEPENDENCIES 1)')
    lines.push(`set(GEA_APP_CAPABILITY_DEPENDENCY_DIR "${resolved.capabilityDependencyDirectory.replaceAll('\\', '/').replaceAll('"', '\\"')}")`)
  }
  return lines.join('\n') + '\n'
}
export function writeBuildConfig(buildDir, resolved, { capabilityDependencyDirectory = '' } = {}) {
  fs.mkdirSync(buildDir, { recursive: true })
  const cmake = path.join(buildDir, 'gea-build-config.cmake')
  const json = path.join(buildDir, 'gea-build-config.json')
  const contents = JSON.stringify(resolved, null, 2) + '\n'
  const native = renderBuildCmake({ ...resolved, capabilityDependencies: Boolean(capabilityDependencyDirectory), capabilityDependencyDirectory })
  for (const [file, value] of [[cmake, native], [json, contents]]) {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== value) fs.writeFileSync(file, value)
  }
  return { cmake, json, hash: createHash('sha256').update(contents).digest('hex') }
}

// Script-based native targets receive the same resolved file as CMake targets.
// The path is an internal handoff; option values are never inherited from env.
export function nativeScriptBuildEnv(app, platform, env, { dryRun = false, buildDir = '', board = '', targetsRoot = '' } = {}) {
  if (!targetsRoot) {
    targetsRoot = env.GEA_TARGETS_ROOT || resolveInstalledPackageDir('@geastack/targets', app.root)
  }
  const resolved = resolveAppBuildConfig({ app, platform, board, targetsRoot, env })
  const directory = buildDir || path.join(app.root, '.gea', 'build', platform)
  const json = dryRun ? path.join(directory, 'gea-build-config.json') : writeBuildConfig(directory, resolved).json
  return { ...env, GEA_BUILD_CONFIG_JSON: json, GEA_CLI_BIN: fileURLToPath(new URL('../bin/gea.mjs', import.meta.url)) }
}


// A debug launch can compile a Gea app natively without adding a deployment
// target to its source manifest. Keep authored CSS available for inspection.
export function appForNativeDebugger(app, platform) {
  if (!['macos', 'esp32'].includes(platform)) fail('Native debugger build configuration requires macOS or ESP32')
  const manifest = app.manifest || {}
  const target = isObject(manifest.targets?.[platform]) ? manifest.targets[platform] : {}
  const debugTarget = { ...target, build: { ...target.build, ...(platform === 'esp32' ? { renderer: { ...target.build?.renderer, recordInlinePositions: true } } : {}), compiler: {
    ...target.build?.compiler, staticCssRules: false, staticCssTape: false, ...(platform === 'esp32' ? { generatedCodeOptimization: 'Og' } : {})
  } } }
  if (isObject(target.boards)) debugTarget.boards = Object.fromEntries(Object.entries(target.boards).map(([name, value]) => [name, isObject(value) ? { ...value, build: { ...value.build, ...(platform === 'esp32' ? { renderer: { ...value.build?.renderer, recordInlinePositions: true } } : {}), compiler: { ...value.build?.compiler, staticCssRules: false, staticCssTape: false, ...(platform === 'esp32' ? { generatedCodeOptimization: 'Og' } : {}) } } } : value]))
  return { ...app, targets: { ...app.targets, [platform]: true }, manifest: {
    ...manifest, targets: { ...manifest.targets, [platform]: debugTarget }
  } }
}
