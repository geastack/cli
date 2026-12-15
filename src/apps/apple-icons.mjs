import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { ICON_SIZES } from './openai-icons.mjs'

export const IOS_APP_ICON_IMAGES = [
  { idiom: 'iphone', size: '20x20', scale: '2x', pixels: 40, filename: 'AppIcon-20@2x.png' },
  { idiom: 'iphone', size: '20x20', scale: '3x', pixels: 60, filename: 'AppIcon-20@3x.png' },
  { idiom: 'iphone', size: '29x29', scale: '2x', pixels: 58, filename: 'AppIcon-29@2x.png' },
  { idiom: 'iphone', size: '29x29', scale: '3x', pixels: 87, filename: 'AppIcon-29@3x.png' },
  { idiom: 'iphone', size: '40x40', scale: '2x', pixels: 80, filename: 'AppIcon-40@2x.png' },
  { idiom: 'iphone', size: '40x40', scale: '3x', pixels: 120, filename: 'AppIcon-40@3x.png' },
  { idiom: 'iphone', size: '60x60', scale: '2x', pixels: 120, filename: 'AppIcon-60@2x.png' },
  { idiom: 'iphone', size: '60x60', scale: '3x', pixels: 180, filename: 'AppIcon-60@3x.png' },
  { idiom: 'ipad', size: '20x20', scale: '1x', pixels: 20, filename: 'AppIcon-iPad-20.png' },
  { idiom: 'ipad', size: '20x20', scale: '2x', pixels: 40, filename: 'AppIcon-iPad-20@2x.png' },
  { idiom: 'ipad', size: '29x29', scale: '1x', pixels: 29, filename: 'AppIcon-iPad-29.png' },
  { idiom: 'ipad', size: '29x29', scale: '2x', pixels: 58, filename: 'AppIcon-iPad-29@2x.png' },
  { idiom: 'ipad', size: '40x40', scale: '1x', pixels: 40, filename: 'AppIcon-iPad-40.png' },
  { idiom: 'ipad', size: '40x40', scale: '2x', pixels: 80, filename: 'AppIcon-iPad-40@2x.png' },
  { idiom: 'ipad', size: '76x76', scale: '1x', pixels: 76, filename: 'AppIcon-iPad-76.png' },
  { idiom: 'ipad', size: '76x76', scale: '2x', pixels: 152, filename: 'AppIcon-iPad-76@2x.png' },
  { idiom: 'ipad', size: '83.5x83.5', scale: '2x', pixels: 167, filename: 'AppIcon-iPad-83.5@2x.png' },
  { idiom: 'ios-marketing', size: '1024x1024', scale: '1x', pixels: 1024, filename: 'AppIcon-1024.png' },
]

// watchOS takes one 1024x1024 image and Xcode derives every watch size from it.
export const WATCHOS_APP_ICON_IMAGES = [
  { idiom: 'universal', platform: 'watchos', size: '1024x1024', pixels: 1024, filename: 'AppIcon-1024.png' },
]

export const MACOS_ICONSET_IMAGES = [
  { filename: 'icon_16x16.png', pixels: 16 },
  { filename: 'icon_16x16@2x.png', pixels: 32 },
  { filename: 'icon_32x32.png', pixels: 32 },
  { filename: 'icon_32x32@2x.png', pixels: 64 },
  { filename: 'icon_128x128.png', pixels: 128 },
  { filename: 'icon_128x128@2x.png', pixels: 256 },
  { filename: 'icon_256x256.png', pixels: 256 },
  { filename: 'icon_256x256@2x.png', pixels: 512 },
  { filename: 'icon_512x512.png', pixels: 512 },
  { filename: 'icon_512x512@2x.png', pixels: 1024 },
]

export const MACOS_ICNS_CHUNKS = [
  { type: 'icp4', filename: 'icon_16x16.png' },
  { type: 'icp5', filename: 'icon_32x32.png' },
  { type: 'icp6', filename: 'icon_32x32@2x.png' },
  { type: 'ic07', filename: 'icon_128x128.png' },
  { type: 'ic08', filename: 'icon_256x256.png' },
  { type: 'ic09', filename: 'icon_512x512.png' },
  { type: 'ic10', filename: 'icon_512x512@2x.png' },
]

