import path from 'node:path'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// The compiler plugins an app's dependencies ship: each such package exports
// its plugin as "./geatsc-plugin", and an app that depends on the package has
// already said it wants it. Returns { name, file } for each, in manifest order.
export function dependencyGeatscPlugins(appRoot) {
  let manifest = {}
  try {
    manifest = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'))
  } catch {
    return []
  }
  const require = createRequire(path.join(appRoot, 'package.json'))
  const plugins = []
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    try {
      plugins.push({ name, file: require.resolve(`${name}/geatsc-plugin`) })
    } catch {
      // The package ships no plugin, which is the normal case.
    }
  }
  return plugins
}
