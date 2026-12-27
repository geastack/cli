import { loadBoardConfig } from './boards/config.mjs'
import { CliError, ExitCode } from './errors.mjs'

const clocks = ['cpu', 'psram', 'flash', 'display']

function invalid(message) {
  throw new CliError(message, ExitCode.usage)
}

export function validateOverclock(value, where) {
  if (typeof value === 'boolean') return value
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'clockSpeeds') || Object.keys(value).length !== 1) {
    invalid(`${where} must be true, false or { clockSpeeds: { ... } }`)
  }

  const { clockSpeeds } = value
  if (!clockSpeeds || typeof clockSpeeds !== 'object' || Array.isArray(clockSpeeds) || !Object.keys(clockSpeeds).length) {
    invalid(`${where}.clockSpeeds must specify at least one frequency in MHz`)
  }
  for (const [name, mhz] of Object.entries(clockSpeeds)) {
    if (!clocks.includes(name) || !Number.isSafeInteger(mhz) || mhz <= 0) {
      invalid(`${where}.clockSpeeds.${name} must be a supported clock in whole MHz (${clocks.join(', ')})`)
    }
  }
  return clockSpeeds
}

function selectProfile(profile, request, origin, board) {
  const { defaults, tested, legacy, experimental = [] } = profile
  const clockSpeeds = request === true ? { ...(tested ?? legacy) } : { ...defaults, ...request }
  const options = [
    { status: 'stock', speeds: defaults },
    { status: 'tested', speeds: tested },
    { status: 'legacy', speeds: legacy },
    ...experimental.map(delta => ({ status: 'experimental', speeds: { ...defaults, ...delta } }))
  ].filter(option => option.speeds)

  // A valid frequency on each bus can still be an unsupported combination.
  for (const key of clocks) {
    const mhz = clockSpeeds[key]
    if (mhz === undefined && key !== 'cpu') continue
    if (!Number.isSafeInteger(mhz) || !options.some(({ speeds }) => speeds[key] === mhz)) {
      invalid(`${origin}: unsupported ${key} clock ${mhz} MHz for ${board}`)
    }
  }
  const match = options.find(({ speeds }) => clocks.every(key => speeds[key] === clockSpeeds[key]))
  if (!match) invalid(`${origin}: unsupported clock combination for ${board}. Set flash and psram together.`)
  return { clockSpeeds, status: match.status }
}

export function resolveOverclock(platform, board, profile, target, override, context) {
  const name = context?.boardName
  const alias = name ? loadBoardConfig(context.ctx)[name] ?? {} : {}
  const path = `gea.targets.${platform}`
  const layers = [
    [override.overclock, `${path}.boards.${board}.overclock`],
    [target.overclock, `${path}.overclock`],
    [alias.overclock, `boards.json.${name}.overclock`]
  ]
  // Explicit false overrides a faster profile inherited from a lower layer.
  const [value, origin] = layers.find(([setting]) => setting !== undefined) ?? [undefined, 'board defaults']
  if (value === undefined && platform !== 'rp2350') return
  const request = value === undefined ? false : validateOverclock(value, origin)
  if (!profile || (request === true && !profile.tested && !profile.legacy)) {
    if (request === false) return
    invalid(`${origin}: no tested overclock profile for ${board}`)
  }

  const { clockSpeeds, status } = selectProfile(profile, request, origin, board)
  if (platform === 'esp32') {
    const legacy = [target, override, alias].some(layer => layer.flashFreq !== undefined || layer.psram !== undefined)
    const modeConflict = alias.flashMode && profile.flashMode && alias.flashMode.toLowerCase() !== profile.flashMode
    if (legacy || modeConflict) invalid(`${origin} conflicts with legacy flashFreq, psram or flashMode settings`)
  }

  const plan = { origin, enabled: status !== 'stock', clockSpeeds, status }
  const mv = profile.regulatorMillivolts?.[clockSpeeds.cpu]
  if (platform === 'rp2350' && plan.enabled && mv !== 1200) {
    invalid(`${origin}: missing or unsupported RP2350 regulator setting`)
  }
  if (mv) plan.regulatorMillivolts = mv
  if (profile.flashMode) plan.flashMode = profile.flashMode
  return plan
}
