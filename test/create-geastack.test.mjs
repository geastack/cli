import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { CliError, ExitCode } from '../src/errors.mjs'
import { runCreateGeastack } from '../src/create-geastack.mjs'
import { runGea } from '../src/gea.mjs'
import { cliRoot, createFixture, readJson, scriptedPrompt } from './helpers/fixture.mjs'

const cliPackage = readJson(path.join(cliRoot, 'package.json'))
const expectedCliDependency = `^${cliPackage.version}`
const expectedCoreDependency = cliPackage.starterDependencies['@geastack/core']
const expectedTargetsDependency = cliPackage.dependencies['@geastack/targets']

test('create-geastack scaffolds a valid app manifest', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-'))
  const out = []

  await runCreateGeastack(['Hello Panel', '--dir', tmp, '--targets=web,macos'], {
    cwd: tmp,
    stdout: (line) => out.push(line)
  })

  const packageJson = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'))
  assert.equal(packageJson.gea.id, 'hello-panel')
  assert.equal(packageJson.gea.name, 'Hello Panel')
  assert.equal(packageJson.gea.targets.web, true)
  assert.equal(packageJson.gea.targets.macos, true)
  assert.equal(packageJson.gea.targets.esp32, false)
  assert.equal(packageJson.gea.targets.rp2350, false)
  assert.equal(packageJson.gea.targets.android, false)
  assert.equal('runtime' in packageJson.gea, false)
  assert.equal(packageJson.dependencies['@geastack/core'], expectedCoreDependency)
  assert.equal(packageJson.dependencies['@geastack/cli'], expectedCliDependency)
  assert.equal('@geastack/targets' in packageJson.dependencies, false, 'web and desktop apps do not need the targets package')
  assert.equal(packageJson.dependencies['@geastack/apple'], cliPackage.starterDependencies['@geastack/apple'], 'a macOS app builds through @geastack/apple')
  assert.equal(fs.existsSync(path.join(tmp, 'src/index.tsx')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'src/App.tsx')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'tsconfig.json')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'vite.web.config.ts')), true)
  assert.match(fs.readFileSync(path.join(tmp, '.gitignore'), 'utf8'), /^\.env$/m)
  assert.deepEqual(readJson(path.join(tmp, '.gea/boards.json')), {})
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /bundled starter: `Component Counter`/)
  assert.match(out.join('\n'), /Created Hello Panel/)
  assert.match(out.join('\n'), /npx gea setup/)
})

test('the default starter derives its embedded entry and BLE OTA configuration', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-'))

  await runCreateGeastack([
    'Component Counter',
    '--dir', tmp,
    '--no-install'
  ], { cwd: tmp, stdout: () => {} })

  const packageJson = readJson(path.join(tmp, 'package.json'))
  assert.equal(packageJson.gea.entry, 'src/index.tsx')
  assert.deepEqual(packageJson.gea.ota, { ble: true })
  assert.equal(packageJson.gea.targets.esp32, true)
  assert.equal(packageJson.gea.targets.web, false)
  assert.equal(fs.existsSync(path.join(tmp, 'src/index.tsx')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'src/App.tsx')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'src/styles.css')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'assets/fonts/Inter-Regular.ttf')), true, 'the counter starter ships its font')
  assert.equal(fs.existsSync(path.join(tmp, 'index.html')), false)
  assert.equal(fs.existsSync(path.join(tmp, 'vite.config.ts')), false)
  assert.equal(packageJson.scripts.build, undefined)
  assert.equal(packageJson.dependencies['@geastack/core'], expectedCoreDependency)
  assert.equal(packageJson.dependencies['@geastack/targets'], expectedTargetsDependency)
  assert.match(packageJson.dependencies['@geastack/core'], /^\^\d/, 'a real version, never a bare caret')
})

