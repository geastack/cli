// Board targets take their own native sources (gea.targets.esp32.nativeSources,
// gea.targets.rp2350.nativeSources) after the shared ones, and no other
// target's.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { appCmakeMeta, appSummary, normalizeApp, validateApp } from '../src/manifest.mjs'

function write(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
}

test('a board build compiles the shared native sources and its own', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gea-board-native-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  for (const file of ['index.ts', 'native/shared.cpp', 'native/esp.cpp', 'native/pico.cpp']) write(path.join(root, file))

  const targets = { esp32: { nativeSources: ['native/esp.cpp'] }, rp2350: { nativeSources: ['native/pico.cpp'] } }
  const app = normalizeApp(root, { name: 'fixture', gea: { entry: 'index.ts', nativeSources: ['native/shared.cpp'], targets } })
  const ctx = { projectRoot: root }

  assert.deepEqual(validateApp(app), [])
  assert.deepEqual(appSummary(ctx, app).targetNativeSourcePaths.esp32, [path.join(root, 'native', 'esp.cpp')])
  assert.equal(appCmakeMeta(ctx, app, 'esp32'), `${root};index.ts;${app.runtime};native/shared.cpp;native/esp.cpp`)
  assert.equal(appCmakeMeta(ctx, app, 'rp2350'), `${root};index.ts;${app.runtime};native/shared.cpp;native/pico.cpp`)
  assert.equal(appCmakeMeta(ctx, app), `${root};index.ts;${app.runtime};native/shared.cpp`)
})

test('a board native source that does not exist is refused', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gea-board-native-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(path.join(root, 'index.ts'))

  const app = normalizeApp(root, { name: 'fixture', gea: { entry: 'index.ts', targets: { esp32: { nativeSources: ['native/missing.cpp'] } } } })

  assert.ok(validateApp(app).some((error: string) => error.includes('gea.targets.esp32.nativeSources entry does not exist')))
})
