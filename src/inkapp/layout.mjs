import postcss from 'postcss'
import yoga from 'yoga-layout'

// The XTOS Licorice X4 Pro portrait drawing surface, in physical pixels.
const width = 480
const height = 800

function pixels(value) {
  const clamp = /^clamp\(([^,]+),([^,]+),([^,]+)\)$/.exec(value)
  if (clamp) {
    const [min, ideal, max] = clamp.slice(1).map((s) => pixels(s.trim()))
    return Math.max(min, Math.min(ideal, max))
  }
  if (value === '0') return 0
  const match = /^(-?[\d.]+)(px|vw|vh)$/.exec(value)
  if (!match || !Number.isFinite(Number(match[1]))) throw new Error('Unsupported InkApp length: ' + value)
  return Number(match[1]) * { px: 1, vw: width / 100, vh: height / 100 }[match[2]]
}

function mediaMatches(rule) {
  if (rule.params === '(monochrome)') return true
  const dimension = /^\((min|max)-(width|height):\s*(\d+(?:\.\d+)?)px\)$/.exec(rule.params)
  if (dimension) {
    const size = dimension[2] === 'width' ? width : height
    return dimension[1] === 'min' ? size >= +dimension[3] : size <= +dimension[3]
  }
  const ratio = /^\((min|max)-aspect-ratio:\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\)$/.exec(rule.params)
  if (!ratio || !Number(ratio[3])) throw rule.error('Unsupported InkApp media query')
  const threshold = Number(ratio[2]) / Number(ratio[3])
  return ratio[1] === 'min' ? width / height >= threshold : width / height <= threshold
}

function rulesFor(styles, includeFonts = true) {
  const rules = []
  const fonts = new Map()
  function collect(parent) {
    for (const rule of parent.nodes) {
      if (rule.type === 'comment') continue
      if (rule.type === 'atrule' && rule.name === 'media') {
        if (mediaMatches(rule)) collect(rule)
        continue
      }
      if (rule.type === 'atrule' && rule.name === 'font-face') {
        if (!includeFonts) continue
        const family = rule.nodes.find((n) => n.prop === 'font-family')?.value
        const url = /^url\(['"]?([^'")]+)['"]?\)$/.exec(rule.nodes.find((n) => n.prop === 'src')?.value)
        const data = url && /^data:[^,]+;base64,(.+)$/.exec(url[1])
        if (!family || !data) throw rule.error('InkApp needs an inline font')
        fonts.set(family, Buffer.from(data[1], 'base64'))
        continue
      }
      if (rule.type !== 'rule' || rule.selectors.some((s) => !/^\.[\w-]+$/.test(s)))
        throw rule.error('InkApp needs simple class selectors')
      const style = {}
      for (const decl of rule.nodes) {
        if (decl.type === 'comment') continue
        if (decl.type !== 'decl' || decl.important) throw decl.error('Unsupported InkApp declaration')
        style[decl.prop] = decl.value
      }
      rules.push({ names: rule.selectors.map((s) => s.slice(1)), style })
    }
  }
  for (const css of styles) collect(postcss.parse(css))
  return { rules, fonts }
}

