import fs from 'node:fs'
import { sceneStyles, gray } from './layout.mjs'

class Lua {
  constructor(code) {
    this.code = code
  }
}

const reserved = new Set(
  'end in do local function return repeat until if then else elseif while for goto and or not break nil true false'.split(
    ' '
  )
)
function literal(value, quoted = false) {
  if (value instanceof Lua) return value.code
  if (Array.isArray(value)) return '{' + value.map((v) => literal(v)).join(',') + '}'
  if (value && typeof value === 'object') {
    const properties = Object.entries(value)
      .filter(([key, v]) => quoted || key !== 'children' || !Array.isArray(v) || v.length)
      .map(([k, v]) => {
        const key = !quoted && /^[a-zA-Z]\w*$/.test(k) && !reserved.has(k) ? k : '[' + literal(k) + ']'
        // Class names and attributes are application keys, even when they spell a private renderer field.
        return key + '=' + literal(v, k === 'variants' || k === 'attrs')
      })
    return '{' + properties.join(',') + '}'
  }
  return JSON.stringify(value).replace(
    /\\u00([0-9a-f]{2})/g,
    (_, hex) => '\\' + parseInt(hex, 16).toString().padStart(3, '0')
  )
}

// A row can be paged without binding its content when all class variants
// have identical geometry and text widths cannot affect line height.
// The renderer measures this inert template with the device's actual fonts.
function rowShape(node, rules, root = true) {
  if (node.mount || node.source || node.tag || (node.style && !(root && node.displayBinding))) return null
  const options = node.class ? node.options : [node.classes]
  if (!options?.length) return null
  const shapes = options.map((classes) => {
    const style = {}
    for (const rule of rules) {
      if (rule.names.some((name) => classes.includes(name))) Object.assign(style, rule.style)
    }
    for (const prop of ['color', 'backgroundColor', 'borderColor', 'opacity', 'borderRadius'])
      delete style[prop]
    if (root && node.displayBinding) delete style.display
    return JSON.stringify(style, Object.keys(style).sort().concat('unit', 'scale'))
  })
  if (!shapes.every((shape) => shape === shapes[0])) return null
  const children = node.children.map((child) => rowShape(child, rules, false))
  if (children.some((child) => !child)) return null
  const shape = { classes: options[0], ...(node.inline ? { inline: node.inline } : {}) }
  if (children.length) shape.children = children
  if (node.label || node.text != null) shape.text = ''
  return shape
}

// A stretched column of text lines can be painted from the row template.
// Each line is a single label or a horizontal run of equal-height labels.
// Cross-axis offsets, wrapping containers and interactive descendants need
// the normal box path. Check every possible class, including selected ones.
function textLines(root, rules) {
  function variants(node) {
    return (node.options ?? [node.classes]).map((names) => {
      const style = {}
      for (const rule of rules)
        if (rule.names.some((name) => names.includes(name))) Object.assign(style, rule.style)
      return Object.assign(style, node.inline)
    })
  }
  if (
    !root.children.length ||
    root.label ||
    root.text != null ||
    variants(root).some(
      (s) =>
        s.flexDirection !== 'column' ||
        s.flexWrap === 'wrap' ||
        s.height != null ||
        s.width != null ||
        s.overflow === 'scroll' ||
        (s.alignItems && s.alignItems !== 'stretch') ||
        typeof s.gap === 'object'
    )
  )
    return
  const lines = []
  let nodes = 0
  for (const child of root.children) {
    nodes += 1 + child.children.length
    if (nodes > 32 || child.value || child.input || child.displayBinding || child.style) return
    const band = child.children.length > 0
    if (
      band &&
      (child.click ||
        child.label ||
        child.text != null ||
        variants(child).some(
          (s) =>
            s.display !== 'flex' ||
            s.flexDirection === 'column' ||
            s.flexWrap === 'wrap' ||
            typeof s.gap === 'object' ||
            Object.keys(s).some((k) => !['display', 'flexDirection', 'gap', 'alignItems'].includes(k))
        ))
    )
      return
    let size
    for (const leaf of band ? child.children : [child]) {
      if (
        leaf.children.length ||
        leaf.input ||
        leaf.click ||
        leaf.style ||
        leaf.displayBinding ||
        leaf.value ||
        (!leaf.label && leaf.text == null)
      )
        return
      for (const s of variants(leaf)) {
        if (typeof s.fontSize !== 'number' || Object.keys(s).some((k) => k !== 'fontSize' && k !== 'color'))
          return
        const font = s.fontSize < 22 ? 'small' : s.fontSize < 28 ? 'medium' : 'large'
        if (size && size !== font) return
        size = font
      }
    }
    lines.push([size, band ? (variants(child)[0].gap ?? 0) : false])
  }
  return lines
}

