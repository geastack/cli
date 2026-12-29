import fs from 'node:fs'
import path from 'node:path'

// Bind IR expressions in the original module's lexical scope. Only Gea
// template declarations are replaced. Imports, stores, entry side effects
// and callbacks stay TypeScript and go through the ordinary geatsc frontend.
export function projectScene(ir, entry, out, { parseTsx, discoverLocalImport }, parseTemplateRoot) {
  const modules = new Map()
  const trees = []
  const exports = []
  const hostNames = new Set()
  let serial = 0

  // Only fold syntax that cannot read application state or run user code.
  // Evaluate the remaining style expressions in their original TS scope.
  function styleFields(slot) {
    const fields = slot.exprObjectFields
    if (
      !fields?.length ||
      fields.some((f) => !f.name || f.name === '__proto__') ||
      new Set(fields.map((f) => f.name)).size !== fields.length
    )
      return
    const obj = parseTsx('(' + slot.expr + ')').program.body[0].expression
    if (
      obj.type !== 'ObjectExpression' ||
      obj.properties.length !== fields.length ||
      obj.properties.some((p) => p.type !== 'ObjectProperty' || p.computed)
    )
      return
    const fixed = {},
      live = []
    for (const { name, expr } of fields) {
      const v = parseTsx('(' + expr + ')').program.body[0].expression
      if (v.type === 'StringLiteral' || (v.type === 'NumericLiteral' && Number.isFinite(v.value)))
        fixed[name] = v.value
      else live.push({ name, expr })
    }
    return { fixed, live }
  }

  // Only finite class choices can be checked for equal row geometry.
  function classOptions(expr) {
    const values = []
    function visit(node) {
      if (node.type === 'ConditionalExpression') return visit(node.consequent) && visit(node.alternate)
      if (node.type !== 'StringLiteral') return false
      const names = node.value.split(/\s+/).filter(Boolean)
      names.source = node.value
      values.push(names)
      return true
    }
    return visit(parseTsx('(' + expr + ')').program.body[0].expression) ? values : null
  }

  function template(component, spec, scope, row) {
    const root = parseTemplateRoot(spec.html)
    if (!root) throw new Error('Invalid Gea template in ' + component.id)
    const nodes = new Map()
    function visit(element) {
      if (
        ![
          'div',
          'span',
          'input',
          'textarea',
          'glass-split',
          'glass-pane',
          'toolbar',
          'toolbar-item',
          'toolbar-space',
          'toolbar-search',
          'symbol'
        ].includes(element.tag) ||
        Object.keys(element.attrs ?? {}).some(
          (k) =>
            ![
              'class',
              'id',
              'placeholder',
              'data-pane',
              'data-role',
              'data-label',
              'data-action',
              'data-symbol'
            ].includes(k)
        )
      )
        throw new Error('Unsupported InkApp element or attribute on ' + element.tag)
      const node = { classes: element.className?.split(/\s+/) ?? [], children: [] }
      if (!['div', 'span'].includes(element.tag)) node.tag = element.tag
      if (element.attrs?.id || node.tag) node.attrs = element.attrs ?? {}
      nodes.set(element, node)
      for (const child of element.children) {
        if (child.kind === 'element') node.children.push(visit(child))
        else if (child.kind === 'slot') node.children.push({ slot: child.index })
        else if (element.children.length === 1) node.text = child.text
        else throw new Error('Mixed text in ' + component.id)
      }
      return node
    }
    const result = visit(root)
    function binding(expr, input = false) {
      if (!expr) throw new Error('Missing expression in ' + component.id)
      const name = '__geaB' + serial++
      const params = []
      if (row) {
        params.push([row.param, 'ReturnType<typeof ' + row.source + '>[number]'])
        if (row.index) params.push([row.index, 'number'])
      }
      if (input) params.push(['__value', 'string'])
      const args = params.map(([k, t]) => k + ': ' + t).join(', ')
      if (scope.methods) {
        scope.methods.push(`${name}(${args}) { return (${expr}) }`)
        expr = `__instance.${name}(${params.map(([k]) => k).join(', ')})`
      }
      scope.body.push(`export function ${name}(${args}) { return (${expr}) }`)
      exports.push(`export { ${name} } from './${scope.name}'`)
      return name
    }
    for (const slot of spec.slots) {
      const steps = slot.walkKinds
      if (!steps || steps.length !== slot.walk.length) throw new Error('Missing Gea slot walk')
      let element = root
      for (const step of ['mount', 'direct-fn', 'text'].includes(slot.kind) ? steps.slice(0, -1) : steps) {
        element =
          'elem' in step
            ? element.children.filter((c) => c.kind === 'element')[step.elem]
            : element.children[step.child]
        if (element?.kind !== 'element')
          throw new Error('Invalid Gea slot walk ' + component.id + ' slot ' + slot.index)
      }
      const node = nodes.get(element)
      const data = slot.payload
      if (['mount', 'direct-fn'].includes(slot.kind) && !data.attrs.length && !data.children.length) {
        const marker = node.children.find((c) => c.slot === slot.index)
        if (!marker) throw new Error('Missing mount anchor')
        marker.mount = binding(data.tag)
      } else if (slot.kind === 'text') {
        delete node.text
        node.label = binding(slot.expr)
      } else if (slot.kind === 'style' || slot.kind === 'class') {
        const fields = slot.exprObjectFields
        const parts = slot.kind === 'style' && styleFields(slot)
        if (
          row &&
          node === result &&
          slot.kind === 'style' &&
          fields?.length === 1 &&
          fields[0].name === 'display'
        ) {
          // A single visibility binding serves both pagination and drawing.
          // Avoid materializing a fresh JS style object for every row.
          node.displayBinding = binding(fields[0].expr)
        } else if (parts && parts.live.length <= 1) {
          node.inline = parts.fixed
          if (parts.live.length) {
            const { name, expr } = parts.live[0]
            node.property = name
            node.style = binding(expr)
            node.fixedOverflow = name !== 'overflow'
          }
        } else if (parts && row && parts.live.every((f) => /^[a-zA-Z]+$/.test(f.name))) {
          node.inline = parts.fixed
          node.styleKeys = parts.live.map((f) => f.name)
          node.style = binding('[' + parts.live.map((f) => '(' + f.expr + ')').join(',') + ']')
          node.fixedOverflow = !node.styleKeys.includes('overflow')
        } else {
          node[slot.kind] = binding(slot.expr)
          if (
            slot.kind === 'style' &&
            fields?.length &&
            fields.every((field) => field.name && field.name !== 'overflow')
          )
            node.fixedOverflow = true
          if (slot.kind === 'class') node.options = classOptions(slot.expr)
        }
      } else if (slot.kind === 'event' && data.attrName === 'onClick') {
        // A zero-argument expression arrow can be the binding body itself.
        // Leave defaults, block bodies and ordinary function receivers to TS.
        const expr = '(' + slot.expr + ')'
        const fn = parseTsx(expr).program.body[0].expression
        node.click = binding(
          fn.type === 'ArrowFunctionExpression' &&
            !fn.async &&
            !fn.params.length &&
            fn.body.type !== 'BlockStatement'
            ? expr.slice(fn.body.start, fn.body.end)
            : expr + '()'
        )
      } else if (slot.kind === 'value') {
        node.value = binding(slot.expr)
      } else if (slot.kind === 'event' && data.attrName === 'onInput' && !row) {
        node.input = binding('(' + slot.expr + ')({currentTarget:{value:__value}})', true)
      } else if (slot.kind === 'keyed-list' && data.anchorless && data.rowTemplate && !row) {
        const source = binding(slot.expr)
        node.children.push({
          source,
          row: template(component, data.rowTemplate, scope, {
            source,
            param: data.itemParam,
            index: data.indexParam
          })
        })
      } else if (!(row && slot.kind === 'attr' && data.attrName === 'key')) {
        throw new Error('Unsupported InkApp slot ' + slot.kind + ' in ' + component.id)
      }
    }
    return result
  }

  function stage(file) {
    if (modules.has(file)) return modules.get(file)
    const scope = { name: 'module' + modules.size, body: [] }
    modules.set(file, scope)
    const source = fs.readFileSync(file, 'utf8')
    if (path.extname(file) === '.json') {
      fs.writeFileSync(
        path.join(out, scope.name + '.ts'),
        'const data = ' + JSON.stringify(JSON.parse(source)) + '\nexport default data\n'
      )
      return scope
    }
    const components = ir.components.filter((c) => c.module === file)
    const ast = parseTsx(source)
    // Include identifiers in the original JSX as well as store bodies.
    // Over-approximating locally shadowed globals retains an unused feature.
    const identifiers = new Set()
    function collect(node) {
      if (node.type === 'Identifier') identifiers.add(node.name)
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) {
          for (const value of child) if (value?.type) collect(value)
        } else if (child?.type) collect(child)
      }
    }
    collect(ast.program)
    const locals = new Set()
    for (const statement of ast.program.body) {
      const decl = statement.declaration ?? statement
      if (decl.id?.name) locals.add(decl.id.name)
      for (const binding of decl.declarations ?? []) if (binding.id?.name) locals.add(binding.id.name)
      const component = components.find((c) => c.exportName === decl.id?.name)
      if (component) {
        const reactive = !!component.reactiveState
        if (reactive && ir.components.length !== 1) throw new Error('Nested stateful InkApp component')
        if (reactive) scope.methods = []
        // Template bodies belong to Gea IR. Do not silently drop lifecycle
        // methods, per-instance initialization or setup before the JSX return.
        const members = decl.type === 'ClassDeclaration' ? decl.body.body : [decl]
        const render = reactive ? members.find((m) => m.key?.name === 'template') : members[0]
        if (
          (!reactive && members.length !== 1) ||
          !render ||
          (render !== decl && render.key?.name !== 'template') ||
          render.params?.length !== 0 ||
          render.body?.body?.length !== 1 ||
          render.body.body[0].type !== 'ReturnStatement'
        )
          throw new Error('Unsupported InkApp component setup in ' + component.id)
        const id = trees.length
        trees.push(template(component, component.template, scope))
        if (reactive) {
          const membersSource = members.filter((m) => m !== render).map((m) => source.slice(m.start, m.end))
          scope.body.push(
            `class __View {\n${[...membersSource, ...scope.methods].join('\n')}\n}\nconst __instance = new __View()`
          )
          delete scope.methods
        }
        scope.body.push(`export const ${component.exportName} = ${id}`)
        continue
      }
      const spec = statement.source
      if (
        spec &&
        ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(statement.type)
      ) {
        for (const s of statement.specifiers ?? []) locals.add(s.local?.name)
        if (spec.value.endsWith('.css') && !statement.specifiers.length) continue
        let target = 'host'
        if (spec.value === '@geastack/core') {
          if (
            statement.type === 'ExportAllDeclaration' ||
            statement.specifiers.some(
              (s) => s.type === 'ImportNamespaceSpecifier' || s.type === 'ExportNamespaceSpecifier'
            )
          )
            for (const name of ['window', 'audioContext', 'requestAnimationFrame']) hostNames.add(name)
          for (const s of statement.specifiers ?? []) hostNames.add(s.imported?.name ?? s.local?.name)
        } else {
          const files = []
          if (spec.value.startsWith('.') && spec.value.endsWith('.json'))
            files.push(path.resolve(path.dirname(file), spec.value))
          else discoverLocalImport(spec.value, file, files)
          if (files.length !== 1) throw new Error('Unresolved InkApp import ' + spec.value)
          target = stage(files[0]).name
        }
        scope.body.push(source.slice(statement.start, spec.start) + "'./" + target + "'")
      } else scope.body.push(source.slice(statement.start, statement.end))
    }
    const globals = ['requestAnimationFrame', 'window'].filter(
      (name) => identifiers.has(name) && !locals.has(name)
    )
    for (const name of globals) hostNames.add(name)
    if (globals.length) scope.body.unshift(`import { ${globals.join(',')} } from './host'`)
    fs.writeFileSync(path.join(out, scope.name + '.ts'), scope.body.join('\n') + '\n')
    return scope
  }
  const main = stage(entry)
  if (!trees.length) throw new Error('InkApp needs a mounted Gea component')
  if (hostNames.has('requestAnimationFrame') || hostNames.has('audioContext')) hostNames.add('frame')
  const host = fs.readFileSync(new URL('./host.ts', import.meta.url), 'utf8')
  const stack = [true]
  const lines = host.split('\n').filter((line) => {
    const guard = line.trim().match(/^\/\/ #if (\w+)$/)
    if (guard) stack.push(stack.at(-1) && hostNames.has(guard[1]))
    else if (line.trim() === '// #end') stack.pop()
    else return stack.at(-1)
    return false
  })
  fs.writeFileSync(path.join(out, 'host.ts'), lines.join('\n'))
  const api = hostNames.has('frame') ? 'root, frame' : 'root'
  return {
    trees,
    frame: hostNames.has('frame'),
    source: [`import './${main.name}'`, `export { ${api} } from './host'`, ...exports].join('\n')
  }
}