function ink(value) {
  if (/^(white|#fff|#ffffff)$/i.test(value)) return 0
  if (/^(black|#000|#000000)$/i.test(value)) return 15
  throw new Error('InkApp expects black or white in @media (monochrome), got ' + value)
}

export function gray(value) {
  if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return ink(value)
  const hex = value.length === 4 ? value.slice(1).replace(/./g, '$&$&') : value.slice(1)
  const [r, g, b] = hex.match(/../g).map((part) => parseInt(part, 16))
  return Math.round(15 - (299 * r + 587 * g + 114 * b) / 17000)
}

// Resolve device media queries and units once. Keep the cascade in source
// order because the active class set of a mounted component can change.
export function sceneStyles(styles) {
  const { rules } = rulesFor(styles, false)
  return rules.map(({ names, style }) => {
    const result = {}
    for (const [prop, value] of Object.entries(style)) {
      const key = prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      if (prop === 'font-family') continue // Dynamic labels use device fonts.
      if (sceneLengths.has(key)) {
        const viewport = /^(-?[\d.]+)(vw|vh)$/.exec(value)
        result[key] = viewport ? {unit:viewport[2], scale:Number(viewport[1])/100} : pixels(value)
      }
      else if (/^(color|background-color|border-color)$/.test(prop)) result[key] = gray(value)
      else if (prop === 'flex' && Number.isFinite(Number(value))) result.flex = Number(value)
      else if (prop === 'opacity' && Number(value) >= 0 && Number(value) <= 1) result[key] = Number(value)
      else if (prop === 'line-height' && Number.isFinite(Number(value))) result[key] = Number(value)
      else if (sceneValues[prop]?.includes(value)) result[key] = value
      else throw new Error(`Unsupported InkApp scene CSS: ${prop}: ${value}`)
    }
    return { names, style: result }
  })
}

const edges = ['left', 'top', 'right', 'bottom']
const sceneLengths = new Set([
  ...edges,
  ...edges.flatMap((side) => ['padding', 'margin'].map((name) => name + side[0].toUpperCase() + side.slice(1))),
  'margin',
  'padding',
  'width',
  'height',
  'gap',
  'borderWidth',
  'borderRadius',
  'fontSize'
])

const sceneValues = {
  display: ['block', 'flex', 'none'],
  position: ['static', 'relative', 'absolute'],
  overflow: ['visible', 'scroll'],
  'box-sizing': ['border-box'],
  'border-style': ['solid', 'none'],
  'flex-direction': ['row', 'column'],
  'align-items': ['center', 'flex-start', 'flex-end', 'stretch'],
  'justify-content': ['center', 'flex-start', 'flex-end', 'space-between', 'space-around', 'space-evenly'],
  'text-align': ['left', 'center', 'right']
}

export function layout(tree, styles) {
  const { rules, fonts } = rulesFor(styles)
  const nodes = []
  function build(box, inherited) {
    const style = { ...inherited }
    for (const rule of rules) if (rule.names.some((n) => box.classes.includes(n))) Object.assign(style, rule.style)
    const node = yoga.Node.create()
    nodes.push(node)
    const border = pixels(style['border-width'] ?? '0')
    const fontSize = pixels(style['font-size'] ?? '24px')
    const font = style['font-family']
    box.font = fonts.get(font)
    box.size = Math.round(fontSize)
    box.color = ink(style.color ?? 'black')
    box.radius = Math.round(pixels(style['border-radius'] ?? '0'))
    box.border = Math.round(border)
    box.stroke = ink(style['border-color'] ?? 'black')
    if (style['background-color']) box.fill = ink(style['background-color'])
    node.setFlexDirection(yoga.FLEX_DIRECTION_ROW)
    for (const [prop, value] of Object.entries(style)) {
      if (prop === 'width') node.setWidth(pixels(value))
      else if (prop === 'height') node.setHeight(pixels(value))
      else if (prop === 'padding') node.setPadding(yoga.EDGE_ALL, pixels(value))
      else if (prop === 'gap') node.setGap(yoga.GUTTER_ALL, pixels(value))
      else if (prop === 'border-width') node.setBorder(yoga.EDGE_ALL, border)
      else if (prop === 'flex-direction' && value === 'column') node.setFlexDirection(yoga.FLEX_DIRECTION_COLUMN)
      else if (prop === 'align-items' && value === 'center') node.setAlignItems(yoga.ALIGN_CENTER)
      else if (prop === 'justify-content' && value === 'center') node.setJustifyContent(yoga.JUSTIFY_CENTER)
      else if (
        [
          'font-size',
          'font-family',
          'line-height',
          'color',
          'border-radius',
          'border-color',
          'background-color'
        ].includes(prop)
      )
        continue
      else if (
        {
          display: 'flex',
          'flex-direction': 'row',
          'box-sizing': 'border-box',
          'border-style': 'solid',
          'text-align': 'center'
        }[prop] !== value
      )
        throw new Error(`Unsupported InkApp CSS: ${prop}: ${value}`)
    }
    if (box.label || box.text) {
      const line = Number(style['line-height'] ?? 1.2)
      if (!Number.isFinite(line)) throw new Error('InkApp requires numeric line-height')
      if (!style.height && box !== tree) node.setHeight(fontSize * line)
      if (!style.width && box !== tree) node.setWidthPercent(100)
    }
    box.children.forEach((child, i) =>
      node.insertChild(build(child, { color: style.color, 'font-family': font, 'font-size': style['font-size'] }), i)
    )
    return node
  }
  function position(box, node, left, top) {
    const frame = node.getComputedLayout()
    box.x = left + frame.left
    box.y = top + frame.top
    box.w = frame.width
    box.h = frame.height
    if (!(box.w > 0 && box.h > 0 && box.x >= 0 && box.y >= 0 && box.x + box.w <= width && box.y + box.h <= height))
      throw new Error('InkApp element outside display or empty: ' + box.classes.join(' '))
    box.children.forEach((child, i) => position(child, node.getChild(i), box.x, box.y))
  }
  try {
    const root = build(tree, { color: 'black', 'font-size': '24px' })
    root.calculateLayout(width, height, yoga.DIRECTION_LTR)
    position(tree, root, 0, 0)
  } finally {
    for (const node of nodes.reverse()) node.free()
  }
}
