import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { appId, buildInkApp } from '../src/inkapp/adapter.mjs'
import { layout } from '../src/inkapp/layout.mjs'
import { linkModule, minifyLua, pruneRuntime } from '../src/inkapp/compact.mjs'
import { renderScene } from '../src/inkapp/scene.mjs'
import { renderLua } from '../src/inkapp/draw.mjs'
import { parseArgs } from '../src/args.mjs'
import { normalizeApp } from '../src/manifest.mjs'

test('InkApp ids preserve distinctions that XTOS cannot spell', () => {
  const ids = ['meter-2', 'meter2', 'meter', 'meter.2', '9'.repeat(100)].map(appId)
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id, /^[a-z]{1,29}$/)
})

test('InkApp never dispatches a board build or overrides an explicit opt-out', async () => {
  const app = normalizeApp('.', { gea: { id: 'meter', targets: { inkapp: { enabled: false } } } })
  await assert.rejects(buildInkApp({ app, parsed: parseArgs([]) }), /explicitly disabled/)
  delete app.targets.inkapp
  await assert.rejects(buildInkApp({ app, parsed: parseArgs(['--board', 'reader']) }), /Omit --board/)
})

test('InkApp checks output ownership before staging modules', async (t) => {
  const app = normalizeApp('.', { gea: { id: 'meter' } })
  t.mock.method(fs, 'existsSync', () => true)
  t.mock.method(fs, 'readdirSync', () => ['manifest.json'])
  t.mock.method(fs, 'readFileSync', () => JSON.stringify({ app_id: appId('different') }))
  const write = t.mock.method(fs, 'writeFileSync', () => assert.fail('unexpected output'))
  await assert.rejects(
    buildInkApp({ app, parsed: parseArgs([]), cwd: process.cwd() }),
    /belongs to another app/
  )
  assert.equal(write.mock.callCount(), 0)
})

