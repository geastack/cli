import lua from 'luaparse'

const options = { luaVersion: '5.3', scope: true, comments: false, ranges: true }

function walk(node, visit, parent) {
  if (!node?.type || visit(node, parent) === false) return
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) if (item?.type) walk(item, visit, node)
    } else if (child?.type) walk(child, visit, node)
  }
}

// Only private namespaces created by the Lua backend are eligible.
// An indirect index or an escaping table retains every method on it.
const namespaces = new Set(['str', 'array', 'object', 'functionInfo'])
function member(node) {
  if (node?.base?.type !== 'Identifier' || !namespaces.has(node.base.name) || !node.base.isLocal) return
  if (node.type === 'MemberExpression') return node.base.name + '.' + node.identifier.name
  if (node.type === 'IndexExpression' && node.index.type === 'StringLiteral') {
    const key = /^["']([a-zA-Z0-9_]+)["']$/.exec(node.index.raw)?.[1]
    if (key) return node.base.name + '.' + key
  }
}

function helper(statement) {
  if (statement.type === 'FunctionDeclaration') {
    if (statement.isLocal) return statement.identifier.name
    return member(statement.identifier)
  }
  if (
    statement.type === 'AssignmentStatement' &&
    statement.variables.length === 1 &&
    statement.init.length === 1 &&
    statement.init[0].type === 'FunctionDeclaration'
  ) {
    return member(statement.variables[0])
  }
}

export function pruneRuntime(source) {
  const { body } = lua.parse(source, options)
  const definitions = new Map()
  const roots = []
  const aliases = new Map()
  for (const statement of body) {
    // An assignment between methods of a private helper table is a
    // dependency only if one of its destinations is live.
    if (
      statement.type === 'AssignmentStatement' &&
      statement.variables.length === statement.init.length &&
      statement.variables.every(
        (v, i) => member(v) && member(statement.init[i]) && v.base.name === statement.init[i].base.name
      )
    ) {
      aliases.set(statement, statement.variables.map(member))
      for (const name of aliases.get(statement)) {
        if (!definitions.has(name)) definitions.set(name, [])
        definitions.get(name).push(statement)
      }
      continue
    }
    const key = helper(statement)
    if (!key) roots.push(statement)
    else {
      if (!definitions.has(key)) definitions.set(key, [])
      definitions.get(key).push(statement)
    }
  }
  const live = new Set()
  function keep(key) {
    if (live.has(key) || !definitions.has(key)) return
    live.add(key)
    roots.push(...definitions.get(key))
  }
  function reference(node) {
    const key = member(node)
    if (key) {
      keep(key)
      return false
    }
    if (node.type === 'Identifier' && node.isLocal) {
      keep(node.name)
      if (namespaces.has(node.name)) {
        for (const name of definitions.keys()) if (name.startsWith(node.name + '.')) keep(name)
      }
    }
  }
  for (const statement of roots) {
    // Declarations and empty namespace initialization are not escapes.
    if (statement.type === 'LocalStatement') {
      for (const expression of statement.init) walk(expression, reference)
    } else if (
      statement.type === 'AssignmentStatement' &&
      statement.variables.length === 1 &&
      namespaces.has(statement.variables[0].name) &&
      statement.init[0]?.type === 'TableConstructorExpression'
    ) {
      walk(statement.init[0], reference)
    } else walk(statement, reference)
  }
  const removed = body.filter((s) =>
    aliases.has(s) ? !aliases.get(s).some((name) => live.has(name)) : helper(s) && !live.has(helper(s))
  )
  let result = '',
    offset = 0
  for (const node of removed) {
    result += source.slice(offset, node.range[0])
    offset = node.range[1]
  }
  return result + source.slice(offset)
}

// Names owned exclusively by the renderer. Application tables, CSS keys
// and host arguments are outside this namespace. The module is the first
// function of a scene bundle and keeps all of its original field names.
const sceneFields = new Set(
  (
    'children identity mounted recent dirty classes variants viewport splitTop advance resetPage ' +
    'intrinsicW intrinsicH parentColor parentFont parentOpacity parentBg inverted rowHeight hasScroll ' +
    'background commands fragment fontNames lineWidth rowAt paging virtual layout pageLayout ' +
    'selection cascade byClass controls bands labels insets horizontal relativeUnits ' +
    'revision displayBinding widths changed entering inRow lineX lineY ' +
    'attrs box click bind class source mount fixed shape inline style css tag row rows index item ' +
    'page pages refresh count main cross grow scroll lines symbol border multi size inset paint ' +
    'active cols hits start stop base first last tree innerH starts bytes cache empty ' +
    'scale unit selected tabs lookups'
  ).split(' ')
)

// Only closed styles can change their spelling. A live style object may
// arrive from application Lua with arbitrary property names.
const cssFields = new Set(
  (
    'width height display position left top right bottom flex flexDirection flexWrap ' +
    'alignItems justifyContent fontSize lineHeight textAlign opacity overflow gap backgroundColor ' +
    'borderWidth borderRadius borderColor borderStyle padding paddingLeft paddingRight paddingTop paddingBottom ' +
    'margin marginLeft marginRight marginTop marginBottom'
  ).split(' ')
)

export function minifyLua(source, scene = false, closedStyles = false) {
  const tree = lua.parse(source, options)
  const used = new Set(
    'and break do else elseif end false for function goto if in local nil not or repeat return then true until while self _ENV'.split(
      ' '
    )
  )
  const positions = new Map()
  const fields = new Map()
  const frequency = new Map()
  const reservedFields = new Set()
  const boundary = scene ? tree.body[0].range[1] : Infinity
  const counts = new Map()
  const assigned = new Map(),
    labels = new Map()
  const scopes = new WeakMap()
  const ranges = new Map()
  walk(tree, (node, parent) => {
    // Declarations of named functions belong to the enclosing scope.
    // Keep an outer name reserved throughout every descendant, including
    // closures that read it, but let disjoint functions reuse short names.
    const scope =
      parent?.type === 'FunctionDeclaration' && parent.identifier !== node
        ? parent
        : (scopes.get(parent) ?? tree)
    scopes.set(node, scope)
    if (node.range[0] >= boundary && node.type === 'StringLiteral') reservedFields.add(node.raw.slice(1, -1))
    if (node.type !== 'Identifier') return
    const name = node.name
    if (
      (parent.type === 'MemberExpression' && parent.identifier === node) ||
      (parent.type === 'TableKeyString' && parent.key === node)
    ) {
      if (node.range[0] >= boundary) {
        reservedFields.add(name)
        if (sceneFields.has(name) || (closedStyles && cssFields.has(name))) {
          fields.set(node.range[0], name)
          frequency.set(name, (frequency.get(name) ?? 0) + 1)
        }
      }
      return
    }
    if (parent.type === 'LabelStatement' || parent.type === 'GotoStatement') {
      if (!labels.has(name)) labels.set(name, [])
      labels.get(name).push(node.range[0])
      return
    }
    if (!node.isLocal || name.length > 1) used.add(name)
    if (!node.isLocal || name === 'self' || name === '_ENV') return
    // Existing single-letter locals block reuse only in overlapping scopes.
    if (name.length === 1) {
      if (!assigned.has(name)) assigned.set(name, new Set())
      assigned.get(name).add(scope.range)
      return
    }
    if (!ranges.has(name)) ranges.set(name, new Set())
    ranges.get(name).add(scope.range)
    positions.set(node.range[0], name)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  })
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let serial = 0
  const names = new Map()
  const keys = new Map()
  function nextName(reserved) {
    let candidate
    do {
      let i = serial++
      candidate = ''
      do {
        candidate = alphabet[i % alphabet.length] + candidate
        i = Math.floor(i / alphabet.length) - 1
      } while (i >= 0)
    } while (reserved.has(candidate) || reservedWords.has(candidate))
    return candidate
  }
  // Member names occupy their own namespace. Preserve host keys, quoted
  // attributes and selectors, and leave the compiled start() module alone.
  const reservedWords = new Set('do if in or and end for nil not'.split(' '))
  for (const [name] of [...frequency].sort((a, b) => b[1] - a[1])) {
    const key = nextName(reservedFields)
    if (key.length < name.length) keys.set(name, key)
  }
  for (const [name, set] of assigned) assigned.set(name, [...set])
  const labelAt = new Map()
  serial = 0
  for (const [, refs] of [...labels].sort((a, b) => b[1].length - a[1].length)) {
    const short = nextName(used)
    for (const pos of refs) labelAt.set(pos, short)
  }
  for (const [name] of [...counts].sort((a, b) => b[1] - a[1])) {
    const spans = [...ranges.get(name)]
    serial = 0
    for (;;) {
      const candidate = nextName(used)
      if (candidate.length >= name.length) break
      const occupied = assigned.get(candidate) ?? []
      if (spans.some(([a, b]) => occupied.some(([c, d]) => a < d && c < b))) continue
      names.set(name, candidate)
      assigned.set(candidate, occupied.concat(spans))
      break
    }
  }
  const lexer = lua.parse(source, { ...options, wait: true })
  let result = '',
    last = ''
  for (;;) {
    const token = lexer.lex()
    if (token.type === lua.tokenTypes.EOF) break
    const [start, end] = token.range
    const text =
      labelAt.get(start) ??
      keys.get(fields.get(start)) ??
      names.get(positions.get(start)) ??
      source.slice(start, end)
    // Keep word boundaries, number/concatenation boundaries and tokens
    // which would otherwise combine into comments or compound operators.
    if (
      (/\w$/.test(last) && /^\w/.test(text)) ||
      (/\d$/.test(last) && text.startsWith('.')) ||
      (last.endsWith('.') && /^[.\d]/.test(text)) ||
      ['--', '//', '::', '==', '~=', '<=', '>=', '<<', '>>', '[[', '[='].includes(last.slice(-1) + text[0])
    )
      result += ' '
    result += text
    last = text
  }
  lua.parse(result, options)
  return result
}

// Link only the compiler-produced module, before it is embedded in the
// renderer. The same record shape often occurs hundreds of times. Share
// constructor code, never the objects, property order arrays or descriptors.
export function linkModule(source, slots) {
  source = linkClosures(inlineOperands(simplifyFrames(threadJumps(source))))
  const tree = lua.parse(source, options)
  const raw = (node) => source.slice(...node.range)
  const edits = []
  const groups = new Map()
  const definitions = new Map(tree.body.map((s) => [helper(s), s]))
  const add = (key, decl, call, expression) => {
    if (!groups.has(key)) groups.set(key, { decl, calls: [] })
    groups.get(key).calls.push([call, expression])
  }
  walk(tree, (node) => {
    if (node.type !== 'CallExpression') return
    const name = member(node.base)
    const [obj, order, desc] = node.arguments
    if (
      name === 'object.data' &&
      node.arguments.length === 2 &&
      obj.type === 'TableConstructorExpression' &&
      order.type === 'TableConstructorExpression' &&
      obj.fields.length > 0 &&
      obj.fields.length <= 16 &&
      order.fields.every((f) => f.type === 'TableValue' && f.value.type === 'StringLiteral') &&
      obj.fields.every(
        (f) =>
          f.type === 'TableKeyString' &&
          ['StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NilLiteral'].includes(f.value.type)
      )
    ) {
      const keys = obj.fields.map((f) => f.key.name)
      const id = JSON.stringify([keys, raw(order)])
      const args = keys.map((_, i) => 'p' + i)
      const body =
        'return object.data({' + keys.map((k, i) => k + '=' + args[i]).join(',') + '},' + raw(order) + ')'
      add(id, [name, args.join(','), body], node, obj.fields.map((f) => raw(f.value)).join(','))
    }
    if (
      name === 'object.defineData' &&
      node.arguments.length === 3 &&
      desc.type === 'TableConstructorExpression' &&
      desc.fields.length === 4 &&
      desc.fields.every(
        (f, i) =>
          f.type === 'TableKeyString' &&
          f.key.name === ['value', 'writable', 'configurable', 'enumerable'][i] &&
          (i === 0
            ? ['Identifier', 'StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NilLiteral'].includes(
                f.value.type
              )
            : raw(f.value) === 'true')
      ) &&
      obj.type === 'Identifier' &&
      ['Identifier', 'StringLiteral'].includes(order.type)
    ) {
      add(
        name,
        [
          name,
          'o,k,v',
          'return object.defineData(o,k,{value=v,writable=true,configurable=true,enumerable=true})'
        ],
        node,
        [obj, order, desc.fields[0].value].map(raw).join(',')
      )
    }
  })
  let serial = 0
  for (const {
    decl: [method, args, body],
    calls
  } of groups.values()) {
    const anchor = definitions.get(method)
    if (!anchor || calls.length < 3 || calls.some(([n]) => n.range[0] < anchor.range[1])) continue
    let name
    do name = 'object._r' + serial++
    while (source.includes(name))
    const init = '\nfunction ' + name + '(' + args + ') ' + body + ' end\n'
    const replacements = calls.map(([node, values]) => [...node.range, name + '(' + values + ')'])
    if (replacements.reduce((n, [a, b, t]) => n + b - a - t.length, 0) <= init.length) continue
    edits.push([anchor.range[1], anchor.range[1], init], ...replacements)
  }
  // The generated scene entry exports immutable binding functions. Keep
  // live getters for mutable module state (including the mounted root).
  const ret = tree.body.at(-1)
  const call = ret?.type === 'ReturnStatement' && ret.arguments.length === 1 && ret.arguments[0]
  if (
    call?.type === 'CallExpression' &&
    call.base.name === 'namespace' &&
    call.arguments.length === 1 &&
    call.arguments[0].type === 'TableConstructorExpression'
  ) {
    // A closed scene can index the module's actual cells directly. Only
    // bypass the namespace if every getter is a plain live cell read.
    const cells = new Map()
    const getters = [],
      fixed = []
    for (const f of call.arguments[0].fields) {
      const match = f.type === 'TableKey' && /^"(root|frame|__geaB[0-9]+)"$/.exec(raw(f.key))
      const read = f.value?.body?.[0]
      if (
        match &&
        f.value.type === 'FunctionDeclaration' &&
        f.value.body.length === 1 &&
        read.type === 'ReturnStatement' &&
        read.arguments.length === 1 &&
        /^cells\[\d+\]$/.test(raw(read.arguments[0]))
      ) {
        cells.set(match[1], Number(raw(read.arguments[0]).slice(6, -1)))
        if (match[1].startsWith('__geaB')) {
          fixed.push(match[1] + '=' + raw(read.arguments[0]))
          continue
        }
      }
      getters.push(raw(f))
    }
    if (slots && cells.has('root') && cells.size === call.arguments[0].fields.length) {
      for (const [key, index] of cells) slots.set(key, index)
      edits.push([...call.range, 'cells'])
    } else if (fixed.length >= 3)
      edits.push([
        ...call.range,
        'setmetatable({' + fixed.join(',') + '},{__index=namespace({' + getters.join(',') + '})})'
      ])
  }
  return compactSyntax(pruneRuntime(rewrite(source, edits)))
}

// geatsc materializes SSA operands before deciding whether a field will
// use a constant key. Remove the now redundant temporaries only within a
// single basic block. Link the private module, never user-supplied Lua.
function simplifyFrames(source) {
  const tree = lua.parse(source, options)
  const raw = (node) => source.slice(...node.range)
  const edits = []
  let serial = 0
  walk(tree, (fn) => {
    if (fn.type !== 'FunctionDeclaration') return
    // A final return needs no Lua block to isolate later labels. All
    // earlier returns, including those in protected scopes, stay wrapped.
    const tail = fn.body.at(-1)
    if (tail?.type === 'DoStatement' && tail.body.length === 1 && tail.body[0].type === 'ReturnStatement') {
      edits.push([tail.range[0], tail.body[0].range[0], ' '], [tail.body[0].range[1], tail.range[1], ' '])
    }
    const decl = fn.body[0]
    if (
      decl?.type !== 'LocalStatement' ||
      decl.init.length ||
      !decl.variables.some((v) => /^v\d+$/.test(v.name))
    )
      return
    const temps = new Map(
      decl.variables.filter((v) => /^v\d+$/.test(v.name)).map((v) => [v.name, { reads: [], writes: [] }])
    )
    const params = new Set(fn.parameters.map((v) => v.name))
    // A copy from a frame cell is stable up to its next write. Never
    // propagate captured state or move a read across a control-flow edge.
    const writesByCell = new Map(
      decl.variables.filter((v) => /^c\d+_\d+$/.test(v.name)).map((v) => [v.name, []])
    )
    const shapes = new Map()
    let block = 0,
      nested = false
    for (const stmt of fn.body.slice(1)) {
      if (stmt.type === 'LabelStatement') block++
      walk(stmt, (n, p) => {
        if (n.type === 'FunctionDeclaration') {
          nested = true
          return false
        }
        if (
          n.type !== 'Identifier' ||
          !n.isLocal ||
          (p.type === 'TableKeyString' && p.key === n) ||
          (p.type === 'MemberExpression' && p.identifier === n)
        )
          return
        const write = p.type === 'AssignmentStatement' && p.variables.includes(n)
        if (write || p.type === 'LocalStatement') params.delete(n.name)
        if (write || p.type === 'LocalStatement') writesByCell.get(n.name)?.push(n.range[0])
        const t = temps.get(n.name)
        if (!t) return
        if (write || p.type === 'LocalStatement') t.writes.push({ stmt: p, block, top: stmt === p })
        else t.reads.push({ n, p, block, stmt })
      })
      const obj = stmt.init?.[0]
      if (
        stmt.type === 'AssignmentStatement' &&
        stmt.init.length === 1 &&
        obj.type === 'TableConstructorExpression' &&
        obj.fields.length >= 2 &&
        obj.fields.length <= 16 &&
        obj.fields.every(
          (f) =>
            f.type === 'TableKeyString' &&
            ['StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NilLiteral'].includes(f.value.type)
        )
      ) {
        const shape = obj.fields.map((f) => f.key.name).join(',')
        if (!shapes.has(shape)) shapes.set(shape, [])
        shapes.get(shape).push(obj)
      }
      if (!['AssignmentStatement', 'LocalStatement'].includes(stmt.type)) block++
    }
    // A closure might capture an outer temporary. Do not edit that frame.
    if (nested) return
    const removed = new Set()
    for (const [name, { reads, writes }] of temps) {
      if (writes.length !== 1 || !writes[0].top) continue
      const { stmt, block: id } = writes[0]
      if (stmt.type !== 'AssignmentStatement' || stmt.variables.length !== 1 || stmt.init.length !== 1)
        continue
      const v = stmt.init[0]
      // A discarded copy of a local has no lookup, conversion or call.
      if (!reads.length && v.type === 'Identifier' && v.isLocal && !temps.has(v.name)) {
        removed.add(name)
        edits.push([...stmt.range, ';'])
        continue
      }
      const changes = v.type === 'Identifier' && writesByCell.get(v.name)
      const stable =
        changes &&
        reads.every(
          (r) =>
            ['AssignmentStatement', 'ReturnStatement', 'IfStatement'].includes(r.stmt.type) &&
            !changes.some((pos) => pos >= stmt.range[1] && pos < r.stmt.range[1])
        )
      const param = v.type === 'Identifier' && (params.has(v.name) || stable)
      if (!param && !['NumericLiteral', 'StringLiteral', 'BooleanLiteral', 'NilLiteral'].includes(v.type))
        continue
      if (
        reads.some(
          ({ n, p, block }) => block !== id || n.range[0] < stmt.range[1] || (!param && p.base === n)
        )
      )
        continue
      const replacement = raw(v)
      if (reads.length * replacement.length > raw(stmt).length + (reads.length + 1) * name.length) continue
      removed.add(name)
      edits.push([...stmt.range, ';'])
      for (const { n } of reads) edits.push([...n.range, replacement])
    }
    if (removed.size) {
      const keep = decl.variables.filter((v) => !removed.has(v.name))
      edits.push([...decl.range, keep.length ? 'local ' + keep.map(raw).join(',') : ';'])
    }
    let slots = decl.variables.length + fn.parameters.length
    for (const [shape, rows] of shapes) {
      if (rows.length < 3 || slots >= 170) continue
      let name
      do name = '__row' + serial++
      while (source.includes(name))
      const names = shape.split(',')
      const args = names.map((_, i) => 'p' + i)
      const ctor =
        'local function ' +
        name +
        '(' +
        args.join(',') +
        ') return {' +
        names.map((k, i) => k + '=' + args[i]).join(',') +
        '} end\n'
      const replacements = rows.map((row) => [
        ...row.range,
        name + '(' + row.fields.map((f) => raw(f.value)).join(',') + ')'
      ])
      if (replacements.reduce((n, [a, b, t]) => n + b - a - t.length, 0) <= ctor.length) continue
      slots++
      edits.push([decl.range[0], decl.range[0], ctor], ...replacements)
    }
  })
  return rewrite(source, edits)
}

// The Lua emitter materializes SSA results in locals. Fuse a single-use
// definition with its immediate consumer only when the read is the first
// expression evaluated there. No effects, labels, or conditional reads may
// intervene. A Lua call in a register always supplies exactly one value.
function inlineOperands(source) {
  const tree = lua.parse(source, options)
  const edits = []
  walk(tree, (fn) => {
    if (fn.type !== 'FunctionDeclaration') return
    const decl = fn.body[0]
    if (decl?.type !== 'LocalStatement' || decl.init.length) return
    const temps = new Map(
      decl.variables.filter((v) => /^(v\d+|c\d+_\d+)$/.test(v.name)).map((v) => [v.name, []])
    )
    if (!temps.size) return
    let nested = false
    for (const stmt of fn.body.slice(1))
      walk(stmt, (node, parent) => {
        if (node.type === 'FunctionDeclaration') {
          nested = true
          return false
        }
        if (
          node.type !== 'Identifier' ||
          !node.isLocal ||
          (parent?.type === 'TableKeyString' && parent.key === node) ||
          parent?.identifier === node
        )
          return
        temps.get(node.name)?.push(node)
      })
    if (nested) return
    const removed = new Set()
    const replacements = new Map()
    const raw = (n) => source.slice(...n.range)
    for (let i = 1; i < fn.body.length - 1; i++) {
      const stmt = fn.body[i]
      if (stmt.type !== 'AssignmentStatement' || stmt.variables.length !== 1 || stmt.init.length !== 1)
        continue
      const dest = stmt.variables[0],
        refs = temps.get(dest.name)
      if (!refs || refs[0] !== dest) continue
      // An assignment expression can leave a copy of the receiver after
      // the property write. Only drop the copy when no consumer exists.
      const rhs = stmt.init[0]
      if (refs.length === 1 && rhs.type === 'Identifier' && rhs.isLocal && !replacements.has(stmt)) {
        removed.add(dest.name)
        edits.push([...stmt.range, ';'])
        continue
      }
      if (refs.length !== 2) continue
      const next = fn.body[i + 1]
      let expr
      if (
        next.type === 'AssignmentStatement' &&
        next.variables.length === 1 &&
        (next.variables[0].type === 'Identifier' ||
          (rhs.type === 'Identifier' &&
            rhs.isLocal &&
            !replacements.has(stmt) &&
            next.variables[0].base?.type === 'Identifier' &&
            next.variables[0].base.isLocal &&
            (next.variables[0].type === 'MemberExpression' ||
              next.variables[0].index?.type === 'StringLiteral')))
      )
        expr = next.init[0]
      if (next.type === 'ReturnStatement') expr = next.arguments[0]
      if (next.type === 'IfStatement') expr = next.clauses[0].condition
      if (!expr) continue
      while (expr.base || expr.left || expr.type === 'UnaryExpression')
        expr = expr.base ?? expr.left ?? expr.argument
      if (expr !== refs[1]) continue
      let text = raw(rhs)
      const prev = replacements.get(stmt)
      if (prev) {
        const off = prev[0] - rhs.range[0]
        text = text.slice(0, off) + prev[2] + text.slice(prev[1] - rhs.range[0])
        replacements.delete(stmt)
      }
      if (!['Identifier', 'IndexExpression', 'MemberExpression'].includes(rhs.type)) text = '(' + text + ')'
      replacements.set(next, [...expr.range, text])
      removed.add(dest.name)
      edits.push([...stmt.range, ';'])
    }
    if (!removed.size) return
    const keep = decl.variables.filter((v) => !removed.has(v.name))
    edits.push(
      [...decl.range, keep.length ? 'local ' + keep.map(raw).join(',') : ';'],
      ...replacements.values()
    )
  })
  return rewrite(source, edits)
}

function rewrite(source, edits) {
  let offset = 0,
    result = ''
  for (const [a, b, text] of edits.sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    if (a < offset) throw new Error('Overlapping module substitutions')
    result += source.slice(offset, a) + text
    offset = b
  }
  return result + source.slice(offset)
}

// Sibling callbacks frequently differ only by literal data. Share their
// code, never the closure itself. Captures must refer to the same lexical
// scope, so a new declaration, branch or label ends the group.
function linkClosures(source) {
  const tree = lua.parse(source, options)
  const raw = (node) => source.slice(...node.range)
  const edits = []
  let serial = 0
  walk(tree, (fn) => {
    if (fn.type !== 'FunctionDeclaration' || fn.body.length < 3) return
    const groups = new Map()
    let slots = fn.parameters.length
    for (const stmt of fn.body) {
      if (stmt.type === 'LocalStatement' && groups.size === 0) {
        slots += stmt.variables.length
        continue
      }
      if (stmt.type !== 'AssignmentStatement' && stmt.type !== 'ReturnStatement') return
      const value = stmt.init?.[0]
      if (value?.type !== 'FunctionDeclaration' || stmt.init.length !== 1) continue
      const strings = []
      let nested = false
      walk(value, (n) => {
        if (n.type === 'FunctionDeclaration' && n !== value) nested = true
        if (n.type === 'StringCallExpression') nested = true
        if (n.type === 'StringLiteral') strings.push(n)
      })
      if (nested || !strings.length || strings.length > 16) continue
      const render = (args) =>
        rewrite(
          raw(value),
          strings.map((n, i) => [n.range[0] - value.range[0], n.range[1] - value.range[0], args[i]])
        )
      const key = render(strings.map(() => '""'))
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ stmt, value, strings: strings.map(raw), render })
    }
    for (const group of groups.values()) {
      if (group.length < 2 || slots >= 160) continue
      let name
      do name = '__factory' + serial++
      while (source.includes(name))
      const first = group[0],
        diff = []
      const args = first.strings.map((s, i) => {
        if (group.every((row) => row.strings[i] === s)) return s
        diff.push(i)
        return name + '_' + i
      })
      const decl =
        'local function ' +
        name +
        '(' +
        diff.map((i) => args[i]).join(',') +
        ') return ' +
        first.render(args.map((a, i) => (diff.includes(i) ? ' ' + a + ' ' : a))) +
        ' end\n'
      const calls = group.map((row) => [
        ...row.value.range,
        name + '(' + diff.map((i) => row.strings[i]).join(',') + ')'
      ])
      if (calls.reduce((sum, [a, b, t]) => sum + b - a - t.length, 0) <= decl.length) continue
      slots++
      edits.push([first.stmt.range[0], first.stmt.range[0], decl], ...calls)
    }
  })
  return rewrite(source, edits)
}

