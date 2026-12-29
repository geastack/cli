import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { flag, option } from '../args.mjs'
import { fail, ExitCode } from '../errors.mjs'
import { compileComponent } from './compile.mjs'
import { layout } from './layout.mjs'
import { linkModule, minifyLua, pruneRuntime } from './compact.mjs'
import { renderScene } from './scene.mjs'
import { renderLua } from './draw.mjs'
import { packer } from './setup.mjs'

// XTOS only accepts letters. Keep a readable prefix and distinguish ids
// that would otherwise collide when punctuation and digits are removed.
export function appId(id) {
  const suffix = createHash('sha256')
    .update(id)
    .digest('hex')
    .slice(0, 10)
    .replace(/\d/g, (n) => 'ghijklmnop'[n])
  return (
    'gea' +
    id
      .toLowerCase()
      .replace(/[^a-z]/g, '')
      .slice(0, 16) +
    suffix
  )
}

export async function buildInkApp({ app, parsed, cwd, env, stdout, run }) {
  if (app.targets.inkapp === false) fail('InkApp explicitly disabled by gea.targets.inkapp.', ExitCode.usage)
  if (!/^[\w.-]+$/.test(app.id) || app.runtime !== 'gea' || app.nativeSources.length)
    fail('InkApp needs a Gea app without native sources and a filesystem-safe id.', ExitCode.usage)
  if (option(parsed, 'board'))
    fail('InkApp builds packages for stock firmware. Omit --board.', ExitCode.usage)
  const out = path.resolve(cwd, option(parsed, 'out-dir', path.join(app.root, 'dist', 'inkapp')))
  const dir = path.join(out, 'source')
  const output = path.join(out, app.id + '.xtapp')
  if (flag(parsed, 'dry-run')) {
    stdout(`InkApp: ${app.entry} -> ${output}`)
    return 0
  }
  const manifest = {
    app_id: appId(app.id),
    display_name: app.name,
    version: app.version,
    entry: 'index.lua',
    api: '2.0',
    permissions: []
  }
  // Compilation writes the staged modules, so check ownership before it starts.
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : []
  if (
    names.length &&
    (!names.includes('manifest.json') ||
      JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).app_id !== manifest.app_id)
  )
    fail('InkApp source output belongs to another app: ' + dir)
  for (const name of names) {
    if (!['manifest.json', 'index.lua', 'icon.png'].includes(name))
      fail('Unexpected file in InkApp source output: ' + name)
  }
  if (!fs.existsSync(packer)) fail('Run gea setup --target inkapp first.', ExitCode.missingDependency)
  const component = await compileComponent(app, out, env)
  const runtime = fs.readFileSync(new URL('./runtime.lua', import.meta.url), 'utf8')
  if (component.tree) layout(component.tree, component.styles)
  const closedStyles = component.trees?.every(function closed(node) {
    return !node.style && (!node.row || closed(node.row)) && (!node.children || node.children.every(closed))
  })
  const code = component.trees
    ? renderScene({ ...component, trees: structuredClone(component.trees) }, runtime)
    : await renderLua(component, runtime)
  fs.mkdirSync(dir, { recursive: true })
  // Keep the readable bundle next to view.lua, outside the XTAP source.
  fs.writeFileSync(path.join(out, 'bundle.lua'), code)
  const slots = component.trees ? new Map() : undefined
  const lua = linkModule(component.lua, slots)
  const linked = slots?.size
    ? renderScene({ ...component, lua }, runtime, slots)
    : code.replace(component.lua, () => lua)
  fs.writeFileSync(
    path.join(dir, 'index.lua'),
    minifyLua(pruneRuntime(linked), !!component.trees, closedStyles)
  )
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  const icon = app.icons[128] ?? app.icons[256] ?? app.icons[64]
  const iconPath = path.join(dir, 'icon.png')
  if (icon) fs.copyFileSync(path.resolve(app.root, icon), iconPath)
  else fs.rmSync(iconPath, { force: true })
  const result = spawnSync(
    'uv',
    [
      'run',
      '--no-project',
      '--with',
      'cryptography==51.0.1',
      '--with',
      'pillow==12.1.1',
      'python',
      '-I',
      packer,
      dir,
      '-o',
      output
    ],
    { env, encoding: 'utf8' }
  )
  if (result.error) fail('InkApp requires uv on PATH: ' + result.error.message, ExitCode.missingDependency)
  if (result.status !== 0) fail(result.stderr || 'InkApp packager failed', ExitCode.buildFailed)
  stdout(result.stdout.trim())
  if (run) {
    const args = ['tool', 'run', '--from', 'inkemu-cli==0.3.0', 'inkemu', 'window', dir]
    if (option(parsed, 'open') === false) args.push('--no-open')
    if (option(parsed, 'port')) args.push('--port', String(option(parsed, 'port')))
    const child = spawnSync('uv', args, { cwd: out, env, stdio: 'inherit' })
    if (child.error || child.status !== 0)
      fail(child.error?.message ?? 'InkApp emulator exited unsuccessfully', ExitCode.targetUnavailable)
  }
  return 0
}
