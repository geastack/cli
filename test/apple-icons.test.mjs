import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_ICON_SOURCE,
  IOS_APP_ICON_IMAGES,
  MACOS_ICNS_CHUNKS,
  MACOS_ICONSET_IMAGES,
  WATCHOS_APP_ICON_IMAGES,
  appleIconConfig,
  prepareTvosAppIconAssets,
  resolveAppleIconSourcePath,
  tvosIconArt,
  tvosNeedsSquareIcon,
  writeIcnsFromIconset,
  writeIosAppIconContents,
  writeWatchosAppIconContents,
} from '../src/apps/apple-icons.mjs'

// The example apps were renamed from `examples/<app>` to `examples/apps/<app>`
// in the repo split, and `discoverGeaApps` followed: it now scans
// `<repoRoot>/apps` (`examplesDir = 'apps'`). This fixture still built the old
// `<root>/examples/<app>` shape, so discovery found nothing and the failure
// surfaced as a missing app rather than as the layout drift it was.
// This one was migrated only halfway: `app.root` below had been updated but
// the directory it points at had not, and the leading `../` made the resolver
// escape the mkdtemp root entirely (it looked under the shared system tmpdir).
// `app.root` is `path.relative(repoRoot, packageDir)`, so it is `apps/alpha`.
const root = mkdtempSync(join(tmpdir(), 'gea-apple-icons-'))
const appDir = join(root, 'apps', 'alpha')
mkdirSync(join(appDir, 'icons'), { recursive: true })
writeFileSync(join(appDir, 'icons', 'icon-source.png'), 'source')
writeFileSync(join(appDir, 'icons', 'icon-512.png'), 'fallback')

const app = {
  id: 'alpha',
  root: 'apps/alpha',
  icons: appleIconConfig(),
}

assert.equal(resolveAppleIconSourcePath(root, app), join(appDir, 'icons', 'icon-source.png'))

const withoutSource = {
  ...app,
  icons: {
    512: 'icons/icon-512.png',
  },
}
rmSync(join(appDir, 'icons', 'icon-source.png'))
assert.equal(resolveAppleIconSourcePath(root, withoutSource), join(appDir, 'icons', 'icon-512.png'))

assert.equal(IOS_APP_ICON_IMAGES.some((image) => image.idiom === 'ios-marketing' && image.pixels === 1024), true)
assert.equal(IOS_APP_ICON_IMAGES.some((image) => image.idiom === 'iphone' && image.size === '60x60' && image.scale === '3x' && image.pixels === 180), true)
assert.equal(MACOS_ICONSET_IMAGES.some((image) => image.filename === 'icon_512x512@2x.png' && image.pixels === 1024), true)
assert.deepEqual(MACOS_ICNS_CHUNKS.map((chunk) => chunk.type), ['icp4', 'icp5', 'icp6', 'ic07', 'ic08', 'ic09', 'ic10'])

const appIconSetDir = join(root, 'AppIcon.appiconset')
mkdirSync(appIconSetDir, { recursive: true })
writeIosAppIconContents(appIconSetDir)
const contents = JSON.parse(readFileSync(join(appIconSetDir, 'Contents.json'), 'utf8'))
assert.deepEqual(contents.info, { author: 'xcode', version: 1 })
assert.equal(contents.images.length, IOS_APP_ICON_IMAGES.length)
assert.equal(contents.images.every((image) => image.filename), true)
assert.equal(contents.images.some((image) => image.filename === 'AppIcon-1024.png'), true)

const iconsetDir = join(root, 'AppIcon.iconset')
mkdirSync(iconsetDir, { recursive: true })
for (const chunk of MACOS_ICNS_CHUNKS) {
  writeFileSync(join(iconsetDir, chunk.filename), Buffer.from(`png-${chunk.type}`))
}
const icnsPath = join(root, 'AppIcon.icns')
writeIcnsFromIconset({ iconsetDir, icnsPath })
const icns = readFileSync(icnsPath)
assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns')
assert.equal(icns.readUInt32BE(4), icns.length)
for (const chunk of MACOS_ICNS_CHUNKS) {
  assert.equal(icns.includes(Buffer.from(chunk.type, 'ascii')), true)
}

