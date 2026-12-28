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
  const match = /^([\d.]+)(px|vw|vh)$/.exec(value)
  if (!match || !Number.isFinite(Number(match[1]))) throw new Error('Unsupported InkApp length: ' + value)
  return Number(match[1]) * { px: 1, vw: width / 100, vh: height / 100 }[match[2]]
}

function rulesFor(styles) {
  const rules = []
  const fonts = new Map()
  function collect(parent) {
    for (const rule of parent.nodes) {
      if (rule.type === 'comment') continue
      if (rule.type === 'atrule' && rule.name === 'media') {
        if (rule.params === '(monochrome)') collect(rule)
        else {
          const mq = /^\((min|max)-width:\s*(\d+)px\)$/.exec(rule.params)
          if (!mq) throw rule.error('Unsupported InkApp media query')
          if (mq[1] === 'min' ? width >= +mq[2] : width <= +mq[2]) collect(rule)
        }
        continue
      }
      if (rule.type === 'atrule' && rule.name === 'font-face') {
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
