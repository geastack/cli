import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { ExitCode, fail } from '../errors.mjs'
import { loadPartitions, partitionByName, readFlashPlan } from './partitions.mjs'

// `gea build --release-image`: the firmware a person flashes onto a board
// they own, from a web page or with esptool. The build differs from a
// development build in what it leaves out (see prepareEsp32Build); this file
// turns its output into one merged image that starts at flash offset 0, the
// parts it was merged from, and a manifest that names and checksums them.
//
// `gea build --merged-image` writes the same files for the ordinary
// development build, with none of the release constraints, and marks its
// manifest `development: true`: it is for flashing a development board from
// a web flasher or with `esptool write-flash 0x0`, never for handing out.

export const RELEASE_MANIFEST_SCHEMA = 1

// An image is either a release (--release-image) or a development build
// (--merged-image), and both merge an app's build.
export function assertImageOptions({ releaseImage = false, mergedImage = false, app = null }) {
  if (releaseImage && mergedImage) {
    fail('--release-image and --merged-image both write a merged image: pick one (--release-image for a release, --merged-image for this development build).', ExitCode.usage)
  }
  if (releaseImage && !app) fail('--release-image builds an app: pass --app <id> or run inside the app folder.', ExitCode.usage)
  if (mergedImage && !app) fail('--merged-image builds an app: pass --app <id> or run inside the app folder.', ExitCode.usage)
}

// <project>/.gea/build/release/<board target>/<app id>/ for a release,
// <project>/.gea/build/merged/<board target>/<app id>/ for a development
// image, unless --output names another directory.
export function releaseImageDir(ctx, selection, app, output = '', { development = false } = {}) {
  if (output === true) fail(`--output needs a directory with ${development ? '--merged-image' : '--release-image'}, e.g. --output dist/firmware`, ExitCode.usage)
  if (output) return path.resolve(ctx.cwd, String(output))
  return path.join(ctx.buildRoot, development ? 'merged' : 'release', selection.target, app.id)
}

// Virtual eFuses live in flash and protect nothing: an image built with them
// must never be handed out, whatever else it is configured for.
export function assertReleaseSdkconfig(sdkconfigFile) {
  if (!existsSync(sdkconfigFile)) fail(`The release build has no sdkconfig at ${sdkconfigFile}.`, ExitCode.buildFailed)
  const text = readFileSync(sdkconfigFile, 'utf8')
  if (/^CONFIG_EFUSE_VIRTUAL=y\s*$/m.test(text)) {
    fail('A release image cannot use virtual eFuses (CONFIG_EFUSE_VIRTUAL=y in the sdkconfig). Remove the development eFuse settings from the release configuration.', ExitCode.usage)
  }
}

function hexOffset(value) {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value), String(value).toLowerCase().startsWith('0x') ? 16 : 10)
  if (!Number.isInteger(number) || number < 0) throw new Error(`Unrecognised flash offset '${value}'.`)
  return number
}

const PART_NAMES = { otadata: 'ota-data' }

// What IDF would write for `idf.py flash`, in offset order: flasher_args.json's
// files (named by its per-image entries), then the app's data partition
// payloads that are not among them.
export function releaseParts(binaryDir, selection) {
  const file = path.join(binaryDir, 'flasher_args.json')
  if (!existsSync(file)) fail(`The build left no ${file}; cannot assemble a release image.`, ExitCode.buildFailed)
  const args = JSON.parse(readFileSync(file, 'utf8'))
  const named = new Map()
  for (const [name, entry] of Object.entries(args)) {
    if (entry && typeof entry === 'object' && typeof entry.file === 'string' && entry.offset !== undefined) {
      named.set(`${hexOffset(entry.offset)}:${entry.file}`, PART_NAMES[name] || name)
    }
  }
  const parts = []
  for (const [offset, relative] of Object.entries(args.flash_files || {})) {
    const at = hexOffset(offset)
    const name = named.get(`${at}:${relative}`) || path.basename(relative, path.extname(relative))
    parts.push({ name, offset: at, source: path.resolve(binaryDir, relative) })
  }
  const payloads = readFlashPlan(binaryDir).payloads
  if (payloads.length) {
    const partitions = loadPartitions(selection.targetDir, binaryDir)
    for (const payload of payloads) {
      const at = hexOffset(partitionByName(partitions, payload.name).offset)
      if (!parts.some((part) => part.offset === at)) parts.push({ name: payload.name, offset: at, source: payload.file })
    }
  }
  parts.sort((a, b) => a.offset - b.offset)
  for (const part of parts) if (!existsSync(part.source)) fail(`Release part '${part.name}' is missing: ${part.source}`, ExitCode.buildFailed)
  const settings = args.flash_settings || {}
  return {
    parts,
    chip: args.extra_esptool_args?.chip || selection.esptoolChip || selection.idfTarget || 'esp32s3',
    flash: { mode: settings.flash_mode || 'dio', frequency: settings.flash_freq || '80m', size: settings.flash_size || selection.flashSize || '' }
  }
}