// watchOS takes the single-size catalog: one universal 1024px image for the
// watchos platform, which Xcode scales to every watch.
const watchIconSetDir = join(root, 'Watch.appiconset')
mkdirSync(watchIconSetDir, { recursive: true })
writeWatchosAppIconContents(watchIconSetDir)
const watchContents = JSON.parse(readFileSync(join(watchIconSetDir, 'Contents.json'), 'utf8'))
assert.deepEqual(watchContents.info, { author: 'xcode', version: 1 })
assert.deepEqual(watchContents.images, [{ idiom: 'universal', platform: 'watchos', size: '1024x1024', filename: 'AppIcon-1024.png' }])
assert.equal(WATCHOS_APP_ICON_IMAGES[0].pixels, 1024)

// Drawn tvOS layers count only as a front and a back, at least.
const tvArtDir = join(appDir, 'icons', 'tvos')
mkdirSync(tvArtDir, { recursive: true })
writeFileSync(join(tvArtDir, 'front.png'), 'front')
assert.deepEqual(tvosIconArt(root, app).layers, [])
writeFileSync(join(tvArtDir, 'back.png'), 'back')
assert.deepEqual(tvosIconArt(root, app).layers.map((layer) => layer.name), ['front', 'back'])
// The square icon is still needed for the top shelf pictures the app did not draw.
assert.equal(tvosNeedsSquareIcon(tvosIconArt(root, app)), true)
writeFileSync(join(tvArtDir, 'top-shelf.png'), 'shelf')
assert.equal(tvosNeedsSquareIcon(tvosIconArt(root, app)), true)
writeFileSync(join(tvArtDir, 'top-shelf-wide.png'), 'wide shelf')
assert.equal(tvosNeedsSquareIcon(tvosIconArt(root, app)), false)
rmSync(tvArtDir, { recursive: true })
assert.equal(tvosNeedsSquareIcon(tvosIconArt(root, app)), true)

// tvOS takes a brand-asset bundle: the layered icon at the Home screen's and
// the App Store's sizes and the two top shelf pictures. Drawn with sips, so on
// macOS only.
if (process.platform === 'darwin') {
  mkdirSync(join(appDir, 'icons'), { recursive: true })
  copyFileSync(DEFAULT_ICON_SOURCE, join(appDir, 'icons', 'icon-source.png'))
  const assetsDir = join(root, 'tv', 'Assets.xcassets')
  const brandDir = prepareTvosAppIconAssets({ repoRoot: root, app, assetsDir })
  assert.equal(brandDir, join(assetsDir, 'App Icon & Top Shelf Image.brandassets'))
  const brand = JSON.parse(readFileSync(join(brandDir, 'Contents.json'), 'utf8'))
  assert.deepEqual(
    brand.assets.map((asset) => [asset.role, asset.size]),
    [
      ['primary-app-icon', '400x240'],
      ['primary-app-icon', '1280x768'],
      ['top-shelf-image', '1920x720'],
      ['top-shelf-image-wide', '2320x720'],
    ],
  )
  for (const asset of brand.assets) assert.equal(existsSync(join(brandDir, asset.filename, 'Contents.json')), true)
  const homeIcon = join(brandDir, 'App Icon.imagestack')
  const stack = JSON.parse(readFileSync(join(homeIcon, 'Contents.json'), 'utf8'))
  assert.deepEqual(stack.layers, [{ filename: 'Front.imagestacklayer' }, { filename: 'Back.imagestacklayer' }])
  for (const layer of ['Front', 'Back']) {
    const png = readFileSync(join(homeIcon, `${layer}.imagestacklayer`, 'Content.imageset', `${layer.toLowerCase()}@2x.png`))
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [800, 480])
  }
  assert.equal(existsSync(join(brandDir, 'corner.bmp')), false)

  // An app that drew every piece needs no square icon, so it is not told it
  // has none; art of the wrong shape (square here) is stretched, with a warning.
  rmSync(join(appDir, 'icons'), { recursive: true })
  mkdirSync(tvArtDir, { recursive: true })
  for (const name of ['front', 'back', 'top-shelf', 'top-shelf-wide']) copyFileSync(DEFAULT_ICON_SOURCE, join(tvArtDir, `${name}.png`))
  const warnings = []
  const warn = console.warn
  console.warn = (message) => warnings.push(String(message))
  try {
    prepareTvosAppIconAssets({ repoRoot: root, app, assetsDir })
  } finally {
    console.warn = warn
  }
  assert.equal(warnings.some((message) => message.includes('has no icon')), false)
  assert.equal(warnings.filter((message) => message.includes('will be stretched')).length, 4)
  const drawnBack = readFileSync(join(homeIcon, 'Back.imagestacklayer', 'Content.imageset', 'back@2x.png'))
  assert.deepEqual([drawnBack.readUInt32BE(16), drawnBack.readUInt32BE(20)], [800, 480])
}
