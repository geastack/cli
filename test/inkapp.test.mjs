import assert from 'node:assert/strict'
import test from 'node:test'
import { appId, buildInkApp } from '../src/inkapp/adapter.mjs'
import { layout } from '../src/inkapp/layout.mjs'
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

test('A standalone full-screen control draws and hits the same bounds', async () => {
  const tree = { classes: [], children: [], click: 'pressed', label: 'title' }
  layout(tree, [])
  const source = await renderLua({ tree, lua: '' }, '')
  assert.match(source, /inside\(e,0,0,480,800\) then view\["pressed"\]\(view\)/)
  assert.match(source, /label\(ctx,g,240,400,480,15,displayText\(view:title\(\)\)/)
})