test('A standalone full-screen control draws and hits the same bounds', async () => {
  const tree = { classes: [], children: [], click: 'pressed', label: 'title' }
  layout(tree, [])
  const source = await renderLua({ tree, lua: '' }, '')
  assert.match(source, /inside\(e,0,0,480,800\) then view\["pressed"\]\(view\)/)
  assert.match(source, /label\(ctx,g,240,400,480,15,displayText\(view:title\(\)\)/)
})

test('InkApp virtualizes only rows with predictable class geometry', () => {
  function compile(css) {
    const row = { classes: [], class: 'active', options: [['item'], ['item', 'active']], children: [] }
    const trees = [{ classes: [], children: [{ source: 'entries', row }] }]
    return renderScene({ trees, lua: '', styles: ['.item { height: 24px } .active {' + css + '}'] }, '')
  }
  assert.match(compile('color: black'), /\bshape=/)
  for (const style of ['height: 30px', 'font-size: 15px', 'display: none', 'margin: 2px']) {
    assert.doesNotMatch(compile(style), /\bshape=/)
  }
})

test('InkApp keeps transitive and dynamic runtime references', () => {
  const library = `
local str={}
local function needed(s) return #s end
function str.one(s) return needed(s) end
function str.two(s) return str.one(s) end
function str.unused() return str.unused() end
`
  const direct = pruneRuntime(library + 'return str["two"]("hi")')
  assert.match(direct, /function needed/)
  assert.match(direct, /function str.one/)
  assert.doesNotMatch(direct, /unused/)
  for (const tail of ['return str[key]', 'return str', 'return lookup(str)']) {
    assert.match(pruneRuntime(library + tail), /function str.unused/)
  }
})

test('InkApp minification preserves literal bytes, globals, labels and token boundaries', () => {
  const source = `-- remove
local longName=7
local values={longName="-- hi", [ [=[a b]=] ]=true}
goto done
::done::
return host(longName - -1, values.longName, 1 .. "2", values[ [=[a b]=] ])`
  const compact = minifyLua(source)
  assert.ok(compact.length < source.length)
  assert.match(compact, /host\(/)
  assert.match(compact, /\.longName/)
  assert.match(compact, /longName="-- hi"/)
  assert.match(compact, /- -1/)
  assert.match(compact, /goto (\w+)::\1::/)
  assert.doesNotMatch(compact, /remove/)
})

test('InkApp only links required scene features', () => {
  function scene(tag, styles = []) {
    const trees = [{ tag, children: [], classes: [] }]
    return renderScene({ trees, lua: '', styles }, '')
  }
  const simple = scene('div')
  assert.doesNotMatch(
    simple,
    /local glyphs|local function pager|navigation.input:text|local function findAction/
  )
  assert.match(scene('symbol'), /local glyphs/)
  assert.match(scene('textarea'), /navigation.input:text/)
  assert.match(scene('div', ['.list { overflow: scroll }']), /local function pager/)
  assert.match(scene('glass-split'), /local function findAction/)
})

test('InkApp compiles constant CSS and inline styles into native painters and binding updates', () => {
  const trees = [
    {
      classes: ['frame'],
      children: [{ classes: ['label'], inline: { fontSize: 15 }, label: 'read', children: [] }]
    }
  ]
  const lua = renderScene(
    {
      trees,
      lua: '',
      frame: false,
      styles: [
        '.frame { width:50vw;display:flex;padding:6px;background-color:#fff } .label { font-size: 30px }'
      ]
    },
    ''
  )
  assert.match(lua, /width=240/)
  assert.match(lua, /insets=\{6,6,6,6\}/)
  assert.match(lua, /fontKey="small"/)
  assert.match(lua, /b.size = s.fontKey or/)
  assert.match(lua, /a\["read"\]\(i,j\)/)
  assert.doesNotMatch(lua, /for _, rule in ipairs\(rules\)|function on_tick|fontSize=30/)
  const late = renderScene(
    {
      trees: [{ classes: [], class: 'classes', children: [] }],
      lua: '',
      styles: ['.large { height: 40px }']
    },
    ''
  )
  assert.match(late, /for _, rule in ipairs\(rules\)/)
  assert.match(late, /classList\(a\["classes"\]/)
})

test('InkApp shares record construction while preserving independent tables and live root access', () => {
  const rows = Array.from({ length: 10 }, (_, i) => 'object.data({key=' + i + ',ok=false},{"key","ok"})')
  const lua = linkModule(
    'local object={}\nfunction object.data(o,k) return o end\nlocal rows={' +
      rows.join(',') +
      '}\nreturn rows'
  )
  assert.equal(lua.match(/function object\._r0/g)?.length, 1)
  assert.equal(lua.match(/object\._r0\(\d,false\)/g)?.length, 10)
  assert.match(lua, /object.data\(\{key=p0,ok=p1\},\{"key","ok"\}\)/)
  const api = linkModule(
    'local cells={} local function namespace(x) return x end return namespace({["root"]=function() return cells[1] end,' +
      [2, 3, 4].map((i) => '["__geaB' + i + '"]=function() return cells[' + i + '] end').join(',') +
      '})'
  )
  assert.match(api, /__geaB2=cells\[2\]/)
  assert.match(api, /__index=namespace\(\{\["root"\]=function/)
})

test('InkApp shares bindings without marking their parents static or renaming application class keys', () => {
  const leaf = (label) => ({ classes: [], label, children: [] })
  const trees = [
    {
      classes: [],
      class: 'theme',
      options: [['children'], ['identity']],
      children: [leaf('first'), leaf('second')]
    }
  ]
  const scene = renderScene({ trees, lua: 'return {identity=42}', styles: [] }, '')
  assert.match(scene, /local binders = /)
  assert.doesNotMatch(scene, /fixed=true/)
  const compact = minifyLua(scene, true)
  assert.match(compact, /identity=42/)
  assert.match(compact, /\["children"\]=/)
  assert.match(compact, /\["identity"\]=/)
})

test('InkApp draws uniform text lines directly only for inert leaves', () => {
  function scene(extra) {
    const row = {
      classes: ['stack'],
      children: [{ classes: ['title'], children: [], label: 'name', ...extra }]
    }
    return renderScene(
      {
        trees: [{ classes: [], children: [{ source: 'rows', row }] }],
        lua: '',
        styles: ['.stack { display:flex; flex-direction:column } .title { font-size:15px }']
      },
      ''
    )
  }
  assert.match(scene({}), /local function paintLines/)
  assert.doesNotMatch(scene({}), /bindLines/)
  assert.match(scene({}), /n.children=t/)
  for (const extra of [{ click: 'select' }, { inline: { padding: 3 } }, { style: 'dynamic' }])
    assert.doesNotMatch(scene(extra), /local function paintLines/)
})

test('InkApp propagates constant temporaries only inside their own straight-line frame', () => {
  const link = (body) => linkModule('local function build(p0) local v0,v1 ' + body + ' end return build')
  assert.match(link('v0=42 return v0'), /return 42/)
  assert.match(link('if p0 then v0=42 return v0 end'), /return v0/)
  assert.match(link('v0=42 return function() return v0 end'), /return v0/)
})

test('InkApp retains CSS property names for live style objects and preserves the host interface', () => {
  const bundle =
    'local function start() return {children=1,width=2} end local node={children={},width=3} g:text(node.width,node.children,{color=0})'
  const live = minifyLua(bundle, true)
  const fixed = minifyLua(bundle, true, true)
  for (const code of [live, fixed]) {
    assert.match(code, /children=1,width=2/)
    assert.match(code, /g:text\(.*color=0/)
    assert.doesNotMatch(code, /children=\{\}/)
  }
  assert.match(live, /width=3/)
  assert.doesNotMatch(fixed, /width=3/)
})

test('InkApp selects glyphs, geometry and dynamic fallbacks from the tree', () => {
  const build = (extra = {}) =>
    renderScene(
      {
        trees: [
          {
            classes: [],
            children: [{ tag: 'symbol', attrs: { 'data-symbol': 'folder.fill' }, classes: [], children: [] }],
            ...extra
          }
        ],
        lua: '',
        styles: []
      },
      ''
    )
  const simple = build()
  assert.match(simple, /folder=\{/)
  assert.doesNotMatch(
    simple,
    /star=\{|lightbulb=\{|local wrap =|Unsupported InkApp color|local function match\(|children=\{\}/
  )
  const live = build({ style: 'resolveStyle' })
  assert.match(live, /local wrap =/)
  assert.match(live, /Unsupported InkApp color/)
  assert.match(live, /cs.position == "relative"/)
  assert.match(live, /same=function/)
  assert.match(build({ inline: { flexWrap: 'wrap' } }), /local wrap =/)
})

test('InkApp fuses adjacent operands without crossing branches, effects, or register reuse', () => {
  const link = (body) => linkModule('local function read(p0) local v0,v1 ' + body + ' end return read')
  const compact = link('v0=p0["slot"] v1=v0["value"] do return v1 end')
  assert.match(compact, /return p0\.slot\.value/)
  assert.doesNotMatch(compact, /local v/)
  assert.match(link('v0=p0() do return v0 end'), /return \(p0\(\)\)/)
  assert.match(link('v0=p0() effect() return v0'), /effect\(\) return v0/)
  assert.match(link('v0=p0() return false and v0'), /false and v0/)
  assert.match(link('v0=p0() v1={[v0]=1} return v0,v1'), /\[v0\]/)
  assert.match(link('v0=p0() v0=p0() return v0'), /return v0/)
  assert.match(link('v0=p0["end"] return v0'), /p0\["end"\]/)
})

test('InkApp shares literal-specialized callbacks and keeps private helper aliases on demand', () => {
  const rows = Array.from(
    { length: 6 },
    (_, i) =>
      'v0=function(p0) return p0["value"]=="item' +
      i +
      '" and "selected" or "default" end cells[' +
      i +
      ']=v0'
  )
  const compact = linkModule(
    'local cells={} local function run() local v0 ' + rows.join(' ') + ' end run() return cells'
  )
  assert.equal(compact.match(/local function __factory/g)?.length, 1)
  for (let i = 0; i < 6; i++) assert.match(compact, new RegExp('__factory0\\("item' + i + '"\\)'))
  const aliases = 'local str={} function str.trimStart(s)return s end str.trimLeft=str.trimStart '
  assert.doesNotMatch(pruneRuntime(aliases + 'return 1'), /trim/)
  assert.match(pruneRuntime(aliases + 'return str.trimLeft(x)'), /function str.trimStart/)
  assert.match(pruneRuntime(aliases + 'return str[k]'), /str.trimLeft=str.trimStart/)
})

test('InkApp links closed scene bindings directly to live cells and leaves computed exports intact', () => {
  const module = (value) =>
    'local cells={} local function namespace(x) return x end return namespace({["root"]=function() return ' +
    value +
    ' end,["__geaB0"]=function() return cells[7] end})'
  const slots = new Map()
  assert.match(linkModule(module('cells[2]'), slots), /return cells\s*$/)
  assert.deepEqual(
    [...slots],
    [
      ['root', 2],
      ['__geaB0', 7]
    ]
  )
  const scene = renderScene(
    {
      trees: [{ classes: [], children: [], text: '__geaB0', click: '__geaB0' }],
      lua: 'return {}',
      frame: false,
      styles: []
    },
    '',
    slots
  )
  assert.match(scene, /click=7/)
  assert.match(scene, /text="__geaB0"/)
  assert.match(scene, /components\[app\[2\]\+1\]/)
  const dynamic = new Map()
  assert.match(linkModule(module('cells[2]+1'), dynamic), /return namespace/)
  assert.equal(dynamic.size, 0)
})

test('InkApp preserves pre-write cell values and threads empty joins without skipping fallthrough', () => {
  const link = (body) =>
    linkModule('local function read(p0) local v0,c1_0 c1_0=p0 ' + body + ' end return read')
  assert.match(link('v0=c1_0 c1_0=3 return v0'), /return v0/)
  assert.match(link('v0=c1_0 return v0+v0'), /return c1_0\+c1_0/)
  const code = link('if p0 then goto middle end c1_0=4 ::middle:: goto done ::done:: return c1_0')
  assert.doesNotMatch(code, /middle/)
  assert.match(code, /goto done end c1_0=4\s+goto done/)
})

test('InkApp reuses short names only across disjoint function scopes', () => {
  const code = minifyLua(
    'local outer=3 local function first(leftValue) return outer+leftValue end local function second(rightValue) return outer-rightValue end return first,second'
  )
  const args = [...code.matchAll(/function (\w+)\((\w+)\)return (\w+)/g)]
  assert.equal(args.length, 2)
  assert.equal(args[0][2], args[1][2])
  assert.notEqual(args[0][2], args[0][3])
  assert.notEqual(args[0][1], args[1][1])
})

test('InkApp removes NaN guards only for proven numeric counters', () => {
  const link = (update, init = '0.0') =>
    linkModule(`local function read(t,x)
local c1_1
c1_1 = ${init}
::b1::
${update}
return t[(c1_1 == c1_1 and c1_1 or "NaN")]
end return read`)
  assert.doesNotMatch(link('c1_1 = c1_1 + 1.0'), /NaN/)
  assert.match(link('c1_1 = c1_1 + 1.0', 'x'), /NaN/)
  for (const update of [
    'c1_1=x',
    'c1_1=c1_1+x',
    'if x then c1_1=0/0 end',
    'x=function() c1_1=x end',
    'c1_1=c1_1+1e999'
  ])
    assert.match(link(update), /NaN/)
})

test('InkApp includes absolute placement and space distribution only where reachable', () => {
  const scene = (inline, style) =>
    renderScene(
      { trees: [{ classes: [], children: [], inline, ...(style ? { style } : {}) }], lua: '', styles: [] },
      ''
    )
  assert.doesNotMatch(scene({}), /space-evenly|cs.position == "absolute"/)
  for (const output of [
    scene({ position: 'absolute', justifyContent: 'space-between' }),
    scene({}, 'dynamic')
  ]) {
    assert.match(output, /space-evenly/)
    assert.match(output, /cs.position == "absolute"/)
  }
})

test('InkApp compiles full pane axes, field insets and direct toolbar slots', () => {
  function build(extra = {}) {
    const field = { tag: 'textarea', classes: [], attrs: {}, children: [], inline: { paddingTop: 3 } }
    const pane = { tag: 'glass-pane', classes: [], attrs: {}, children: [field], ...extra }
    const trees = [{ tag: 'glass-split', classes: [], attrs: {}, children: [pane] }]
    return renderScene({ trees, lua: '', styles: [] }, '')
  }
  const fixed = build({ inline: { width: { unit: 'vw', scale: 1 }, height: { unit: 'vh', scale: 1 } } })
  assert.match(fixed, /width=true,height=true/)
  assert.match(fixed, /insets=\{9,9,4,9\}/)
  assert.match(fixed, /chrome=function\(c\)return \{c\[1\]\}/)
  assert.doesNotMatch(fixed, /function stylesFor|Unsupported glass-split child|s.paddingLeft/)
  const relative = build({ inline: { width: { unit: 'vw', scale: 0.5 } } })
  assert.match(relative, /value.scale/)
  const dynamic = build({ style: 'live' })
  assert.match(dynamic, /pairs\(node.style\)/)
  assert.match(dynamic, /s.paddingLeft/)
})

test('InkApp emits row height expressions and retains measurement for mixed lists', () => {
  const text = () => ({ classes: [], label: 'title', children: [], inline: { fontSize: 18 } })
  function build(...rows) {
    const trees = [
      { classes: [], inline: { overflow: 'scroll' }, children: rows.map((row) => ({ source: 'rows', row })) }
    ]
    return renderScene({ trees, lua: '', styles: [] }, '')
  }
  const lines = () => ({
    classes: [],
    inline: { flexDirection: 'column', padding: 3, gap: 2 },
    children: [text(), text()]
  })
  const fixed = build(lines())
  assert.match(fixed, /shape=function\(f\)return 8\+2\*f.small.line_height/)
  assert.doesNotMatch(fixed, /measure\(shape/)
  const mixed = build(lines(), text())
  assert.match(mixed, /type\(shape\)=="function"/)
  assert.match(mixed, /measure\(shape/)
  const measured = build(text())
  assert.doesNotMatch(measured, /shape\(ctx.fonts\)/)
  assert.match(measured, /measure\(shape/)
})