export function appleIconConfig() {
  return Object.fromEntries(ICON_SIZES.map((size) => [String(size), `icons/icon-${size}.png`]))
}

export function resolveAppleIconSourcePath(repoRoot, app) {
  const sourcePath = path.resolve(repoRoot, app.root, 'icons', 'icon-source.png')
  if (existsSync(sourcePath)) return sourcePath

  for (const size of ['1024', '512', '256', '128', '64', '32']) {
    const iconPath = app.icons?.[size]
    if (!iconPath) continue
    const resolved = path.resolve(repoRoot, app.root, iconPath)
    if (existsSync(resolved)) return resolved
  }

  // A new app (the starters ship no icon) still builds: it gets the CLI's
  // default icon until it adds icons/icon-source.png.
  if (existsSync(DEFAULT_ICON_SOURCE)) {
    console.warn(`${app.id} has no icon (${path.relative(repoRoot, sourcePath)}); using the default GeaStack icon`)
    return DEFAULT_ICON_SOURCE
  }
  throw new Error(`Missing Apple icon source for ${app.id}: expected ${sourcePath} or a declared package icon`)
}

export const DEFAULT_ICON_SOURCE = fileURLToPath(new URL('../../starters/icons/default-icon.png', import.meta.url))

function resizePng(sourcePath, outputPath, pixels) {
  mkdirSync(path.dirname(outputPath), { recursive: true })
  const result = spawnSync('sips', ['-s', 'format', 'png', '-z', String(pixels), String(pixels), sourcePath, '--out', outputPath], {
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    const detail = result.stderr || result.stdout || result.error?.message || `exit ${result.status}`
    throw new Error(`Failed to resize icon ${sourcePath} to ${pixels}x${pixels}: ${detail.trim()}`)
  }
}

export function writeIosAppIconContents(appIconSetDir) {
  const contents = {
    images: IOS_APP_ICON_IMAGES.map(({ idiom, size, scale, filename }) => ({
      idiom,
      size,
      scale,
      filename,
    })),
    info: {
      author: 'xcode',
      version: 1,
    },
  }
  writeFileSync(path.join(appIconSetDir, 'Contents.json'), `${JSON.stringify(contents, null, 2)}\n`)
}

export function prepareIosAppIconAssets({ repoRoot, app, assetsDir }) {
  if (!repoRoot) throw new Error('prepareIosAppIconAssets requires repoRoot')
  if (!app) throw new Error('prepareIosAppIconAssets requires app')
  if (!assetsDir) throw new Error('prepareIosAppIconAssets requires assetsDir')

  const sourcePath = resolveAppleIconSourcePath(repoRoot, app)
  const appIconSetDir = path.join(assetsDir, 'AppIcon.appiconset')
  rmSync(appIconSetDir, { recursive: true, force: true })
  mkdirSync(appIconSetDir, { recursive: true })

  for (const image of IOS_APP_ICON_IMAGES) {
    resizePng(sourcePath, path.join(appIconSetDir, image.filename), image.pixels)
  }
  writeIosAppIconContents(appIconSetDir)
  return appIconSetDir
}

export function writeWatchosAppIconContents(appIconSetDir) {
  const contents = {
    images: WATCHOS_APP_ICON_IMAGES.map(({ idiom, platform, size, filename }) => ({ idiom, platform, size, filename })),
    info: {
      author: 'xcode',
      version: 1,
    },
  }
  writeFileSync(path.join(appIconSetDir, 'Contents.json'), `${JSON.stringify(contents, null, 2)}\n`)
}

export function prepareWatchosAppIconAssets({ repoRoot, app, assetsDir }) {
  if (!repoRoot) throw new Error('prepareWatchosAppIconAssets requires repoRoot')
  if (!app) throw new Error('prepareWatchosAppIconAssets requires app')
  if (!assetsDir) throw new Error('prepareWatchosAppIconAssets requires assetsDir')

  const sourcePath = resolveAppleIconSourcePath(repoRoot, app)
  const appIconSetDir = path.join(assetsDir, 'AppIcon.appiconset')
  rmSync(appIconSetDir, { recursive: true, force: true })
  mkdirSync(appIconSetDir, { recursive: true })

  for (const image of WATCHOS_APP_ICON_IMAGES) {
    resizePng(sourcePath, path.join(appIconSetDir, image.filename), image.pixels)
  }
  writeWatchosAppIconContents(appIconSetDir)
  return appIconSetDir
}

// tvOS wants a brand-asset bundle, not an AppIcon set: a layered icon (two to
// five image layers, which the Home screen moves apart as the focus tilts) at
// the Home screen's 400x240 points and the App Store's 1280x768 pixels, and
// the top shelf pictures shown when the app sits in the top row.
const TVOS_BRAND_ASSETS_NAME = 'App Icon & Top Shelf Image'
const TVOS_ICON_STACKS = [
  { filename: 'App Icon.imagestack', size: '400x240', scales: [1, 2] },
  { filename: 'App Icon - App Store.imagestack', size: '1280x768', scales: [1] },
]
const TVOS_TOP_SHELF_IMAGES = [
  { filename: 'Top Shelf Image.imageset', role: 'top-shelf-image', size: '1920x720', art: 'top-shelf.png' },
  { filename: 'Top Shelf Image Wide.imageset', role: 'top-shelf-image-wide', size: '2320x720', art: 'top-shelf-wide.png' },
]
// A 1x1 transparent PNG, scaled up for the front layer of a flat icon.
const TRANSPARENT_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='

const XCODE_INFO = { author: 'xcode', version: 1 }

function writeContents(dir, contents) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'Contents.json'), `${JSON.stringify({ ...contents, info: XCODE_INFO }, null, 2)}\n`)
}