test('the guided blank application asks for its target and ESP32 update method', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-blank-'))
  const prompt = scriptedPrompt([
    '1',
    '2',
    ''
  ])

  await runCreateGeastack([
    'Device Dashboard',
    '--dir', tmp,
    '--no-install'
  ], { cwd: tmp, stdout: () => {}, prompt })

  const packageJson = readJson(path.join(tmp, 'package.json'))
  assert.equal(packageJson.gea.entry, 'src/index.tsx')
  assert.equal(packageJson.gea.targets.esp32, true)
  assert.equal(packageJson.gea.targets.web, false)
  assert.deepEqual(packageJson.gea.ota, { ble: true })
  assert.equal(packageJson.dependencies['@geastack/targets'], expectedTargetsDependency)
  assert.equal(fs.existsSync(path.join(tmp, 'src/index.tsx')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'src/styles.css')), true)
  assert.equal(fs.existsSync(path.join(tmp, 'assets/fonts/Inter-Regular.ttf')), true, 'blank apps ship the font their css declares')
  assert.match(fs.readFileSync(path.join(tmp, 'src/styles.css'), 'utf8'), /@font-face/)
  assert.match(fs.readFileSync(path.join(tmp, 'src/index.tsx'), 'utf8'), /class App extends ReactiveComponent/, 'mount takes a component class, and the elements must be Gea intrinsics')
  assert.equal(fs.existsSync(path.join(tmp, 'index.html')), false)
  assert.equal(fs.existsSync(path.join(tmp, 'vite.config.ts')), false)
  const tsconfig = readJson(path.join(tmp, 'tsconfig.json'))
  assert.equal('jsxImportSource' in tsconfig.compilerOptions, false, 'the firmware compiler rejects @geajs/core as JSX source')
  assert.deepEqual(tsconfig.compilerOptions.lib, ['ES2022'])
  assert.match(fs.readFileSync(path.join(tmp, '.gitignore'), 'utf8'), /^\.gea\/build\/$/m)
  assert.match(prompt.questions.join('\n'), /Where should this application run\?/)
  assert.match(prompt.questions.join('\n'), /Enable wireless firmware updates over Bluetooth\?/)
})

test('create-geastack uses explicit id, display name, and core dependency', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-'))

  await runCreateGeastack([
    'ignored-name',
    '--dir',
    tmp,
    '--id',
    'Factory Console',
    '--name',
    'Factory Control',
    '--core-dependency',
    'workspace:*',
    '--cli-dependency',
    'workspace:*',
    '--starter',
    'empty'
  ], { cwd: tmp, stdout: () => {} })

  const packageJson = readJson(path.join(tmp, 'package.json'))
  assert.equal(packageJson.name, 'gea-factory-console')
  assert.equal(packageJson.gea.id, 'factory-console')
  assert.equal(packageJson.gea.name, 'Factory Control')
  assert.equal(packageJson.dependencies['@geastack/core'], 'workspace:*')
  assert.equal(packageJson.dependencies['@geastack/cli'], 'workspace:*')
  assert.match(fs.readFileSync(path.join(tmp, 'src/index.tsx'), 'utf8'), /Factory Control/)
})

test('create-geastack gives an iOS app the Apple package and the iOS commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-ios-'))
  await runCreateGeastack(['Phone', '--dir', tmp, '--targets=ios'], { cwd: tmp, stdout: () => {} })
  const packageJson = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'))
  assert.equal(packageJson.gea.targets.ios, true)
  assert.equal(packageJson.dependencies['@geastack/apple'], cliPackage.starterDependencies['@geastack/apple'])
  assert.equal('@geastack/targets' in packageJson.dependencies, false)
  assert.equal('@geastack/windows' in packageJson.dependencies, false)
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /npx gea build --target ios/)
})

test('create-geastack gives a tvOS app the Apple package and the tvOS commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-tvos-'))
  await runCreateGeastack(['Lounge', '--dir', tmp, '--targets=tvos'], { cwd: tmp, stdout: () => {} })
  const packageJson = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'))
  assert.equal(packageJson.gea.targets.tvos, true)
  assert.equal(packageJson.dependencies['@geastack/apple'], cliPackage.starterDependencies['@geastack/apple'])
  assert.equal('@geastack/targets' in packageJson.dependencies, false)
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /npx gea build --target tvos/)
})

test('create-geastack gives a watchOS app the Apple package and the watchOS commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-watchos-'))
  await runCreateGeastack(['Wrist', '--dir', tmp, '--targets=watchos'], { cwd: tmp, stdout: () => {} })
  const packageJson = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'))
  assert.equal(packageJson.gea.targets.watchos, true)
  assert.equal(packageJson.dependencies['@geastack/apple'], cliPackage.starterDependencies['@geastack/apple'])
  assert.equal('@geastack/targets' in packageJson.dependencies, false)
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /npx gea build --target watchos/)
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /npx gea run --target watchos/)
})

