import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { findCompiler, readSdk, writeSdk } from '../src/esp32/geapp-sdk.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = path.resolve(here, '..', 'src')

test('an SDK carries the headers under its include dirs, with no absolute paths', () => {
  const flags = ['-mlongcalls', `-I${path.join(src, 'esp32')}`, `-I${src}`, `-fmacro-prefix-map=${src}=.`, '-DX=1']
  const { bytes } = writeSdk({
    sdk: { abi: 'abc', board: 'b', geaos: { version: '0.3.1', build: '761c200b7f7c' }, homeRoot: '/somewhere/home', keep: 'k.txt' },
    buildConfig: { a: 1 },
    exportsText: 'foo\nbar\n',
    compiler: '/opt/tools/xtensa-esp-elf/esp-15/xtensa-esp-elf/bin/xtensa-esp32s3-elf-g++',
    flags,
    roots: [['cli', src]]
  })
  const { meta, files } = readSdk(bytes)
  assert.equal(meta.abi, 'abc')
  assert.deepEqual(meta.sdk.geaos, { version: '0.3.1', build: '761c200b7f7c' })
  assert.equal(meta.sdk.homeRoot, '')
  assert.equal(meta.exports, 'foo\nbar\n')
  assert.equal(meta.compiler, 'xtensa-esp32s3-elf-g++')
  assert.equal(meta.compilerTool, 'xtensa-esp-elf/esp-15/xtensa-esp-elf/bin')
  assert.deepEqual(meta.flags, ['-mlongcalls', '-I@@GEASDK@@/files/cli/esp32', '-I@@GEASDK@@/files/cli', '-fmacro-prefix-map=@@GEASDK@@/files/cli=.', '-DX=1'])
  assert.ok(!JSON.stringify(meta).includes(src))
  // Only headers, each once even though two include dirs overlap.
  const names = files.map((f) => f.name)
  assert.equal(new Set(names).size, names.length)
  assert.ok(names.every((name) => /\.(h|hpp|hh|hxx|inc|ipp|tcc|def)$/.test(name)))
})

test('a mixed-separator CMake compiler path records only the portable tool location', () => {
  const { bytes } = writeSdk({
    sdk: { abi: 'abc', board: 'b' },
    compiler: 'D:\\Dev Kit/tools\\xtensa-esp-elf/esp-15\\xtensa-esp-elf/bin\\xtensa-esp32s3-elf-g++.exe',
    buildConfig: {}, exportsText: '', flags: [], roots: []
  })
  const { meta } = readSdk(bytes)
  assert.equal(meta.compiler, 'xtensa-esp32s3-elf-g++.exe')
  assert.equal(meta.compilerTool, 'xtensa-esp-elf/esp-15/xtensa-esp-elf/bin')
  assert.ok(!JSON.stringify(meta).includes('Dev Kit'))
})

test('the compiler is found in the ESP-IDF tools folder by its recorded tool path', () => {
  const tools = path.resolve(here, 'fixtures-none')
  assert.throws(() => findCompiler({ compiler: 'no-such-g++', compilerTool: 'x/y' }, { env: { PATH: '', IDF_TOOLS_PATH: tools } }), /needs no-such-g\+\+/)
})

test('a damaged SDK is refused', () => {
  assert.throws(() => readSdk(Buffer.from('nope')), /Not a .geasdk/)
})