function sips(args, what) {
  const result = spawnSync('sips', args, { encoding: 'utf8' })
  if (result.status !== 0) {
    const detail = result.stderr || result.stdout || result.error?.message || `exit ${result.status}`
    throw new Error(`Failed to ${what}: ${detail.trim()}`)
  }
}

// The pixel size of an image, or null when sips cannot read it.
function imageSize(sourcePath) {
  const result = spawnSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', sourcePath], { encoding: 'utf8' })
  const width = Number(/pixelWidth: (\d+)/.exec(result.stdout || '')?.[1] || 0)
  const height = Number(/pixelHeight: (\d+)/.exec(result.stdout || '')?.[1] || 0)
  return width && height ? { width, height } : null
}

// Scales `sourcePath` to fit inside width x height, keeping its proportions,
// and centres it on a picture of that size filled with `color` (RRGGBB). An
// image wider than the picture is scaled to its width, so nothing is cut off.
function fitPng(sourcePath, outputPath, width, height, color) {
  mkdirSync(path.dirname(outputPath), { recursive: true })
  const size = imageSize(sourcePath)
  const wide = size && size.width * height > size.height * width
  const resample = wide ? ['--resampleWidth', String(width)] : ['--resampleHeight', String(height)]
  sips(['-s', 'format', 'png', ...resample, sourcePath, '--out', outputPath], `scale ${sourcePath}`)
  sips(['--padToHeightWidth', String(height), String(width), '--padColor', color, outputPath, '--out', outputPath], `pad ${sourcePath}`)
}

// Warns when art drawn for a width x height slot has another shape: it is
// stretched to fit, so it would look squashed.
function warnIfMisshapen(appId, sourcePath, width, height) {
  const size = imageSize(sourcePath)
  if (!size || Math.abs(size.width / size.height - width / height) <= 0.01 * (width / height)) return
  console.warn(`${appId}: ${sourcePath} is ${size.width}x${size.height}, not the ${width}x${height} shape; it will be stretched to fit`)
}

// Scales `sourcePath` to exactly width x height (art drawn for the shape).
function stretchPng(sourcePath, outputPath, width, height) {
  mkdirSync(path.dirname(outputPath), { recursive: true })
  sips(['-s', 'format', 'png', '-z', String(height), String(width), sourcePath, '--out', outputPath], `resize ${sourcePath}`)
}

