import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { normalizeTargets } from '../src/manifest.mjs'
import { targetSetting } from '../src/manifest-targets.mjs'
import { createFixture, writeJson } from './helpers/fixture.mjs'

const cases = [
  [true, true], [false, false], [{ build: {} }, true], [{ enabled: false }, false],
  [{ enabled: true }, true], [null, false], [undefined, false], ['true', false]
]

test('target selection preserves settings and exposes the same normalized flag', () => {
  for (const [setting, enabled] of cases) {
    const targets = { ios: setting }
    assert.equal(targetSetting(targets, 'ios'), enabled ? setting : false)
    assert.equal(normalizeTargets(targets).ios, enabled)
  }
  assert.deepEqual(normalizeTargets(['web', 'ios']), { web: true, ios: true })
})

test('standalone target readers match the CLI source in a shared checkout', async () => {
  await import('../scripts/sync-manifest-targets.mjs')
})

const platformModule = new URL('../../compiler/scripts/app-platform.mjs', import.meta.url)
if (existsSync(platformModule)) {
  test('corpus chooses the iOS SDK for enabled iOS targets', async (t) => {
    const { appPlatform } = await import(platformModule)
    const { root } = createFixture(t)
    for (const [ios, enabled] of cases) {
      writeJson(`${root}/package.json`, { gea: { targets: { ios } } })
      assert.equal(appPlatform(root), enabled ? 'ios' : null)
    }
  })
}
