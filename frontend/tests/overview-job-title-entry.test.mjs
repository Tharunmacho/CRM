import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import * as jsx from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'

const src = fileURLToPath(new URL('../src/', import.meta.url))
const bundle = await build({
  entryPoints: [src + 'features/application-form/components/candidate-job-title-field.tsx'],
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': src }, external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  plugins: [{ name: 'title-options-fixture', setup(build) {
    build.onResolve({ filter: /\/use-job-title-options$/ }, () => ({ path: 'title-options', external: true }))
  } }],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const require = createRequire(import.meta.url)

// Render the field and its real combobox together. Keep state between server renders and capture
// the rendered controls' event handlers before exercising the form in a browser.
function field({ options = ['Engineer', 'Senior Design Engineer'], saved = '', source = '', save = async () => {} } = {}) {
  const writes = [], slots = []
  let cursor, controls, html
  function useState(initial) {
    const index = cursor++
    if (index === slots.length) slots.push(typeof initial === 'function' ? initial() : initial)
    return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
  }
  const capture = makeElement => (type, props, key) => {
    if (typeof type === 'string') controls.push({ type, ...props })
    return makeElement(type, props, key)
  }
  const modules = {
    react: { ...React, useState, useRef: initial => useState(() => ({ current: initial }))[0] },
    'react/jsx-runtime': { ...jsx, jsx: capture(jsx.jsx), jsxs: capture(jsx.jsxs) },
    'react-dom': { createPortal: children => children },
    'title-options': { useJobTitleOptions: () => options },
  }
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'document', bundle.outputFiles[0].text)(
    id => modules[id] ?? require(id), module, module.exports, { body: {} },
  )
  async function onSave(title) {
    writes.push(title)
    await save(title)
    saved = title ?? ''
    source = title ? 'manual' : ''
  }
  function render() {
    cursor = 0
    controls = []
    html = renderToStaticMarkup(React.createElement(module.exports.CandidateJobTitleField, {
      candidate: { canEdit: true, jobTitle: saved, jobTitleSource: source }, onSave,
    }))
  }
  const input = () => controls.find(control => control.role === 'combobox')
  const option = name => controls.find(control => control.role === 'option' && control.children.props.children === name)
  const blur = () => input().onBlur({})
  function key(key) {
    const event = { key, currentTarget: { blur }, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    input().onKeyDown(event)
    assert.ok(event.defaultPrevented)
    render()
  }
  function type(value) { input().onChange({ target: { value } }); render() }
  render()
  return { type, key, blur, input, option, writes, render, get html() { return html },
    button: name => controls.find(control => control.type === 'button' && React.Children.toArray(control.children).join('') === name),
    reopen() { slots.length = 0; render() },
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))
const add = 'Add “Design Engineer”'

test('a new Overview title saves verbatim by Add, Enter, Save job, or keyboard selection of Add', async () => {
  for (const gesture of ['click', 'Enter', 'Save job', 'keyboard Add']) {
    const ui = field()
    ui.type('Eng')
    assert.ok(ui.option('Engineer'))
    ui.type('Design Engineer')
    assert.ok(ui.option('Senior Design Engineer'))
    assert.equal(ui.option(add)['aria-selected'], false)
    assert.equal(ui.input()['aria-activedescendant'], undefined)
    assert.deepEqual(ui.writes, [])
    if (gesture === 'click') ui.option(add).onClick()
    if (gesture === 'Enter') ui.key('Enter')
    if (gesture === 'Save job') {
      ui.blur()
      assert.deepEqual(ui.writes, [], 'Typing and leaving the field keeps the edit available to save')
      ui.button('Save job').onClick()
    }
    if (gesture === 'keyboard Add') {
      ui.key('ArrowUp')
      assert.equal(ui.input()['aria-activedescendant'], ui.option(add).id)
      ui.key('Enter')
    }
    assert.deepEqual(ui.writes, ['Design Engineer'], gesture)
    await settle()
    ui.reopen()
    assert.equal(ui.input().value, 'Design Engineer')
    assert.doesNotMatch(ui.html, /Set by staff|Worked out from/)
    assert.equal(ui.input()['aria-describedby'], undefined)
    assert.ok(ui.button('Use automatic'))
  }
})

test('suggestions require a choice and exact existing titles have no duplicate Add option', () => {
  const free = field()
  free.type('Eng')
  assert.ok(free.option('Engineer'))
  free.key('Enter')
  assert.deepEqual(free.writes, ['Eng'], 'Enter keeps the typed text when Engineer is visible but unselected')

  for (const gesture of ['click', 'keyboard']) {
    const ui = field()
    ui.type('Eng')
    assert.ok(ui.option('Engineer'))
    if (gesture === 'click') ui.option('Engineer').onClick()
    else { ui.key('ArrowDown'); ui.key('Enter') }
    assert.deepEqual(ui.writes, ['Engineer'])
  }
  const ui = field({ options: ['Engineer', 'Design Engineer'] })
  ui.type('design engineer')
  assert.equal(ui.option('Add “design engineer”'), undefined)
  ui.type(' ')
  assert.doesNotMatch(ui.html, /Add “/)
})

test('a failed custom title save keeps the text and accessible Retry, including with no suggestions', async () => {
  let fail = true
  const ui = field({ saved: 'Engineer', source: 'resume', options: [], save: async () => {
    if (fail) throw new Error('Title could not be saved')
  } })
  ui.type('Design Engineer')
  ui.option(add).onClick()
  ui.render()
  assert.match(ui.html, /role="status">Saving/)
  await settle()
  ui.render()
  assert.equal(ui.input().value, 'Design Engineer')
  assert.equal(ui.input()['aria-invalid'], true)
  assert.equal(ui.input()['aria-describedby'], 'af-candidate-title-error')
  assert.match(ui.html, /id="af-candidate-title-error" role="alert">Title could not be saved/)
  fail = false
  ui.button('Retry').onClick()
  await settle()
  ui.render()
  assert.deepEqual(ui.writes, ['Design Engineer', 'Design Engineer'])
  assert.equal(ui.input()['aria-invalid'], false)
  assert.equal(ui.input()['aria-describedby'], undefined)
  assert.doesNotMatch(ui.html, /Set by staff|Title could not be saved/)
  assert.ok(ui.button('Use automatic'))
})