function transparentPng(outputPath, width, height) {
  mkdirSync(path.dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, Buffer.from(TRANSPARENT_PNG, 'base64'))
  stretchPng(outputPath, outputPath, width, height)
}

// The colour near the icon's top-left corner as RRGGBB, the backdrop a square
// icon is centred on; black when it cannot be read or is transparent. Read 4%
// inside the edge, past a hairline border or a slightly rounded corner.
function iconCornerColor(sourcePath, workDir) {
  const bmp = path.join(workDir, 'corner.bmp')
  mkdirSync(workDir, { recursive: true })
  const size = spawnSync('sips', ['-g', 'pixelWidth', sourcePath], { encoding: 'utf8' })
  const width = Number(/pixelWidth: (\d+)/.exec(size.stdout || '')?.[1] || 0)
  const inset = String(Math.round(width * 0.04))
  const result = spawnSync('sips', ['-c', '1', '1', '--cropOffset', inset, inset, '-s', 'format', 'bmp', sourcePath, '--out', bmp], { encoding: 'utf8' })
  try {
    if (result.status !== 0) return '000000'
    const data = readFileSync(bmp)
    const offset = data.readUInt32LE(10)
    const bits = data.readUInt16LE(28)
    if (bits === 32 && data[offset + 3] === 0) return '000000'
    return [data[offset + 2], data[offset + 1], data[offset]].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return '000000'
  } finally {
    rmSync(bmp, { force: true })
  }
}

// The art an app drew for tvOS itself, in <app>/icons/tvos/: front.png,
// middle.png and back.png (at least front and back, at 1280x768 or the same
// 5:3 shape), top-shelf.png (1920x720) and top-shelf-wide.png (2320x720).
// Each piece it leaves out is made from the square icon.
export function tvosIconArt(repoRoot, app) {
  const dir = path.resolve(repoRoot, app.root, 'icons', 'tvos')
  const file = (name) => {
    const candidate = path.join(dir, name)
    return existsSync(candidate) ? candidate : ''
  }
  const layers = ['front', 'middle', 'back'].map((name) => ({ name, path: file(`${name}.png`) })).filter((layer) => layer.path)
  return {
    layers: file('front.png') && file('back.png') ? layers : [],
    topShelf: Object.fromEntries(TVOS_TOP_SHELF_IMAGES.map((image) => [image.art, file(image.art)])),
  }
}

// Whether any tvOS piece is made from the square icon: the flat icon when the
// app drew no layers, or a top shelf picture it did not draw.
export function tvosNeedsSquareIcon(art) {
  return !art.layers.length || TVOS_TOP_SHELF_IMAGES.some((shelf) => !art.topShelf[shelf.art])
}

