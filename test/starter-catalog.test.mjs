import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { discoverBundledStarters, discoverGithubExamples, exampleLocation, formatStarterChoice } from '../src/starter-catalog.mjs'
import { cliRoot, createFixture, writeJson } from './helpers/fixture.mjs'

test('starter catalog exposes the embedded component counter', () => {
  const starters = discoverBundledStarters({ cliPackageRoot: cliRoot })

  assert.deepEqual(starters.map((starter) => starter.id), ['counter'])
  assert.equal(starters[0].source, 'bundled')
  assert.equal(starters[0].name, 'Component Counter')
  assert.equal(starters[0].description, 'Touchscreen counter with component-local reactive state and BLE updates.')
  assert.equal(starters[0].targets.esp32, true)
  assert.equal(starters[0].targets.rp2350, false)
  assert.equal(starters[0].targets.android, false)
})

test('example picker discovers new apps and nested groups from their current manifests', (t) => {
  const { root } = createFixture(t)
  const repo = path.join(root, 'gallery')
  writeJson(path.join(repo, 'apps/new-app/package.json'), {
    gea: { id: 'alternate-id', name: 'New App', entry: 'src/main.tsx', launcher: { description: 'Live example' }, targets: { ios: true } }
  })
  writeJson(path.join(repo, 'apps/tools/child/package.json'), { gea: { name: 'Child', targets: { web: true } } })
  writeJson(path.join(repo, 'apps/other/package.json'), { name: 'ordinary-package' })
  const examples = discoverGithubExamples(repo)
  assert.deepEqual(examples.map((app) => app.id), ['tools/child', 'new-app'])
  assert.equal(formatStarterChoice(examples[1]), 'New App - Live example [ios]')
})

test('example paths stay inside the selected repository', () => {
  assert.deepEqual(exampleLocation('photo-frame'), {
    repo: 'https://github.com/geastack/examples.git', path: 'apps/photo-frame'
  })
  assert.equal(exampleLocation('notification-center/relay').path, 'apps/notification-center/relay')
  assert.deepEqual(exampleLocation('waveshare/epaper-1.69-er2/photo-frame'), {
    repo: 'https://github.com/geastack/waveshare.git', path: 'epaper-1.69-er2/photo-frame'
  })
  for (const id of ['../foo', '/root', 'a//b', 'a/../b', 'a/*', '-b', 'C:\\name', 'https://host/project']) {
    assert.throws(() => exampleLocation(id), /Invalid example path/)
  }
})

test('picker and fallback summary respect configured targets and opt-outs', (t) => {
  const { root } = createFixture(t)
  const targets = { web: true, esp32: { build: {} }, rp2350: { boards: {} }, ios: { enabled: false }, android: false }
  writeJson(`${root}/gallery/apps/balls/package.json`, { gea: { name: 'Balls', targets } })
  const [starter] = discoverGithubExamples(path.join(root, 'gallery'))
  assert.equal(starter.description, 'Targets: web, esp32, rp2350')
  assert.equal(formatStarterChoice(starter), 'Balls - Targets: web, esp32, rp2350 [web, esp32, rp2350]')
})
