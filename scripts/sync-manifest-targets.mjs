// These standalone tools must also work without a sibling CLI checkout.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/manifest-targets.mjs', import.meta.url), 'utf8')
const generated = '// Generated from cli/src/manifest-targets.mjs by node cli/scripts/sync-manifest-targets.mjs --write\n' + source
for (const directory of ['compiler/scripts', 'companion/examples/gea-companion/scripts', 'gea-embedded/examples/gea-companion/scripts']) {
  const file = new URL(`../../${directory}/manifest-targets.mjs`, import.meta.url)
  if (!existsSync(new URL('.', file))) continue
  if (process.argv.includes('--write')) writeFileSync(file, generated)
  else if (readFileSync(file, 'utf8') !== generated) throw new Error(`Outdated ${file.pathname}. Run node cli/scripts/sync-manifest-targets.mjs --write`)
}