export function prepareTvosAppIconAssets({ repoRoot, app, assetsDir }) {
  if (!repoRoot) throw new Error('prepareTvosAppIconAssets requires repoRoot')
  if (!app) throw new Error('prepareTvosAppIconAssets requires app')
  if (!assetsDir) throw new Error('prepareTvosAppIconAssets requires assetsDir')

  const art = tvosIconArt(repoRoot, app)
  const brandDir = path.join(assetsDir, `${TVOS_BRAND_ASSETS_NAME}.brandassets`)
  rmSync(brandDir, { recursive: true, force: true })
  // The square icon and its corner colour, only when a piece is made from it.
  const sourcePath = tvosNeedsSquareIcon(art) ? resolveAppleIconSourcePath(repoRoot, app) : ''
  const color = sourcePath ? iconCornerColor(sourcePath, brandDir) : '000000'
  for (const layer of art.layers) warnIfMisshapen(app.id, layer.path, 1280, 768)
  for (const shelf of TVOS_TOP_SHELF_IMAGES) {
    const drawn = art.topShelf[shelf.art]
    if (drawn) warnIfMisshapen(app.id, drawn, ...shelf.size.split('x').map(Number))
  }

  // Without drawn layers the icon is flat: the square icon centred on its own
  // corner colour at the back, and a transparent layer in front, since tvOS
  // takes no icon of fewer than two layers.
  const layers = art.layers.length
    ? art.layers.map((layer) => ({ name: layer.name, draw: (out, w, h) => stretchPng(layer.path, out, w, h) }))
    : [
        { name: 'front', draw: transparentPng },
        { name: 'back', draw: (out, w, h) => fitPng(sourcePath, out, w, h, color) },
      ]
  const layerFolder = (name) => `${name[0].toUpperCase()}${name.slice(1)}.imagestacklayer`

  for (const stack of TVOS_ICON_STACKS) {
    const stackDir = path.join(brandDir, stack.filename)
    const [width, height] = stack.size.split('x').map(Number)
    writeContents(stackDir, { layers: layers.map((layer) => ({ filename: layerFolder(layer.name) })) })
    for (const layer of layers) {
      const layerDir = path.join(stackDir, layerFolder(layer.name))
      writeContents(layerDir, {})
      const imageSetDir = path.join(layerDir, 'Content.imageset')
      const images = stack.scales.map((scale) => {
        const filename = `${layer.name}@${scale}x.png`
        layer.draw(path.join(imageSetDir, filename), width * scale, height * scale)
        return { idiom: 'tv', filename, scale: `${scale}x` }
      })
      writeContents(imageSetDir, { images })
    }
  }

  for (const shelf of TVOS_TOP_SHELF_IMAGES) {
    const imageSetDir = path.join(brandDir, shelf.filename)
    const [width, height] = shelf.size.split('x').map(Number)
    const images = [1, 2].map((scale) => {
      const filename = `${shelf.art.replace('.png', '')}@${scale}x.png`
      const out = path.join(imageSetDir, filename)
      const drawn = art.topShelf[shelf.art]
      if (drawn) stretchPng(drawn, out, width * scale, height * scale)
      else fitPng(sourcePath, out, width * scale, height * scale, color)
      return { idiom: 'tv', filename, scale: `${scale}x` }
    })
    writeContents(imageSetDir, { images })
  }

  writeContents(brandDir, {
    assets: [
      ...TVOS_ICON_STACKS.map((stack) => ({ filename: stack.filename, idiom: 'tv', role: 'primary-app-icon', size: stack.size })),
      ...TVOS_TOP_SHELF_IMAGES.map((shelf) => ({ filename: shelf.filename, idiom: 'tv', role: shelf.role, size: shelf.size })),
    ],
  })
  return brandDir
}

export function writeIcnsFromIconset({ iconsetDir, icnsPath }) {
  const chunks = MACOS_ICNS_CHUNKS.map(({ type, filename }) => {
    const data = readFileSync(path.join(iconsetDir, filename))
    const header = Buffer.alloc(8)
    header.write(type, 0, 'ascii')
    header.writeUInt32BE(data.length + 8, 4)
    return Buffer.concat([header, data])
  })
  const length = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const header = Buffer.alloc(8)
  header.write('icns', 0, 'ascii')
  header.writeUInt32BE(length, 4)
  writeFileSync(icnsPath, Buffer.concat([header, ...chunks], length))
}

export function prepareMacosAppIcon({ repoRoot, app, buildDir, resourcesDir }) {
  if (!repoRoot) throw new Error('prepareMacosAppIcon requires repoRoot')
  if (!app) throw new Error('prepareMacosAppIcon requires app')
  if (!buildDir) throw new Error('prepareMacosAppIcon requires buildDir')
  if (!resourcesDir) throw new Error('prepareMacosAppIcon requires resourcesDir')

  const sourcePath = resolveAppleIconSourcePath(repoRoot, app)
  const iconsetDir = path.join(buildDir, 'AppIcon.iconset')
  const icnsPath = path.join(resourcesDir, 'AppIcon.icns')
  rmSync(iconsetDir, { recursive: true, force: true })
  mkdirSync(iconsetDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })

  for (const image of MACOS_ICONSET_IMAGES) {
    resizePng(sourcePath, path.join(iconsetDir, image.filename), image.pixels)
  }

  writeIcnsFromIconset({ iconsetDir, icnsPath })
  return icnsPath
}
