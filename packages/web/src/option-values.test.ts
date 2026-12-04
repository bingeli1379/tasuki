import { reactive } from 'vue'
import { describe, expect, it } from 'vite-plus/test'
import { pickFirstChoices, toOptions, toValues, type OptionField } from './option-values'

const fields: OptionField[] = [
  { key: 'model', label: 'Model', type: 'text' },
  { key: 'allowedTools', label: 'Allowed tools', type: 'list' },
  { key: 'env.KEY', label: 'Key', type: 'secret' },
  { key: 'settings', label: 'Settings', type: 'json' },
]

describe('a plugin form as the page edits it (D111)', () => {
  it('reads options into one text per field and back', () => {
    const options = { model: 'haiku', allowedTools: ['Read', 'Bash(git:*)'], settings: { a: 1 } }
    const values = toValues(fields, options)
    expect(values).toEqual({
      model: 'haiku',
      allowedTools: 'Read\nBash(git:*)',
      'env.KEY': '',
      settings: '{\n  "a": 1\n}',
    })
    expect(toOptions(fields, values)).toEqual(options)
  })

  it('keeps what the form does not show, and drops what it shows and was emptied', () => {
    // As the page holds it: reactive.
    const kept = reactive({
      model: 'haiku',
      inheritSettings: true,
      env: { OTHER: 'x' },
      seconds: 10,
    })
    expect(toOptions(fields, { model: '', allowedTools: 'Read' }, kept)).toEqual({
      inheritSettings: true,
      env: { OTHER: 'x' },
      seconds: 10,
      allowedTools: ['Read'],
    })
  })

  it('ticks a checkbox for true, and leaves the option out when it is cleared', () => {
    const withFlag: OptionField[] = [{ key: 'inheritSettings', label: 'Inherit', type: 'boolean' }]
    const values = toValues(withFlag, { inheritSettings: true })
    expect(values).toEqual({ inheritSettings: 'true' })
    expect(toOptions(withFlag, values)).toEqual({ inheritSettings: true })
    expect(toOptions(withFlag, { inheritSettings: '' }, { inheritSettings: true })).toEqual({})
  })

  it('lists the names a secrets field has saved, and writes its rows beside the fixed secrets', () => {
    const withEnv: OptionField[] = [
      ...fields,
      { key: 'env', label: 'Environment', type: 'secrets' },
    ]
    // The server sends no secret back, only which keys are set.
    const values = toValues(withEnv, {}, ['env.KEY', 'env.GITHUB_TOKEN'])
    expect(values['env']).toBe(JSON.stringify([{ name: 'GITHUB_TOKEN', value: '', saved: true }]))
    values['env.KEY'] = 'k'
    values['env'] = JSON.stringify([
      { name: 'GITHUB_TOKEN', value: '' },
      { name: ' SLACK_TOKEN ', value: 's' },
      { name: '', value: 'stray' },
    ])
    // A blank value is sent blank, which keeps the one saved; a name left out is taken off.
    expect(toOptions(withEnv, values)).toEqual({
      env: { KEY: 'k', GITHUB_TOKEN: '', SLACK_TOKEN: 's' },
    })
  })

  it('shows a json field with add a row to an entry, and puts them back, naming the one that is wrong', () => {
    const servers: OptionField[] = [{ key: 'mcp', label: 'MCP servers', type: 'json', add: 'Add' }]
    const values = toValues(servers, { mcp: { a: { url: 'x' } } })
    expect(values['mcp']).toBe(JSON.stringify([{ name: 'a', text: '{\n  "url": "x"\n}' }]))
    values['mcp'] = JSON.stringify([
      { name: 'a', text: '{"url":"x"}' },
      { name: ' b ', text: '' },
      { name: '', text: '' },
    ])
    expect(toOptions(servers, values)).toEqual({ mcp: { a: { url: 'x' }, b: {} } })
    values['mcp'] = JSON.stringify([{ name: 'a', text: '{ nope' }])
    expect(() => toOptions(servers, values)).toThrow('MCP servers: a is not valid JSON')
    values['mcp'] = JSON.stringify([
      { name: 'a', text: '{}' },
      { name: 'a', text: '{}' },
    ])
    expect(() => toOptions(servers, values)).toThrow('two are named a')
  })

  it('keeps a list with add a row to an entry, an empty row included, and drops the empty ones on save', () => {
    const plugins: OptionField[] = [{ key: 'plugins', label: 'Plugins', type: 'list', add: 'Add' }]
    expect(toValues(plugins, { plugins: ['a', 'b'] })['plugins']).toBe('["a","b"]')
    expect(toOptions(plugins, { plugins: '[" a ",""]' })).toEqual({ plugins: ['a'] })
    expect(toOptions(plugins, { plugins: '[""]' })).toEqual({})
  })

  it('names the field whose JSON does not parse', () => {
    expect(() => toOptions(fields, { settings: '{ nope' })).toThrow('Settings is not valid JSON')
  })

  it('picks the first looked-up choice of a required field nothing is filled in (D129)', () => {
    const values = { a: '', b: '', c: 'kept' }
    const choices = {
      a: [{ value: '10007' }],
      b: [{ value: '10008' }, { value: '10009' }],
      c: [{ value: '10000' }],
    }
    expect(pickFirstChoices(values, choices, new Set(['a', 'b', 'c']))).toEqual({
      a: '10007',
      b: '10008',
      c: 'kept',
    })
    // An optional one, empty, means none (D133).
    expect(pickFirstChoices({ a: '' }, { a: [{ value: 'eli' }] }, new Set())).toEqual({ a: '' })
  })

  it('ticks every looked-up choice of a required field that takes several (D152)', () => {
    const choices = { types: [{ value: '10' }, { value: '12' }] }
    const required = new Set(['types'])
    const multiple = new Set(['types'])
    expect(pickFirstChoices({ types: '' }, choices, required, multiple)).toEqual({
      types: '10\n12',
    })
    expect(pickFirstChoices({ types: '12' }, choices, required, multiple)).toEqual({ types: '12' })
  })

  it('keeps the picks of a field that takes several as an array (D152)', () => {
    const several: OptionField[] = [
      { key: 'issueTypes.items', label: 'Types', type: 'select', multiple: true },
    ]
    const options = toOptions(several, { 'issueTypes.items': '10\n12' })
    expect(options).toEqual({ issueTypes: { items: ['10', '12'] } })
    expect(toValues(several, options)).toEqual({ 'issueTypes.items': '10\n12' })
  })
})