// Feature sections are Lua comments in the readable renderer. Keep an
// unknown dynamic overflow conservative even if CSS never mentions it.
function sections(source, features) {
  let enabled = true
  const stack = []
  const result = []
  for (const line of source.split('\n')) {
    if (line.startsWith('--#if ')) {
      stack.push(enabled)
      enabled = enabled && features.has(line.slice(6))
    } else if (line === '--#end') {
      if (!stack.length) throw new Error('Unmatched InkApp section')
      enabled = stack.pop()
    } else if (enabled) result.push(line)
  }
  if (stack.length) throw new Error('Unclosed InkApp section')
  return result.join('\n')
}

function renderer(file, features) {
  return sections(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), features)
}

export function renderScene({ trees, lua, styles, frame = true }, runtime, slots) {
  function slot(name) {
    if (!slots) return name
    if (!slots.has(name)) throw new Error('Unlinked InkApp binding ' + name)
    return slots.get(name)
  }
  const rules = sceneStyles(styles)
  const features = new Set()
  if (frame) features.add('frame')
  if (rules.some((r) => r.style.overflow === 'scroll')) features.add('scroll')
  const palette = []
  const displaySamples = new WeakSet()
  const variants = new Map()
  const symbols = new Set()
  const marginKey = (k) => /^margin(Left|Right|Top|Bottom)?$/.test(k)
  function inspect(style) {
    if (style && Object.keys(style).some(marginKey)) features.add('margins')
    if (style?.flexWrap === 'wrap') features.add('wrap')
    if (style?.position === 'absolute') features.add('absolute')
    if (style?.justifyContent?.startsWith?.('space-')) features.add('distribute')
    if (style?.position === 'relative') features.add('relative')
  }
  for (const { style } of rules) inspect(style)
  const binders = new Map()
  const painters = new Map()
  function painter(body) {
    if (!painters.has(body)) painters.set(body, 'painters[' + (painters.size + 1) + ']')
    return new Lua(painters.get(body))
  }
  const ids = new Map()
  // Resolve the cascade once per class set. Viewport units inside a split
  // depend on its active chrome and remain relative until placement.
  const split = trees.some(function contains(n) {
    return n.tag === 'glass-split' || n.children?.some(contains) || (n.row && contains(n.row))
  })
  function cascade(classes, node) {
    const s = {}
    for (const rule of rules)
      if (rule.names.some((name) => classes.includes(name))) Object.assign(s, rule.style)
    Object.assign(s, node.inline)
    return s
  }
  // With invariant geometry a page needs only the row extent and its
  // margins. Leave font metrics symbolic until the host supplies them.
  function rowExtent(shape, lines, display) {
    const s = cascade(shape.classes, shape)
    if (
      s.position === 'absolute' ||
      s.flex > 0 ||
      (!display && s.display === 'none') ||
      Object.values(s).some((v) => typeof v === 'object')
    )
      return
    let extent
    if (Number.isFinite(s.height)) extent = literal(s.height)
    else if (lines) {
      const border = s.borderStyle === 'none' ? 0 : (s.borderWidth ?? 0)
      const fixed =
        2 * border +
        (s.paddingTop ?? s.padding ?? 0) +
        (s.paddingBottom ?? s.padding ?? 0) +
        (lines.length - 1) * (s.gap ?? 0)
      if (!Number.isSafeInteger(fixed)) return
      const counts = new Map()
      for (const [font] of lines) counts.set(font, (counts.get(font) ?? 0) + 1)
      extent = [String(fixed), ...[...counts].map(([font, n]) => n + '*f.' + font + '.line_height')].join('+')
    }
    if (!extent) return
    return new Lua('function(f)return ' + extent + ',' + css(shape.classes, shape).code + ' end')
  }
  function css(classes, node) {
    const s = cascade(classes, node)
    for (const prop of ['backgroundColor', 'color', 'borderColor']) {
      if (typeof s[prop] === 'string' && /^(?:white|black|#(?:[\da-f]{3}|[\da-f]{6}))$/i.test(s[prop]))
        s[prop] = gray(s[prop])
    }
    // A full axis only needs the current pane extent. Arbitrary viewport
    // arithmetic still uses the per-viewport style cache.
    const relative = Object.entries(s).filter(([, v]) => v && typeof v === 'object')
    if (!split) {
      for (const [k, v] of relative) s[k] = v.scale * (v.unit === 'vw' ? 480 : 800)
    } else if (relative.length) {
      if (
        !node.style &&
        relative.every(
          ([k, v]) =>
            v.scale === 1 && ((k === 'width' && v.unit === 'vw') || (k === 'height' && v.unit === 'vh'))
        )
      ) {
        features.add('fullAxis')
        for (const [k] of relative) s[k] = true
      } else {
        s.relativeUnits = true
        features.add('units')
      }
    }
    const field = node.tag === 'input' || node.tag === 'textarea'
    if (node.style || s.relativeUnits) features.add('dynamicBox')
    else {
      const border = field ? (s.borderWidth ?? 1) : s.borderStyle === 'none' ? 0 : (s.borderWidth ?? 0)
      const inset = ['Left', 'Right', 'Top', 'Bottom'].map(
        (side) => border + (s['padding' + side] ?? s.padding ?? (field ? 8 : 0))
      )
      if (inset.some(Boolean)) s.insets = inset
      for (const k of ['padding', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom']) delete s[k]
      if (!node.displayBinding && !displaySamples.has(node)) {
        s.horizontal = s.display === 'flex' && s.flexDirection !== 'column'
        if (s.display !== 'none') delete s.display
        delete s.flexDirection
      }
      if (!field && s.borderStyle === 'none') delete s.borderWidth
      delete s.borderStyle
      // Share the direct label writer. Resolve the font bucket once,
      // but retain the CSS size for inheritance and line-height.
      if ((field || node.label || node.text != null) && typeof s.fontSize === 'number') {
        s.fontKey = s.fontSize < 22 ? 'small' : s.fontSize < 28 ? 'medium' : 'large'
      }
      if (!node.tag && !border && !node.label && node.text == null && s.backgroundColor != null) {
        s.paint = painter(
          `g[#g+1]={x,y,w,h,math.floor(b.fill*b.opacity+0.5),${Math.round(s.borderRadius ?? 0)},nil,true} return true`
        )
      }
    }
    if (['backgroundColor', 'borderColor', 'color'].some((k) => typeof s[k] === 'string'))
      features.add('colors')
    const key = JSON.stringify(s)
    if (!ids.has(key)) ids.set(key, palette.push(s))
    return new Lua('styles[' + ids.get(key) + ']')
  }
  function compileNode(n) {
    if (n.mount || n.source) return
    const code = []
    function assign(field, expr, table = false) {
      code.push(
        'v=' +
          expr +
          ';if ' +
          (table ? 'not same(n.' + field + ',v)' : 'n.' + field + '~=v') +
          ' then n.' +
          field +
          ',n.dirty=v,true end'
      )
    }
    const calls = []
    const call = (k) => {
      // A fused row embeds literal user text. Avoid placeholder substitution.
      if (n.lines) return 'a[' + literal(slot(k)) + '](i,j)'
      calls.push(slot(k))
      return 'a[k' + calls.length + '](i,j)'
    }
    if (n.class && n.options?.length) {
      n.variants = Object.fromEntries(
        n.options.map((names) => [names.source ?? names.join(' '), css(names, n)])
      )
      const key = literal(n.variants, true)
      if (!variants.has(key)) variants.set(key, [])
      variants.get(key).push(n)
      assign('css', 'n.identity.variants[' + call(n.class) + ']')
      n.class = true
      delete n.classes
    } else if (n.class) {
      features.add('cascade')
      assign('classes', 'classList(' + call(n.class) + ')', true)
      n.class = true
    } else {
      n.css = css(n.classes ?? [], n)
      delete n.classes
    }
    if (!n.classes || n.css || n.variants) delete n.inline
    for (const [key, field] of [
      ['displayBinding', 'display'],
      ['style', 'style'],
      ['label', 'text'],
      ['value', 'value']
    ]) {
      if (!n[key]) continue
      if (key === 'style' && (n.property || n.styleKeys)) {
        code.push('v=' + call(n[key]))
        const keys = n.styleKeys ?? [n.property]
        const val = (i) => (n.property ? 'v' : 'v[' + i + ']')
        const prop = (k) => 'n.style[' + literal(k) + ']'
        code.push(
          'if not n.style or ' +
            keys.map((k, i) => prop(k) + '~=' + val(i)).join(' or ') +
            ' then n.style=n.style or {};' +
            keys.map((k, i) => prop(k) + '=' + val(i)).join(';') +
            ';n.dirty=true end'
        )
        delete n.property
        delete n.styleKeys
      } else assign(field, call(n[key]), key === 'style')
      if (key !== 'displayBinding') delete n[key]
    }
    if (n.lines) {
      // The row owns invalidation. Build the inert label tree once per
      // instance, and write its dynamic properties in template order.
      const updates = []
      const tables = []
      function line(child, path) {
        const result = {}
        const fields = []
        if (child.class) {
          const index = tables.push(
            Object.fromEntries(
              child.options.map((names) => [names.source ?? names.join(' '), css(names, child)])
            )
          )
          fields.push(['css', 'n.identity.lookups[' + index + '][' + call(child.class) + ']'])
        } else result.css = css(child.classes, child)
        if (child.label) fields.push(['text', call(child.label)])
        else if (child.text != null) result.text = child.text
        if (fields.length) {
          updates.push('l=' + path)
          for (const [key, expr] of fields)
            updates.push('v=' + expr + ';if l.' + key + '~=v then l.' + key + ',n.dirty=v,true end')
        }
        if (child.children.length)
          result.children = child.children.map((c, i) => line(c, path + '.children[' + (i + 1) + ']'))
        return result
      }
      const children = n.children.map((c, i) => line(c, 't[' + (i + 1) + ']'))
      code.push(
        'local l,t=nil,n.children;if not t then t=' + literal(children) + ';n.children=t end',
        ...updates
      )
      if (tables.length) n.lookups = tables.map((t) => new Lua(literal(t, true)))
      delete n.children
    }
    if (code.length) {
      // Static subtree detection runs before the shared factories are emitted.
      n.bind = true
      const body = 'function(n,a,i,j)local v;' + code.join(';') + ' end'
      const args = calls.map((_, i) => 'k' + (i + 1))
      const factory = 'function(' + args.join(',') + ') return ' + body + ' end'
      if (!binders.has(factory)) binders.set(factory, [])
      binders.get(factory).push({ n, calls, body })
    }
  }
  // Direct pane and toolbar slots are stable after filtering. Keep
  // references to mounted children so actions still use current state.
  function planSplit(node) {
    const panes = [],
      buttons = []
    for (const [i, child] of node.children.entries()) {
      const ref = 'c[' + (i + 1) + ']'
      if (child.tag === 'glass-pane') panes.push(ref)
      else if (child.tag === 'toolbar') {
        for (const [j, item] of child.children.entries()) {
          if (item.mount || item.source) return
          if (item.tag === 'toolbar-item' && item.attrs?.['data-action'])
            buttons.push(ref + '.children[' + (j + 1) + '].attrs')
        }
      } else return
    }
    if (panes.length)
      return new Lua('function(c)return {' + panes.join(',') + '},{' + buttons.join(',') + '} end')
  }
  function plan(node) {
    inspect(node.inline)
    delete node.slot
    if (node.attrs) {
      // Only attributes read by the scene host survive CSS compilation.
      const keep = new Set(['id'])
      if (node.tag === 'symbol') keep.add('data-symbol')
      if (node.tag === 'glass-pane') {
        keep.add('data-pane')
        keep.add('data-label')
      }
      if (node.tag === 'toolbar-item') {
        keep.add('data-action')
        keep.add('data-label')
      }
      if (node.tag === 'input' || node.tag === 'textarea') keep.add('placeholder')
      for (const key of Object.keys(node.attrs)) if (!keep.has(key)) delete node.attrs[key]
    }
    // Compact split chrome only presents toolbar items with an action.
    // Keep any dynamic subtree so its bindings still execute in order.
    if (node.tag === 'glass-split')
      for (const toolbar of node.children)
        if (toolbar.tag === 'toolbar') {
          toolbar.children = toolbar.children.filter(
            (child) =>
              child.attrs?.['data-action'] ||
              child.children?.length ||
              child.class ||
              child.label ||
              child.style ||
              child.displayBinding ||
              child.value ||
              child.mount ||
              child.source
          )
        }
    if (node.tag === 'symbol') symbols.add(node.attrs?.['data-symbol']?.split('.')[0])
    if (node.style) {
      features.add('live')
      const keys = node.styleKeys ?? (node.property ? [node.property] : null)
      if (!keys || keys.some(marginKey)) features.add('margins')
      if (!keys || keys.includes('flexWrap')) features.add('wrap')
      if (!keys || keys.includes('position')) {
        features.add('relative')
        features.add('absolute')
      }
      if (!keys || keys.includes('justifyContent')) features.add('distribute')
      if (!keys || keys.some((k) => ['color', 'borderColor', 'backgroundColor'].includes(k)))
        features.add('colors')
      if (!keys) features.add('same')
    }
    if (node.inline?.overflow === 'scroll') features.add('scroll')
    if (node.tag === 'glass-split') {
      features.add('split')
      const chrome = planSplit(node)
      if (chrome) {
        node.chrome = chrome
        features.add('staticSplit')
      } else features.add('dynamicSplit')
    }
    if (node.tag === 'symbol') features.add('symbol')
    if (node.tag === 'input' || node.tag === 'textarea') features.add('input')
    if (node.tag === 'textarea' || (node.style && !node.fixedOverflow)) features.add('scroll')
    delete node.fixedOverflow
    if (node.row) {
      if (node.row.inline?.width === 0 || node.row.inline?.height === 0) node.row.empty = true
      features.add('list')
      const shape = rowShape(node.row, rules)
      if (shape) {
        const lines = textLines(node.row, rules)
        if (lines) {
          features.add('lines')
          node.row.lines = lines
        }
        if (node.row.displayBinding) displaySamples.add(shape)
        const extent = rowExtent(shape, lines, node.row.displayBinding)
        if (extent) {
          node.shape = extent
          features.add('extent')
        } else {
          features.add('measuredShape')
          node.shape = shape
          plan(shape)
        }
      }
      plan(node.row)
    }
    compileNode(node)
    for (const field of ['source', 'click', 'input', 'mount', 'displayBinding'])
      if (node[field]) node[field] = slot(node[field])
    delete node.options
    node.children?.forEach(plan)
    // Static descendants can retain their handlers while the same row
    // occupies the same index. Dynamic ancestors still evaluate normally.
    if (
      !node.bind &&
      !node.mount &&
      !node.source &&
      !node.tag &&
      node.children?.length &&
      node.children.every(
        (child) =>
          child.fixed ||
          (!child.tag && !child.bind && !child.mount && !child.source && child.children?.length === 0)
      )
    )
      node.fixed = true
  }
  trees.forEach(plan)
  if (!features.has('margins')) features.add('noMargins')
  if (features.has('extent') && features.has('measuredShape')) features.add('mixedShapes')
  if (features.has('cascade')) {
    features.add('live')
    features.add('dynamicBox')
    features.add('same')
    features.add('colors')
  }
  if (features.has('live') || features.has('units')) features.add('dynamicStyles')
  const groups = []
  for (const [key, nodes] of variants)
    if (nodes.length > 1) {
      const id = groups.push(new Lua(key))
      for (const node of nodes) node.variants = new Lua('variants[' + id + ']')
    }
  const scene = renderer('./scene.lua', features).replace(/--#glyphs\n([\s\S]*?)--#endglyphs/, (_, entries) =>
    entries.replace(/^    (\w+)=.*$/gm, (line, name) => (symbols.has(name) ? line : ''))
  )
  // Share the update instructions, keeping slot identities on each instance.
  const factories = []
  for (const [factory, instances] of binders) {
    if (instances.length === 1) {
      const { n, calls, body } = instances[0]
      n.bind = new Lua(
        n.lines ? body : body.replace(/a\[k(\d+)\]/g, (_, i) => 'a[' + literal(calls[i - 1]) + ']')
      )
    } else {
      const id = factories.push(new Lua(factory))
      for (const { n, calls } of instances)
        n.bind = new Lua('binders[' + id + '](' + calls.map(literal).join(',') + ')')
    }
  }
  const bindings = renderer('./bindings.lua', features).replace(/\bapp\.(root|frame)\b/g, (literal, name) =>
    slots ? 'app[' + slot(name) + ']' : literal
  )
  return `local function start()
${lua}
end
${sections(runtime, features)}
local compactSplit
${scene}
${features.has('split') ? renderer('./split.lua', features) : ''}
local painters = ${literal([...painters.keys()].map((body) => new Lua('function(ctx,g,b,x,y,w,h) ' + body + ' end')))}
local styles = ${literal(palette)}
local same,classList
${factories.length ? 'local binders = ' + literal(factories) : ''}
${groups.length ? 'local variants = ' + literal(groups) : ''}
local components = ${literal(trees)}
local rules = ${features.has('cascade') ? literal(rules) : '{}'}
${bindings}
`
}
