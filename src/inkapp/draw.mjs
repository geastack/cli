import opentype from 'opentype.js'

// Pre-render display type at its CSS size. Store only ink runs and merge
// identical ones on adjacent rows, so a vertical stem costs a single rect.
async function raster(font, size, text) {
  const { default: sharp } = await import('sharp')
  const outline = font.getPath(text, 0, 0, size)
  const { x1, y1, x2, y2 } = outline.getBoundingBox()
  const w = Math.ceil(x2 - x1),
    h = Math.ceil(y2 - y1)
  if (w < 1 || h < 1 || w > 480 || h > 800) throw new Error('Invalid InkApp label size: ' + text)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g transform="translate(${-x1} ${-y1})">${outline.toSVG({ flipY: false })}</g></svg>`
  const pixels = await sharp(Buffer.from(svg)).extractChannel('alpha').raw().toBuffer()
  const runs = []
  let previous = new Map()
  for (let y = 0; y < h; y++) {
    const row = new Map()
    for (let x = 0; x < w;) {
      if (pixels[y * w + x] < 128) {
        x++
        continue
      }
      const start = x
      while (x < w && pixels[y * w + x] >= 128) x++
      const key = start + ':' + x
      let index = previous.get(key)
      if (index === undefined) {
        index = runs.length
        runs.push(start, y, x - start, 1)
      } else runs[index + 3]++
      row.set(key, index)
    }
    previous = row
  }
  return `{${w},${h},${runs.join(',')}}`
}

export async function renderLua({ tree, lua }, runtime) {
  const fonts = new Map(),
    glyphs = new Map(),
    draws = [],
    clicks = []
  async function visit(b) {
    const bounds = [b.x, b.y, b.w, b.h].join(',')
    if (b.click)
      clicks.unshift(`    if inside(e,${bounds}) then view[${JSON.stringify(b.click)}](view); return true end`)
    if (b.fill !== undefined || b.border) {
      draws.push(`box(g,${bounds},${b.radius},${b.fill ?? 'nil'},${b.border},${b.stroke})`)
    }
    if (b.label || b.text) {
      const center = [Math.round(b.x + b.w / 2), Math.round(b.y + b.h / 2)].join(',')
      let atlas = 'nil'
      if (b.font && (b.text || b.size > 32)) {
        if (!fonts.has(b.font)) fonts.set(b.font, opentype.parse(Uint8Array.from(b.font).buffer))
        const font = fonts.get(b.font)
        if (b.text) {
          const name = 'stamp' + glyphs.size
          glyphs.set(name, { name, data: await raster(font, b.size, b.text) })
          draws.push(`stamp(g,${center},${b.color},${name})`)
        } else {
          const key = [...fonts.keys()].indexOf(b.font) + ':' + b.size
          if (!glyphs.has(key)) {
            const entries = []
            for (const c of '-0123456789') entries.push(`["${c}"]=${await raster(font, b.size, c)}`)
            glyphs.set(key, { name: 'digits' + glyphs.size, data: '{' + entries.join(',\n') + '}' })
          }
          atlas = glyphs.get(key).name
        }
      }
      if (!b.text || !b.font) {
        const content = b.text
          ? JSON.stringify(b.text).replace(
              /\\u00([0-9a-f]{2})/g,
              (_, hex) => '\\' + parseInt(hex, 16).toString().padStart(3, '0')
            )
          : `view:${b.label}()`
        const font = b.size < 22 ? 'small' : b.size < 28 ? 'medium' : 'large'
        draws.push(`label(ctx,g,${center},${b.w},${b.color},displayText(${content}),"${font}",${atlas})`)
      }
    }
    for (const child of b.children) await visit(child)
  }
  await visit(tree)
  return `local factory = (function()
${lua}
end)()
local view
${runtime}
${[...glyphs.values()].map((g) => 'local ' + g.name + '=' + g.data).join('\n')}
function on_load(ctx)
  view = factory.create()
end
function on_draw(ctx,g)
  g:clear(0)
  ${draws.join('\n  ')}
end
local function dispatch(e)
  if isTap(e) then
${clicks.join('\n')}
  end
  ${
    tree.key
      ? `local key = keyPressed(e) and keys[e.key]
  if key then view[${JSON.stringify(tree.key)}](view,key[2] or key[1],key[1]); return true end`
      : ''
  }
  return false
end
function on_input(ctx,e)
  if not dispatch(e) then return false end
  ctx:invalidate()
  return true
end
function on_leave()
  view = nil
end
`
}