test('create-geastack always defaults to registry dependencies', async (t) => {
  const fixture = createFixture(t)
  const targetDir = path.join(fixture.root, 'generated-app')

  await runCreateGeastack(['generated-app', '--dir', targetDir], {
    cwd: fixture.root,
    stdout: () => {}
  })

  const packageJson = readJson(path.join(targetDir, 'package.json'))
  assert.equal(packageJson.dependencies['@geastack/core'], expectedCoreDependency)
  assert.equal(packageJson.dependencies['@geastack/cli'], expectedCliDependency)
  assert.equal(packageJson.gea.targets.esp32, true)
  assert.equal(packageJson.gea.targets.rp2350, false)
  assert.equal(packageJson.gea.targets.android, false)
  assert.equal('runtime' in packageJson.gea, false)
})

test('create-geastack can interactively fetch a rich GitHub example', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-example-'))
  const out = []
  const prompt = scriptedPrompt([
    '2',
    'watch'
  ])

  await runCreateGeastack([
    'Example App',
    '--dir',
    tmp,
    '--no-install',
    '--examples-repo',
    path.join(cliRoot, '..', 'examples')
  ], {
    cwd: tmp,
    stdout: (line) => out.push(line),
    prompt
  })

  const packageJson = readJson(path.join(tmp, 'package.json'))
  assert.equal(packageJson.name, 'gea-example-app')
  assert.equal(packageJson.gea.id, 'example-app')
  assert.equal(packageJson.gea.name, 'Example App')
  assert.equal(packageJson.gea.entry, 'index.tsx')
  assert.equal(packageJson.gea.targets.esp32, true)
  assert.equal(packageJson.dependencies['@geastack/cli'], expectedCliDependency)
  assert.match(fs.readFileSync(path.join(tmp, 'index.tsx'), 'utf8'), /watch\.init/)
  assert.match(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /Started from GitHub example: `Watch`/)
  assert.match(prompt.questions.join('\n'), /What do you want to build\?/)
  assert.match(prompt.questions.join('\n'), /Example application/)
  assert.match(prompt.questions.join('\n'), /Example to copy/)
  assert.match(prompt.questions.join('\n'), /Component Counter/, 'the bundled counter is part of the gallery')
  assert.doesNotMatch(prompt.questions.join('\n'), /Embedded component counter/, 'the top menu offers blank or example only')
  assert.match(out.join('\n'), /Example: fetched Watch/)
})

test('create-geastack installs dependencies by default in interactive terminals', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-install-'))
  const out = []
  const prompt = scriptedPrompt(['2', 'counter'])

  await runCreateGeastack(['Panel', '--dir', tmp, '--dry-run'], {
    cwd: tmp,
    stdout: (line) => out.push(line),
    prompt
  })

  const text = out.join('\n')
  assert.match(text, /Installing npm dependencies/)
  assert.match(text, /npm install/)
  assert.match(text, /Next: cd .* && npx gea setup/)
  assert.doesNotMatch(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /npm install/)
})

test('create-geastack can fetch a named rich example from a local repo path non-interactively', async (t) => {
  const fixture = createFixture(t)
  const targetDir = path.join(fixture.root, 'watch-copy')

  await runCreateGeastack([
    'watch-copy',
    '--dir',
    targetDir,
    '--starter',
    'example',
    '--example',
    'watch',
    '--examples-repo',
    path.join(cliRoot, '..', 'examples')
  ], {
    cwd: fixture.root,
    stdout: () => {}
  })

  const packageJson = readJson(path.join(targetDir, 'package.json'))
  assert.equal(packageJson.gea.id, 'watch-copy')
  assert.equal(packageJson.gea.name, 'Watch Copy')
  assert.equal(packageJson.gea.targets.esp32, true)
  assert.equal(packageJson.gea.targets.web, true)
  assert.match(fs.readFileSync(path.join(targetDir, 'index.tsx'), 'utf8'), /watch\.init/)
})

