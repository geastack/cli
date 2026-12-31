import { discoverAppsInRoot, normalizeTargets } from './manifest.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { ExitCode, fail } from './errors.mjs'
import { exists, readJson } from './fs-utils.mjs'

const defaultExamplesRepo = 'https://github.com/geastack/examples.git'
const defaultExamplesRef = 'main'

const excludedNames = new Set([
  '.git',
  '.gea',
  'dist',
  'build',
  'coverage',
  'test',
  '__tests__',
  'node_modules',
  '.turbo',
  '.next',
  'vitest.config.ts',
  'vitest.config.js',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock'
])

export function discoverBundledStarters(ctx) {
  const startersRoot = path.join(ctx.cliPackageRoot, 'starters')
  const catalogPath = path.join(startersRoot, 'catalog.json')
  if (!exists(catalogPath)) return []
  const catalog = readJson(catalogPath)
  const entries = Array.isArray(catalog) ? catalog : catalog.starters || []
  return entries.flatMap((entry) => bundledStarterFromCatalogEntry(entry, startersRoot))
    .sort((a, b) => a.name.localeCompare(b.name))
}

// A short name addresses apps/<name>. Groups in Examples are one level deep.
// A longer path names an organization repository followed by its app folder.
export function exampleLocation(id) {
  if (typeof id !== 'string') fail('--example requires an app name or path.', ExitCode.usage)
  const parts = id.split('/')
  if (!parts.every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part))) {
    fail(`Invalid example path '${id}'. Use an app name, group/app or repository/board/app.`, ExitCode.usage)
  }
  if (parts.length <= 2) return { repo: defaultExamplesRepo, path: `apps/${id}` }
  const [repo, ...dirs] = parts
  return { repo: `https://github.com/geastack/${repo}.git`, path: dirs.join('/') }
}