// A literal identifier lookup and a dotted lookup have identical Lua
// semantics. Only use bare names for unescaped non-keywords. Keep statement
// separators before parenthesized calls and inside table constructors.
// Lua cannot store NaN keys. A numeric counter with only finite increments
// can overflow to infinity but cannot become NaN. Only consider flat frames
// with an unconditional initializer and no nested bindings or closures.
function simplifyCounters(fn, edits) {
  const decl = fn.body[0]
  if (decl?.type !== 'LocalStatement' || decl.init.length) return
  const counters = new Map()
  for (const v of decl.variables) if (/^c\d+_\d+$/.test(v.name)) counters.set(v.name, Infinity)
  if (!counters.size) return
  const finite = (n) => n?.type === 'NumericLiteral' && Number.isFinite(n.value)
  const reads = []
  let straight = true
  for (const stmt of fn.body.slice(1)) {
    if (stmt.type !== 'AssignmentStatement') straight = false
    walk(stmt, (n) => {
      if (
        ['LocalStatement', 'FunctionDeclaration', 'ForNumericStatement', 'ForGenericStatement'].includes(
          n.type
        )
      ) {
        counters.clear()
        return false
      }
      if (n.type === 'AssignmentStatement')
        for (const v of n.variables) {
          if (!counters.has(v.name)) continue
          const value = n.init[0]
          if (n.variables.length !== 1 || n.init.length !== 1) counters.delete(v.name)
          else if (finite(value)) {
            if (straight) counters.set(v.name, Math.min(counters.get(v.name), n.range[1]))
          } else if (!(
            value.type === 'BinaryExpression' &&
            ['+', '-'].includes(value.operator) &&
            value.left.name === v.name &&
            finite(value.right) &&
            counters.get(v.name) <= n.range[0]
          ))
            counters.delete(v.name)
        }
      if (n.type === 'IndexExpression' && n.index.type === 'LogicalExpression') reads.push(n.index)
    })
    if (!counters.size) return
  }
  for (const index of reads) {
    const and = index.left
    const eq = and.left
    const name = and.right?.name
    if (
      index.operator === 'or' &&
      index.right.raw === '"NaN"' &&
      and.operator === 'and' &&
      eq.operator === '==' &&
      eq.left.name === name &&
      eq.right.name === name &&
      counters.get(name) <= index.range[0]
    )
      edits.push([...index.range, name])
  }
}