test('--example alone picks the example starter', async (t) => {
  const fixture = createFixture(t)
  const targetDir = path.join(fixture.root, 'watch-alone')

  await runCreateGeastack([
    'watch-alone',
    '--dir', targetDir,
    '--example', 'watch',
    '--examples-repo', path.join(cliRoot, '..', 'examples')
  ], { cwd: fixture.root, stdout: () => {} })

  assert.match(fs.readFileSync(path.join(targetDir, 'index.tsx'), 'utf8'), /watch\.init/)
  await assert.rejects(
    runCreateGeastack(['watch-blank', '--dir', path.join(fixture.root, 'watch-blank'), '--starter', 'blank', '--example', 'watch'], {
      cwd: fixture.root,
      stdout: () => {}
    }),
    (error) => error instanceof CliError && error.exitCode === ExitCode.usage && /cannot be combined/.test(error.message)
  )
})

test('a copied example brings the shared fonts it references', async (t) => {
  const fixture = createFixture(t)
  const targetDir = path.join(fixture.root, 'counter-copy')

  await runCreateGeastack([
    'counter-copy',
    '--dir', targetDir,
    '--example', 'counter-jsx',
    '--examples-repo', path.join(cliRoot, '..', 'examples')
  ], { cwd: fixture.root, stdout: () => {} })

  const css = fs.readFileSync(path.join(targetDir, 'components/App.css'), 'utf8')
  assert.doesNotMatch(css, /\.\.\/\.\.\/\.\.\/assets/, 'no reference may leave the project')
  assert.match(css, /url\('\.\.\/assets\/fonts\/Inter-Regular\.ttf'\)/)
  assert.equal(fs.existsSync(path.join(targetDir, 'assets/fonts/Inter-Regular.ttf')), true)
  assert.equal(fs.existsSync(path.join(targetDir, 'assets/fonts/BebasNeue-Regular.ttf')), true)
})

test('a copied example keeps the build settings of its targets', async (t) => {
  const fixture = createFixture(t)
  const targetDir = path.join(fixture.root, 'balls')
  const examplesRepo = path.join(fixture.root, 'examples')
  const esp32 = { build: { compiler: { numberPrecision: 'float32' } } }
  const rp2350 = { boards: { 'rp2350-tufty-2350': { cssDevicePixelRatio: 1 } } }
  const exampleDir = path.join(examplesRepo, 'apps/bouncing-balls-jsx')
  const out = []
  fs.mkdirSync(exampleDir, { recursive: true })
  fs.writeFileSync(path.join(exampleDir, 'index.tsx'), 'export {}')
  fs.writeFileSync(path.join(exampleDir, 'package.json'), JSON.stringify({
    gea: { id: 'bouncing-balls-jsx', entry: 'index.tsx', targets: { web: true, esp32, rp2350, android: { enabled: false } } }
  }))

  await runCreateGeastack([
    'balls',
    '--dir', targetDir,
    '--example', 'bouncing-balls-jsx',
    '--examples-repo', examplesRepo
  ], { cwd: fixture.root, stdout: (line) => out.push(line) })

  const packageJson = readJson(path.join(targetDir, 'package.json'))
  assert.deepEqual(packageJson.gea.targets, {
    web: true,
    esp32,
    rp2350,
    geaos: false,
    macos: false,
    ios: false,
    tvos: false,
    watchos: false,
    android: false,
    windows: false
  })
  assert.equal(packageJson.dependencies['@geastack/targets'], expectedTargetsDependency)
  assert.match(out.join('\n'), /npx gea setup/)
})

test('create-geastack requires an example id for non-interactive example starters', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-'))

  await assert.rejects(
    runCreateGeastack(['needs-example', '--dir', tmp, '--starter', 'example'], { cwd: tmp, stdout: () => {} }),
    (error) => error instanceof CliError && error.exitCode === ExitCode.usage && /requires --example/.test(error.message)
  )
})

test('create-geastack accepts explicit dependency versions', async (t) => {
  const fixture = createFixture(t)
  const targetDir = path.join(fixture.root, 'versioned-app')

  await runCreateGeastack(['versioned-app', '--dir', targetDir, '--core-dependency=0.1.2', '--cli-dependency=0.1.0'], {
    cwd: fixture.root,
    stdout: () => {}
  })

  const packageJson = readJson(path.join(targetDir, 'package.json'))
  assert.equal(packageJson.dependencies['@geastack/core'], '0.1.2')
  assert.equal(packageJson.dependencies['@geastack/cli'], '0.1.0')
})

