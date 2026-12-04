// A plugin's options as the settings forms edit them: one string per field, keyed by its dot
// path, turned back into the nested options the plugin reads on save (D111).

export interface OptionField {
  key: string
  label: string
  type: 'text' | 'textarea' | 'secret' | 'secrets' | 'select' | 'list' | 'json' | 'boolean'
  required?: boolean
  description?: string
  placeholder?: string
  choices?: { value: string; label: string }[]
  multiple?: boolean
  showWhen?: { key: string; value: string }
  add?: string
}

const getPath = (options: Record<string, unknown>, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>(
      (at, part) =>
        at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined,
      options,
    )

// A secrets field's rows, kept in its one string. A name saved before has no value here: the
// value is never sent back, and left blank it is kept (D106).
export interface SecretRow {
  name: string
  value: string
  // Saved before: neither its name nor its value is edited, only taken off; a new value goes
  // in a row of its own under the same name.
  saved?: boolean
}
export const readRows = (text: string): SecretRow[] =>
  text === '' ? [] : (JSON.parse(text) as SecretRow[])

// A json field shown a row to an entry (one with add): each name with its own JSON, kept in
// the field's one string while the text is still being typed.
export interface EntryRow {
  name: string
  text: string
}
export const readEntries = (text: string): EntryRow[] =>
  text === '' ? [] : (JSON.parse(text) as EntryRow[])

// The names under a secrets field that are its own, not another field's (env.API_KEY).
const ownName = (fields: OptionField[], f: OptionField, name: string): boolean =>
  !fields.some((o) => o.key === `${f.key}.${name}`)

// set: the secret keys the server says are saved, which name a secrets field's rows.
export function toValues(
  fields: OptionField[],
  options: Record<string, unknown>,
  set: string[] = [],
): Record<string, string> {
  return Object.fromEntries(
    fields.map((f) => {
      if (f.type === 'secrets') {
        const rows = set
          .filter((k) => k.startsWith(`${f.key}.`))
          .map((k) => k.slice(f.key.length + 1))
          .filter((name) => ownName(fields, f, name))
          .map((name) => ({ name, value: '', saved: true }))
        return [f.key, rows.length === 0 ? '' : JSON.stringify(rows)]
      }
      const v = getPath(options, f.key)
      if (f.type === 'json' && f.add !== undefined) {
        const rows =
          v !== null && typeof v === 'object' && !Array.isArray(v)
            ? Object.entries(v).map(([name, def]) => ({
                name,
                text: JSON.stringify(def, null, 2),
              }))
            : []
        return [f.key, rows.length === 0 ? '' : JSON.stringify(rows)]
      }
      if (f.type === 'boolean') return [f.key, v === true ? 'true' : '']
      if (v === undefined) return [f.key, '']
      if (f.type === 'list' && f.add !== undefined)
        return [f.key, Array.isArray(v) && v.length > 0 ? JSON.stringify(v) : '']
      if (f.type === 'list' || f.multiple === true)
        return [f.key, Array.isArray(v) ? v.join('\n') : '']
      if (f.type === 'json') return [f.key, JSON.stringify(v, null, 2)]
      return [f.key, typeof v === 'string' ? v : '']
    }),
  )
}

// After a lookup, a required field left empty takes its first choice, which the person can
// still change (D129); one that takes several takes them all (D152). An optional one stays
// empty: empty is a choice of its own there (D133).
export function pickFirstChoices(
  values: Record<string, string>,
  choices: Record<string, { value: string }[]>,
  required: ReadonlySet<string>,
  multiple: ReadonlySet<string> = new Set(),
): Record<string, string> {
  const out = { ...values }
  for (const [key, list] of Object.entries(choices))
    if (required.has(key) && (out[key] ?? '') === '' && list.length > 0)
      out[key] = multiple.has(key) ? list.map((c) => c.value).join('\n') : (list[0]?.value ?? '')
  return out
}

// Back to the nested shape the plugin reads: issueTypes.item -> { issueTypes: { item } }.
// kept: the options as saved, whose keys the form does not show are sent back as they were,
// so a save from the page never drops them. Throws, naming the field, on JSON that does not
// parse.
export function toOptions(
  fields: OptionField[],
  values: Record<string, string>,
  kept: Record<string, unknown> = {},
): Record<string, unknown> {
  // A JSON copy: kept is often a Vue proxy, which structuredClone refuses.
  const out = JSON.parse(JSON.stringify(kept)) as Record<string, unknown>
  for (const f of fields) {
    const parts = f.key.split('.')
    const parent = parts
      .slice(0, -1)
      .reduce<unknown>(
        (at, part) =>
          at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined,
        out,
      )
    if (parent !== null && typeof parent === 'object')
      delete (parent as Record<string, unknown>)[parts.at(-1) ?? f.key]
  }
  for (const f of fields) {
    const text = values[f.key] ?? ''
    if (text.trim() === '') continue
    if (f.type === 'secrets') {
      // Merged in: the other fields under the same key (env.API_KEY) are set apart.
      let at = out
      for (const part of f.key.split('.')) at = (at[part] ??= {}) as Record<string, unknown>
      for (const row of readRows(text)) if (row.name.trim() !== '') at[row.name.trim()] = row.value
      continue
    }
    let value: unknown = text
    if (f.type === 'boolean') value = true
    else if (f.type === 'json' && f.add !== undefined) {
      const entries: Record<string, unknown> = {}
      for (const row of readEntries(text)) {
        const name = row.name.trim()
        if (name === '' && row.text.trim() === '') continue
        if (name === '') throw new Error(`${f.label}: one has no name`)
        if (name in entries) throw new Error(`${f.label}: two are named ${name}`)
        try {
          entries[name] = row.text.trim() === '' ? {} : JSON.parse(row.text)
        } catch {
          throw new Error(`${f.label}: ${name} is not valid JSON`)
        }
      }
      if (Object.keys(entries).length === 0) continue
      value = entries
    } else if (f.type === 'list' && f.add !== undefined) {
      value = (JSON.parse(text) as string[]).map((l) => l.trim()).filter((l) => l !== '')
      if ((value as string[]).length === 0) continue
    } else if (f.type === 'list' || f.multiple === true)
      value = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '')
    else if (f.type === 'json')
      try {
        value = JSON.parse(text)
      } catch {
        throw new Error(`${f.label} is not valid JSON`)
      }
    const parts = f.key.split('.')
    let at = out
    for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Record<string, unknown>
    at[parts.at(-1) ?? f.key] = value
  }
  return out
}
