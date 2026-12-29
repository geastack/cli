import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { fail, ExitCode } from '../errors.mjs'
import { projectScene } from './project.mjs'

export async function compileComponent(app, out, env) {
  const req = createRequire(path.join(app.root, 'package.json'))
  const core = req.resolve('@geastack/core/package.json')
  const { resolveAppGeaVitePlugin } = await import(
    pathToFileURL(path.join(path.dirname(core), 'scripts/gea-vite-plugin-resolution.mjs'))
  )
  const { geaPlugin } = await import(pathToFileURL(resolveAppGeaVitePlugin(app.root, core)))
  const { build } = await import(pathToFileURL(req.resolve('vite')))
  const { projectClassModule, loadSceneIr, parseTemplateRoot } = await import(
    pathToFileURL(req.resolve('@geastack/geatsc-plugin-gea/class-module'))
  )
  const result = await build({
    root: app.root,
    configFile: false,
    logLevel: 'error',
    plugins: [geaPlugin({ ir: { enabled: true } })],
    build: {
      write: false,
      minify: false,
      cssMinify: false,
      lib: { entry: path.resolve(app.root, app.entry), formats: ['es'], fileName: () => 'index.js' },
      rollupOptions: { external: ['@geastack/core'] }
    }
  })
  const assets = [result]
    .flat()
    .flatMap((b) => b.output)
    .filter((a) => a.type === 'asset')
  const ir = assets.find((a) => a.fileName === 'gea-ir.json')
  if (!ir) fail('Gea Vite plugin produced no gea-ir.json', ExitCode.buildFailed)
  fs.mkdirSync(out, { recursive: true })
  const file = path.join(out, 'gea-ir.json')
  fs.writeFileSync(file, ir.source)
  const graph = loadSceneIr ? loadSceneIr(file) : JSON.parse(ir.source)
  const standalone =
    graph.components.length === 1 &&
    graph.components[0].reactiveState &&
    !graph.stores.length &&
    graph.components[0].template.slots.every((s) => ['text', 'event'].includes(s.kind))
  if (!standalone && !parseTemplateRoot)
    fail('Update @geastack/geatsc-plugin-gea for InkApp component trees.', ExitCode.missingDependency)
  const { tree, source, trees, frame } = standalone
    ? projectClassModule(graph)
    : projectScene(
        graph,
        path.resolve(app.root, app.entry),
        out,
        await import(pathToFileURL(path.join(path.dirname(core), 'scripts/gea-bundle-type-hints.mjs'))),
        parseTemplateRoot
      )
  const entry = path.join(out, 'view.ts')
  fs.writeFileSync(entry, source)
  const bin = env.GEA_GEATSC_BIN || 'geatsc'
  const compiled = spawnSync(bin, ['compile', entry, '--no-project', '--target', 'lua', '--out-dir', out], {
    env,
    encoding: 'utf8'
  })
  if (compiled.error)
    fail('InkApp needs geatsc on PATH: ' + compiled.error.message, ExitCode.missingDependency)
  if (compiled.status !== 0) fail(compiled.stderr || compiled.stdout || 'geatsc failed', ExitCode.buildFailed)
  const lua = fs.readFileSync(path.join(out, 'view.lua'), 'utf8')
  return {
    tree,
    trees,
    frame,
    lua,
    styles: assets.filter((a) => a.fileName.endsWith('.css')).map((a) => a.source)
  }
}