test('create-geastack rejects missing and unsluggable names with usage exit code', async () => {
  await assert.rejects(
    runCreateGeastack([], { stdout: () => {} }),
    (error) => error instanceof CliError && error.exitCode === ExitCode.usage && /requires an app name/.test(error.message)
  )

  await assert.rejects(
    runCreateGeastack(['!!!'], { stdout: () => {} }),
    (error) => error instanceof CliError && error.exitCode === ExitCode.usage && /valid app id/.test(error.message)
  )
})

test('create-geastack protects non-empty directories unless --force is passed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-'))
  fs.writeFileSync(path.join(tmp, 'existing.txt'), 'keep me')

  await assert.rejects(
    runCreateGeastack(['blocked', '--dir', tmp], { cwd: tmp, stdout: () => {} }),
    (error) => error instanceof CliError && error.exitCode === ExitCode.usage && /not empty/.test(error.message)
  )

  await runCreateGeastack(['blocked', '--dir', tmp, '--force'], { cwd: tmp, stdout: () => {} })
  assert.equal(fs.existsSync(path.join(tmp, 'existing.txt')), true)
  assert.equal(readJson(path.join(tmp, 'package.json')).gea.id, 'blocked')
})

test('create-geastack help prints usage', async () => {
  const out = []
  const code = await runCreateGeastack(['--help'], { stdout: (line) => out.push(line) })

  assert.equal(code, 0)
  assert.match(out.join('\n'), /create-geastack <name>/)
})

test('a web-only app is pointed at gea dev, not at the board setup wizard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-create-web-'))
  const out = []

  await runCreateGeastack(['Web Panel', '--dir', tmp, '--starter', 'blank', '--targets=web', '--no-install'], {
    cwd: tmp,
    stdout: (line) => out.push(line)
  })

  assert.match(out.join('\n'), /Next: cd .* && npm install && npx gea dev/)
  assert.doesNotMatch(out.join('\n'), /gea setup/)
  assert.doesNotMatch(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8'), /gea setup/)
})

test('a direct example uses the folder manifest without opening the picker', async (t) => {
  const { root } = createFixture(t)
  const repo = path.join(root, 'source')
  const dir = path.join(repo, 'apps/fresh/src')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, '../package.json'), JSON.stringify({
    gea: { name: 'Fresh', entry: 'src/main.ts', targets: { web: true, esp32: { prebuild: 'node build.mjs' } } }
  }))
  fs.writeFileSync(path.join(dir, '../tsconfig.json'), JSON.stringify({ include: ['**/*.ts'], exclude: ['dist'] }))
  fs.writeFileSync(path.join(dir, 'main.ts'), "import { x } from '../../other/lib'")
  fs.mkdirSync(path.join(repo, 'apps/other'))
  fs.writeFileSync(path.join(repo, 'apps/other/lib.ts'), "export { x } from './value'")
  fs.writeFileSync(path.join(repo, 'apps/other/value.ts'), 'export const x = 1')
  const io = { cwd: root, stdout() {}, env: { ...process.env, GEA_EXAMPLES_REPO: repo } }
  await runCreateGeastack(['fresh-copy', '--example', 'fresh', '--no-install'], io)
  const app = path.join(root, 'fresh-copy')
  const manifest = readJson(path.join(app, 'package.json')).gea
  assert.deepEqual(readJson(path.join(app, 'tsconfig.json')).exclude, ['dist', 'vite.web.config.ts'])
  assert.equal(manifest.entry, 'src/main.ts')
  assert.equal(manifest.targets.esp32.prebuild, 'node build.mjs')
  assert.match(fs.readFileSync(path.join(app, 'src/main.ts'), 'utf8'), /from '..\/apps\/other\/lib'/)
  assert.equal(fs.readFileSync(path.join(app, 'apps/other/value.ts'), 'utf8'), 'export const x = 1')
  await assert.rejects(runCreateGeastack(['missing', '--example', 'gone'], io), /apps\/gone\/package.json/)
  assert.equal(fs.existsSync(path.join(root, 'missing')), false)
  await runCreateGeastack(['offline', '--example', 'counter', '--no-install'], io)
  assert.ok(fs.existsSync(path.join(root, 'offline/src/App.tsx')))
})
