import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setupBoards } from '../src/boards/targets.mjs'
import { createFixture, writeJson } from './helpers/fixture.mjs'

test('setup reads board choices from the installed registry, including older entries', t => {
  const fixture = createFixture(t)
  const targetsRoot = fixture.installed('targets')
  const target = { adapter: 'rp2350-pico', targetPath: 'targets/sample' }
  const board = { label: 'New board', alias: 'new', mcu: 'RP2350', capabilities: { display: 'OLED' } }
  writeJson(targetsRoot + '/targets.json', {
    base: { ...target, composable: true },
    emulator: { ...target, board: false },
    sample: { ...target, board },
    legacy: target
  })
  const choices = setupBoards({ targetsRoot })
  assert.deepEqual(choices.map(b => b.target), ['sample', 'legacy'])
  assert.deepEqual(choices[0], { ...board, id: 'sample', target: 'sample', adapter: target.adapter })
  assert.equal(choices[1].alias, 'legacy')
  assert.equal(choices[1].label, 'legacy')
  writeJson(targetsRoot + '/targets.json', { base: { ...target, composable: true } })
  assert.throws(() => setupBoards({ targetsRoot }), /No selectable boards/)
})

test('the RP2350 adapter maps the Tufty firmware stem', () => {
  assert.match(readFileSync(new URL('../src/rp2350/adapter.mjs', import.meta.url), 'utf8'), /rp2350-tufty-2350/)
})