function compactSyntax(source) {
  const tree = lua.parse(source, options)
  const edits = []
  const reserved = new Set(
    'and break do else elseif end false for function goto if in local nil not or repeat return then true until while'.split(
      ' '
    )
  )
  walk(tree, (node) => {
    if (node.type === 'FunctionDeclaration') simplifyCounters(node, edits)
    if (node.type === 'IndexExpression' && node.index.type === 'StringLiteral') {
      const key = /^"([a-zA-Z_]\w*)"$/.exec(node.index.raw)?.[1]
      if (key && !reserved.has(key)) {
        const suffix = source.slice(node.base.range[1], node.range[1])
        if (suffix === '[' + node.index.raw + ']') edits.push([node.base.range[1], node.range[1], '.' + key])
      }
    }
    if (!Array.isArray(node.body)) return
    let start = node.range[0]
    for (const stmt of node.body) {
      const gap = source.slice(start, stmt.range[0])
      const separators = /[;\s]+$/.exec(gap)?.[0]
      if (separators?.includes(';') && source[stmt.range[0]] !== '(')
        edits.push([stmt.range[0] - separators.length, stmt.range[0], '\n'])
      start = stmt.range[1]
    }
  })
  return rewrite(source, edits)
}

// Empty join blocks often forward to another join. Keep the forwarding
// goto if it can be reached by falling through, even after retargeting its
// incoming jumps. Only operate on a single label scope with hoisted locals.
function threadJumps(source) {
  const tree = lua.parse(source, options)
  const edits = []
  walk(tree, (fn) => {
    if (fn.type !== 'FunctionDeclaration') return
    const first = fn.body.findIndex((n) => n.type === 'LabelStatement')
    if (
      first < 0 ||
      fn.body.slice(first).some((n) => n.type === 'LocalStatement' || n.type === 'FunctionDeclaration')
    )
      return
    const redirects = new Map(),
      jumps = []
    let nested = false
    for (const [i, stmt] of fn.body.entries()) {
      if (stmt.type === 'LabelStatement') {
        const next = fn.body[i + 1]
        if (next?.type === 'GotoStatement' || next?.type === 'LabelStatement')
          redirects.set(stmt.label.name, next.label.name)
      }
      walk(stmt, (n) => {
        if (n.type === 'FunctionDeclaration') return false
        if (n !== stmt && n.type === 'LabelStatement') nested = true
        if (n.type === 'GotoStatement') jumps.push(n)
      })
    }
    if (nested || !redirects.size) return
    const live = new Set()
    for (const jump of jumps) {
      const seen = new Set()
      let name = jump.label.name
      while (redirects.has(name) && !seen.has(name)) {
        seen.add(name)
        name = redirects.get(name)
      }
      live.add(name)
      if (name !== jump.label.name) edits.push([...jump.label.range, name])
    }
    for (const stmt of fn.body) {
      if (stmt.type === 'LabelStatement' && !live.has(stmt.label.name)) edits.push([...stmt.range, ';'])
    }
  })
  return rewrite(source, edits)
}
