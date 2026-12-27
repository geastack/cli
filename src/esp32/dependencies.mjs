import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export function selectDependencies(catalog, capabilities) {
  const dependencies = {}
  for (const [name, entry] of Object.entries(catalog)) {
    if (entry.when.some(capability => capabilities[capability] === true)) {
      // This component aggregates SDKs used by the application, so their headers
      // and compile requirements must propagate beyond the aggregate itself.
      dependencies[name] = { ...entry.dependency, require: 'public' }
    }
  }
  return dependencies
}

// `boardCatalogFile` is a composed board's own catalog (its extension folder),
// in the same format; it adds to the base's and replaces an entry of the same
// name. `always` in an entry's `when` selects it for every app.
export function prepareCapabilityDependencies(targetDir, buildDir, capabilities, boardCatalogFile = '') {
  const file = path.join(targetDir, 'main', 'gea-dependencies.json')
  if (!existsSync(file)) {
    if (boardCatalogFile) throw new Error(`The board's own SDK components need the base's catalog, which was not found: ${file}`)
    const manifest = path.join(targetDir, 'main', 'idf_component.yml')
    if (existsSync(manifest) && readFileSync(manifest, 'utf8').includes('$GEA_EMBEDDED_CAPABILITY_')) {
      throw new Error('This target uses legacy environment-based SDK selection. Update @geastack/targets together with @geastack/cli.')
    }
    return ''
  }
  const catalog = { ...JSON.parse(readFileSync(file, 'utf8')), ...(boardCatalogFile ? JSON.parse(readFileSync(boardCatalogFile, 'utf8')) : {}) }
  const dependencies = selectDependencies(catalog, { ...capabilities, always: true })
  const directory = path.join(buildDir, 'gea_app_dependencies')
  mkdirSync(directory, { recursive: true })
  for (const [name, contents] of [
    ['idf_component.yml', JSON.stringify({ dependencies }, null, 2) + '\n'],
    ['CMakeLists.txt', 'idf_component_register()\n'],
  ]) {
    const destination = path.join(directory, name)
    if (!existsSync(destination) || readFileSync(destination, 'utf8') !== contents) writeFileSync(destination, contents)
  }
  return directory
}

// The component manager installs into <project>/managed_components and deletes
// every component there that the current solve does not use. Every build of a
// board shares that project directory, but each app solves its own
// capability-selected SDKs (gea-dependencies.json), so building one app deleted
// the SDKs another app's build had fetched, and that build's next incremental
// compile failed on missing sources (esp_websocket_client.h, esp_h264 ...).
// Each build keeps its own managed components in its binary directory; the
// project's managed_components is a link to the build being configured or
// built. Callers hold the heavy-build lock, which serializes ESP32 builds.
export function bindManagedComponents(targetDir, binaryDir) {
  const link = path.join(targetDir, 'managed_components')
  const own = path.join(binaryDir, 'managed_components')
  let current = null
  try {
    current = lstatSync(link)
  } catch {}
  if (current?.isSymbolicLink()) {
    if (path.resolve(targetDir, readlinkSync(link)) === path.resolve(own) && existsSync(own)) return own
    unlinkSync(link)
  } else if (current) {
    // A shared directory from before this scheme: adopt it for this build,
    // else drop it (the component manager downloads again from its cache).
    if (!existsSync(own)) {
      mkdirSync(binaryDir, { recursive: true })
      renameSync(link, own)
    } else {
      rmSync(link, { recursive: true, force: true })
    }
  }
  mkdirSync(own, { recursive: true })
  symlinkSync(own, link, 'junction')
  return own
}
