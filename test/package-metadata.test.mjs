import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { cliRoot, readJson } from './helpers/fixture.mjs'

test('package metadata publishes scoped public npm packages with a local gea bin', () => {
  const geaPackage = readJson(path.join(cliRoot, 'package.json'))
  const createPackage = readJson(path.join(cliRoot, 'packages/create-geastack/package.json'))

  assert.equal(geaPackage.name, '@geastack/cli')
  assert.equal(geaPackage.private, undefined)
  assert.equal(geaPackage.publishConfig.access, 'public')
  assert.equal(geaPackage.bin.gea, 'bin/gea.mjs')
  assert.equal(geaPackage.exports['./create'], './src/create-geastack.mjs')
  assert.ok(geaPackage.files.includes('starters/'))
  assert.ok(!geaPackage.files.includes('examples/'))

  assert.equal(createPackage.name, 'create-geastack')
  assert.equal(createPackage.private, undefined)
  assert.equal(createPackage.publishConfig.access, 'public')
  assert.equal(createPackage.bin['create-geastack'], 'bin/create-geastack.mjs')
  // The scaffolder is a thin bin over the CLI. Its range names a CLI that is already on npm (the lockfile
  // resolves it there), so it may trail the version being released by a patch, and must still accept it.
  const pinned = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(createPackage.dependencies['@geastack/cli'])
  assert.ok(pinned, 'create-geastack depends on a caret range of @geastack/cli')
  const [major, minor, patch] = geaPackage.version.split('.').map(Number)
  assert.deepEqual([Number(pinned[1]), Number(pinned[2])], [major, minor])
  assert.ok(major > 0 || minor > 0, 'a caret range on 0.0.x accepts one version only')
  assert.ok(Number(pinned[3]) <= patch, 'the range accepts the CLI version being released')
  assert.ok(createPackage.files.includes('bin/'))
})
