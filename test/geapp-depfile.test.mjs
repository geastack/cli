import assert from 'node:assert/strict'
import test from 'node:test'

import { depfileInputs } from '../src/esp32/geapp.mjs'

// A program object is fresh only against every header it included: an object
// rebuilt from its .cpp alone after an engine header changed carried a
// RenderState one bit short of Home's, and the ABI check refused the program.
test('depfileInputs lists the source and every included header', () => {
  const text = '/obj/003-settings.o: /app/settings.cpp \\\n /core/engine/ui/node_model.h \\\n /a\\ b/c.h\n'
  assert.deepEqual(depfileInputs(text), ['/app/settings.cpp', '/core/engine/ui/node_model.h', '/a b/c.h'])
})

test('depfileInputs keeps Windows drive letters and CRLF continuations', () => {
  const text = 'C:/obj/x.o: C:/app/x.cpp \\\r\n C:/core/y.h\r\n'
  assert.deepEqual(depfileInputs(text), ['C:/app/x.cpp', 'C:/core/y.h'])
})

test('depfileInputs refuses a file with no rule', () => {
  assert.equal(depfileInputs(''), null)
})