export function discoverGithubExamples(root) {
  const apps = path.resolve(root, 'apps')
  return discoverAppsInRoot(root)
    .filter((app) => isInside(app.root, apps))
    .map((app) => ({
      id: path.relative(apps, app.root).split(path.sep).join('/'),
      name: app.name,
      targets: app.targets,
      description: app.manifest.description || app.manifest.launcher?.description || app.packageJson.description || targetSummary(app.targets)
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

export function copyStarterFiles(sourceDir, targetDir, root = sourceDir, materialize = exists) {
  fs.cpSync(sourceDir, targetDir, {
    recursive: true,
    dereference: true,
    filter(file) {
      if (file !== sourceDir && excludedNames.has(path.basename(file))) return false
      if (!fs.lstatSync(file).isSymbolicLink()) return true
      // An icon can link to another app. Copy its contents before the
      // temporary checkout goes away, but never follow a link outside it.
      const linked = path.resolve(path.dirname(file), fs.readlinkSync(file))
      if (!isInside(linked, root) || !materialize(linked) ||
          !isInside(fs.realpathSync(linked), root) || !fs.statSync(linked).isFile()) {
        fail(`Invalid starter file link: ${path.relative(sourceDir, file)}`, ExitCode.usage)
      }
      return true
    }
  })
}

// Copy the files reached by relative references outside an example, including
// extensionless imports of shared TypeScript. Keep the repository layout for
// those files so their own relative references still work.
const relativeReference = /(['"(])(\.\.?\/[^'"()\s]+)(?=['")])/g
const moduleSuffixes = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js']

function vendorSharedFiles(source, target, root, materialize) {
  const localPath = (file) => path.join(target, path.relative(isInside(file, source) ? source : root, file))
  const pending = new Set(listFiles(source))
  const modules = path.join(root, 'node_modules')
  const imports = new Map()
  const scripts = []
  for (const original of pending) {
    const file = localPath(original)
    if (!isInside(original, source)) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.copyFileSync(original, file)
    }
    const config = path.basename(file) === 'tsconfig.json'
    if (!config && !/\.(css|tsx?|[cm]?jsx?|html)$/.test(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    const rewritten = text.replace(relativeReference, (match, quote, reference) => {
      const resolved = path.resolve(path.dirname(original), reference)
      if (config) {
        if (!isInside(resolved, modules)) return match
        return quote + path.relative(path.dirname(file), path.join(target, 'node_modules', path.relative(modules, resolved))).split(path.sep).join('/')
      }
      if (!isInside(resolved, root) || (isInside(resolved, source) && isInside(original, source))) return match
      const dep = moduleSuffixes.map((ext) => resolved + ext).find((candidate) =>
        materialize(candidate) && fs.statSync(candidate).isFile())
      if (!dep || !isInside(fs.realpathSync(dep), root)) return match
      pending.add(dep)
      let local = path.relative(path.dirname(file), localPath(resolved)).split(path.sep).join('/')
      if (!local.startsWith('.')) local = './' + local
      if (local !== reference) imports.set(reference, local)
      return quote + local
    })
    if (rewritten !== text) fs.writeFileSync(file, rewritten)
    if (/\.test\.[cm]?js$/.test(file)) scripts.push(file)
  }
  // Test module maps use the source's import specifier as a key.
  for (const file of scripts) {
    const text = fs.readFileSync(file, 'utf8')
    const updated = text.replace(/\[(['"])(\.\.\/[^'"]+)\1\]/g, (match, quote, key) =>
      imports.has(key) ? '[' + quote + imports.get(key) + quote + ']' : match)
    if (updated !== text) fs.writeFileSync(file, updated)
  }
}

function listFiles(dir) {
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (excludedNames.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

export function formatStarterChoice(starter) {
  const targets = targetBadge(starter.targets)
  return `${starter.name} - ${starter.description}${targets ? ` [${targets}]` : ''}`
}

// Keep the picker and its selected app on the same revision. A direct request
// skips the manifest scan entirely, including when using a local source.
export async function withExampleRepository(id, options, use) {
  const location = id ? exampleLocation(id) : null
  const repo = options.repo || location?.repo || defaultExamplesRepo
  const ref = options.ref || defaultExamplesRef
  const local = path.resolve(options.cwd, repo)
  if (isDirectory(local)) return use(fs.realpathSync(local), () => exists)
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gea-example-')))
  try {
    runGit(['clone', '--depth', '1', '--filter=blob:none', '--sparse', '--branch', ref, '--', repo, tmp], options)
    const checkout = (...patterns) => runGit(['-C', tmp, 'sparse-checkout', 'set', '--no-cone', ...patterns], options)
    if (!id) checkout('/apps/*/package.json', '/apps/*/*/package.json')
    return await use(tmp, (folder) => {
      checkout(`/${folder}/`)
      if (options.dryRun) return
      // The index also lists blobs outside the sparse checkout. Only fetch
      // shared files the selected app actually references.
      const tracked = new Set(runGit(['-C', tmp, 'ls-files', '-z'], options, true).split('\0'))
      return (file) => {
        if (exists(file)) return true
        const relative = path.relative(tmp, file).split(path.sep).join('/')
        if (!tracked.has(relative)) return false
        runGit(['-C', tmp, 'sparse-checkout', 'add', '/' + relative], options)
        return exists(file)
      }
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

export function copyExample(root, folder, targetDir, materialize) {
  const source = path.join(root, folder)
  const manifest = path.join(source, 'package.json')
  if (!exists(manifest) || !isInside(fs.realpathSync(manifest), fs.realpathSync(root))) {
    fail(`No Gea example at '${folder}'. Expected ${folder}/package.json.`, ExitCode.usage)
  }
  const pkg = readJson(manifest)
  if (!pkg.gea || typeof pkg.gea !== 'object') fail(`Missing gea manifest in ${folder}/package.json.`, ExitCode.usage)
  const entry = pkg.gea.entry || 'index.tsx'
  if (typeof entry !== 'string') fail(`Invalid gea.entry in ${folder}/package.json.`, ExitCode.usage)
  const file = path.resolve(source, entry)
  if (!isInside(file, source) || !exists(file) || !fs.statSync(file).isFile() ||
      !isInside(fs.realpathSync(file), fs.realpathSync(source))) {
    fail(`Invalid or missing example entry '${entry}' in ${folder}.`, ExitCode.usage)
  }
  if (isInside(targetDir, source)) fail('Create the app outside its source folder.', ExitCode.usage)
  copyStarterFiles(source, targetDir, root, materialize)
  vendorSharedFiles(source, targetDir, root, materialize)
  return { name: pkg.gea.name || pkg.name || path.basename(folder), entry }
}

function targetSummary(targets = {}) {
  const enabled = targetBadge(targets)
  return enabled ? `Targets: ${enabled}` : 'Working Gea example'
}

function targetBadge(targets = {}) {
  return Object.entries(normalizeTargets(targets))
    .filter(([, enabled]) => enabled)
    .map(([key]) => key)
    .join(', ')
}

function bundledStarterFromCatalogEntry(entry, startersRoot) {
  if (!entry || typeof entry !== 'object') return []
  const root = path.resolve(startersRoot, entry.path || '')
  if (!isInside(root, startersRoot)) return []
  const starterEntry = entry.entry || 'index.tsx'
  if (!exists(path.join(root, starterEntry))) return []
  const packageJson = readOptionalJson(path.join(root, 'package.json'))
  const targets = entry.targets && typeof entry.targets === 'object' ? entry.targets : packageJson.gea?.targets || {}
  const description = entry.description || packageJson.gea?.description || packageJson.gea?.launcher?.description || packageJson.description || targetSummary(targets)
  const manifest = {
    ...(packageJson.gea || {}),
    description,
    entry: starterEntry,
    runtime: entry.runtime || packageJson.gea?.runtime || 'gea',
    targets
  }
  return [{
    id: String(entry.id || packageJson.gea?.id || ''),
    name: String(entry.name || packageJson.gea?.name || entry.id || ''),
    description: manifest.description,
    root,
    source: 'bundled',
    entry: manifest.entry,
    runtime: manifest.runtime,
    targets,
    manifest,
    packageJson
  }].filter((starter) => starter.id && starter.name)
}

function readOptionalJson(filePath) {
  if (!exists(filePath)) return {}
  try {
    return readJson(filePath)
  } catch {
    return {}
  }
}

function isInside(child, parent) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function isDirectory(filePath) {
  try {
    return fs.statSync(filePath).isDirectory()
  } catch {
    return false
  }
}

function runGit(args, options, capture = false) {
  if (options.dryRun) {
    options.stdout?.(['git', ...args].join(' '))
    return
  }
  const result = spawnSync('git', args, {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed with exit code ${result.status ?? 1}`)
  return result.stdout
}
