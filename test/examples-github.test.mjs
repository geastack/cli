import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { discoverGithubExamples } from '../src/starter-catalog.mjs'
import { runCreateGeastack } from '../src/create-geastack.mjs'
import { createFixture, readJson, scriptedPrompt } from './helpers/fixture.mjs'

const live = { skip: !process.env.GEA_TEST_GITHUB_EXAMPLES && 'Set GEA_TEST_GITHUB_EXAMPLES=1 to fetch public examples' }

test('live picker discovers a grouped example and copies its entry', live, async (t) => {
  const { root } = createFixture(t)
  const prompt = scriptedPrompt(['2', 'notification-center/relay'])
  await runCreateGeastack(['relay-copy', '--no-install'], { cwd: root, prompt, stdout() {} })
  const dir = path.join(root, 'relay-copy')
  assert.ok(fs.existsSync(path.join(dir, readJson(path.join(dir, 'package.json')).gea.entry)))
})

for (const id of ['photo-frame', 'waveshare/epaper-1.69-er2/photo-frame']) {
  test(`standalone install of ${id} from GitHub`, live, async (t) => {
    const { root } = createFixture(t)
    await runCreateGeastack(['frame', '--example', id, '--no-install'], { cwd: root, stdout() {} })
    const cwd = path.join(root, 'frame')
    const pkg = readJson(path.join(cwd, 'package.json'))
    assert.equal(pkg.gea.entry, 'src/index.tsx')
    assert.equal(pkg.gea.targets.esp32.prebuild, 'node build-portal.mjs')
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT // allow the generated project's own node --test to run
    for (const args of [['install'], ['run', 'check'], ['test']]) {
      execFileSync('npm', args, { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' })
    }
  })
}

const local = process.env.GEA_TEST_EXAMPLES_ROOT
test('every app in the Examples checkout scaffolds with its own entry', { skip: !local }, async (t) => {
  const { root } = createFixture(t)
  const apps = discoverGithubExamples(local)
  assert.ok(apps.length)
  for (const { id } of apps) {
    const name = id.replaceAll('/', '-')
    await runCreateGeastack([name, '--example', id, '--examples-repo', path.resolve(local), '--no-install'], { cwd: root, stdout() {} })
    const dir = path.join(root, name)
    const pkg = readJson(path.join(dir, 'package.json'))
    assert.ok(fs.existsSync(path.join(dir, pkg.gea.entry)), id)
    for (const spec of Object.values({ ...pkg.dependencies, ...pkg.devDependencies })) {
      assert.doesNotMatch(spec, /^(file|workspace):/, id)
    }
  }
  t.diagnostic(`Scaffolded ${apps.length} apps`)
})

test('a remote sibling icon is copied as a regular file', live, async (t) => {
  const { root } = createFixture(t)
  await runCreateGeastack(['mesh', '--example', 'three-batched-mesh', '--no-install'], { cwd: root, stdout() {} })
  assert.ok(fs.lstatSync(path.join(root, 'mesh/icons/icon-source.png')).isFile())
})

for (const id of ['bubble-grid', 'waveshare/epaper-1.69-er2/er2-check']) {
  test(`Waveshare quick start installs and typechecks ${id}`, live, async (t) => {
    const { root } = createFixture(t)
    const name = id.split('/').at(-1)
    await runCreateGeastack([name, '--example', id, '--no-install', '--yes'], { cwd: root, stdout() {} })
    const cwd = path.join(root, name)
    const pkg = readJson(path.join(cwd, 'package.json'))
    assert.equal(pkg.gea.id, name)
    assert.ok(pkg.gea.targets.esp32)
    if (name === 'bubble-grid') assert.ok(pkg.gea.targets.rp2350)
    for (const args of [['install'], ['run', 'check']]) {
      execFileSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
    }
  })
}