function describe(file) {
  const bytes = readFileSync(file)
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

// The fixed manifest: field order and names are a contract with whatever
// flashes the image (a web flasher reads it before writing anything). A
// development image adds `development: true` after `board`; a release
// manifest has no `development` field.
export function releaseManifest({ app, board, chip, flash, image, parts, development = false }) {
  return {
    schema: RELEASE_MANIFEST_SCHEMA,
    app: app.id,
    version: app.version,
    chip,
    board,
    ...(development ? { development: true } : {}),
    flash: { mode: flash.mode, frequency: flash.frequency, size: flash.size },
    image: { file: image.file, offset: 0, size: image.size, sha256: image.sha256 },
    parts: parts.map((part) => ({ name: part.name, file: part.file, offset: part.offset, size: part.size, sha256: part.sha256 }))
  }
}

// esptool merge-bin writes the parts at their offsets into one file that ends
// with the last part: it is not padded to the flash size, so a 32 MB board's
// image stays a few megabytes.
export function mergeBinArgs({ chip, flash, output, parts }) {
  return ['--chip', chip, 'merge-bin', '--output', output, '--flash-mode', flash.mode, '--flash-freq', flash.frequency, '--flash-size', flash.size,
    ...parts.flatMap((part) => [`0x${part.offset.toString(16)}`, part.source])]
}

// Drops the files an earlier release in this directory wrote, as its
// manifest names them, so no stale image ships beside the new one. Nothing
// else is touched: --output may name a directory that holds other files.
function removePreviousRelease(dir) {
  const manifestFile = path.join(dir, 'manifest.json')
  if (!existsSync(manifestFile)) return
  let previous
  try {
    previous = JSON.parse(readFileSync(manifestFile, 'utf8'))
  } catch {
    fail(`${manifestFile} is not a release manifest; move it away or pick another --output directory.`, ExitCode.usage)
  }
  const files = [previous?.image?.file, ...(Array.isArray(previous?.parts) ? previous.parts.map((part) => part?.file) : [])]
  for (const file of files) {
    // Only plain names: a manifest never points outside its own directory.
    if (typeof file === 'string' && file === path.basename(file) && file.endsWith('.bin')) rmSync(path.join(dir, file), { force: true })
  }
  rmSync(manifestFile)
}

export async function writeReleaseImage({ ctx, selection, app, binaryDir, output = '', runEsptool, dryRun = false, stdout = console.log, development = false }) {
  const dir = releaseImageDir(ctx, selection, app, output, { development })
  const { parts, chip, flash } = releaseParts(binaryDir, selection)
  const imageFile = `${app.id}-${app.version}.bin`
  const imagePath = path.join(dir, imageFile)
  if (dryRun) {
    stdout(`[dry-run] esptool ${mergeBinArgs({ chip, flash, output: imagePath, parts }).join(' ')}`)
    return { dir, manifest: null }
  }
  mkdirSync(dir, { recursive: true })
  removePreviousRelease(dir)
  await runEsptool(mergeBinArgs({ chip, flash, output: imagePath, parts }))
  if (!existsSync(imagePath)) fail(`esptool merge-bin produced no ${imagePath}.`, ExitCode.buildFailed)
  const described = parts.map((part) => {
    const file = `${part.name}.bin`
    copyFileSync(part.source, path.join(dir, file))
    return { ...part, file, ...describe(part.source) }
  })
  const manifest = releaseManifest({ app, board: selection.target, chip, flash, image: { file: imageFile, ...describe(imagePath) }, parts: described, development })
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  stdout(`${development ? 'Development image' : 'Release image'}: ${path.relative(ctx.cwd, imagePath) || imagePath} (${manifest.image.size} bytes, write at 0x0)`)
  return { dir, manifest }
}
