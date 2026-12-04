<script setup lang="ts">
import { ref } from 'vue'
import {
  readEntries,
  readRows,
  type EntryRow,
  type OptionField,
  type SecretRow,
} from '../option-values'

// The fields of a plugin's own form (D111). A secret already saved is never sent back; it
// shows as set, and left blank it is kept (D106).
const values = defineModel<Record<string, string>>({ required: true })
const props = defineProps<{
  fields: OptionField[]
  // Choices a lookup brought for the select fields, over the field's own.
  choices?: Record<string, { value: string; label: string }[]>
  isSet: (key: string) => boolean
  lookup?: boolean
}>()

// A saved secret shows as saved, like a secrets row; Replace brings the box to paste a new one.
const replacing = ref(new Set<string>())

// An optional select can go back to empty: a select item cannot carry an empty value, so
// that choice has one of its own, named by the field's placeholder (D133).
const NONE = '\u0000none'
const selectItems = (f: OptionField): { value: string; label: string }[] => {
  const listed = props.choices?.[f.key] ?? f.choices ?? []
  return f.required || f.multiple || listed.length === 0
    ? listed
    : [{ value: NONE, label: f.placeholder ?? 'None' }, ...listed]
}

// A required select a lookup found one choice for has nothing to ask: it is filled with that
// one and kept out of sight, as a project with one sub-task type (D152).
const shown = (f: OptionField): boolean =>
  (f.showWhen === undefined || values.value[f.showWhen.key] === f.showWhen.value) &&
  !(f.type === 'select' && f.required === true && props.choices?.[f.key]?.length === 1)

// A JSON field is checked once the person leaves it, then as they fix it; valid, it is laid
// out two spaces deep.
const left = ref(new Set<string>())
const jsonError = (f: OptionField): string | false => {
  const text = values.value[f.key] ?? ''
  if (f.type !== 'json' || !left.value.has(f.key) || text.trim() === '') return false
  try {
    JSON.parse(text)
    return false
  } catch (e) {
    return e instanceof Error ? e.message : 'not valid JSON'
  }
}
function leave(f: OptionField): void {
  if (f.type !== 'json') return
  left.value.add(f.key)
  const text = values.value[f.key] ?? ''
  try {
    if (text.trim() !== '') values.value[f.key] = JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    // Shown under the field.
  }
}
function setRows(f: OptionField, change: (rows: SecretRow[]) => void): void {
  const rows = readRows(values.value[f.key] ?? '')
  change(rows)
  values.value[f.key] = rows.length === 0 ? '' : JSON.stringify(rows)
}

// A list shown a row to an entry: its rows as JSON in the field's one string, so a row just
// added and still empty stays on the page.
const lines = (f: OptionField): string[] =>
  (values.value[f.key] ?? '') === '' ? [] : (JSON.parse(values.value[f.key] ?? '') as string[])
function setLines(f: OptionField, change: (lines: string[]) => void): void {
  const next = lines(f)
  change(next)
  values.value[f.key] = next.length === 0 ? '' : JSON.stringify(next)
}

// A json field shown a row to an entry; each row's JSON is laid out once it parses, and its
// error shows under it once the person has left it.
function setEntries(f: OptionField, change: (rows: EntryRow[]) => void): void {
  const next = readEntries(values.value[f.key] ?? '')
  change(next)
  values.value[f.key] = next.length === 0 ? '' : JSON.stringify(next)
}
const entryError = (f: OptionField, i: number, text: string): string | false => {
  if (!left.value.has(`${f.key}#${i}`) || text.trim() === '') return false
  try {
    JSON.parse(text)
    return false
  } catch (e) {
    return e instanceof Error ? e.message : 'not valid JSON'
  }
}
function leaveEntry(f: OptionField, i: number): void {
  left.value.add(`${f.key}#${i}`)
  setEntries(f, (rows) => {
    const row = rows[i]
    if (row === undefined || row.text.trim() === '') return
    try {
      row.text = JSON.stringify(JSON.parse(row.text), null, 2)
    } catch {
      // Shown under the row.
    }
  })
}

const rows = (f: OptionField): number =>
  f.type === 'textarea' ? 4 : Math.max(3, (f.placeholder ?? '').split('\n').length)
</script>

<template>
  <UFormField
    v-for="f in fields.filter(shown)"
    :key="f.key"
    :label="f.type === 'boolean' ? '' : f.label"
    :description="f.type === 'boolean' ? '' : (f.description ?? '')"
    :required="f.required === true"
    :error="jsonError(f)"
  >
    <UCheckbox
      v-if="f.type === 'boolean'"
      :model-value="values[f.key] === 'true'"
      :label="f.label"
      :description="f.description ?? ''"
      @update:model-value="(v) => (values[f.key] = v === true ? 'true' : '')"
    />
    <USelect
      v-else-if="f.type === 'select' && f.multiple === true"
      :model-value="(values[f.key] ?? '').split('\n').filter((v) => v !== '')"
      :items="selectItems(f)"
      multiple
      :placeholder="lookup ? 'Look up first' : (f.placeholder ?? '')"
      class="w-full"
      @update:model-value="(v) => (values[f.key] = (v as string[]).join('\n'))"
    />
    <USelect
      v-else-if="f.type === 'select'"
      :model-value="values[f.key] || (selectItems(f)[0]?.value === NONE ? NONE : '')"
      :items="selectItems(f)"
      :placeholder="lookup ? 'Look up first' : (f.placeholder ?? '')"
      class="w-full"
      @update:model-value="(v) => (values[f.key] = v === NONE ? '' : String(v))"
    />
    <div v-else-if="f.type === 'secrets'" class="flex flex-col gap-2">
      <div
        v-for="(row, i) in readRows(values[f.key] ?? '')"
        :key="i"
        role="group"
        :aria-label="row.name || 'New variable'"
        class="flex gap-2"
      >
        <!-- Saved: nothing to type in, only to take off; a new value goes in a row of its own. -->
        <div
          v-if="row.saved"
          class="flex min-w-0 flex-1 items-center gap-3 rounded-md border border-dashed border-default px-3 py-1.5"
        >
          <code class="shrink-0 font-mono text-sm">{{ row.name }}</code>
          <span class="truncate text-sm text-muted">Saved. The value can't be shown again.</span>
        </div>
        <template v-else>
          <UInput
            :model-value="row.name"
            :placeholder="f.placeholder ?? 'NAME'"
            v-bind="{ 'aria-label': 'Name' }"
            autocomplete="off"
            class="flex-1 font-mono"
            @update:model-value="(v) => setRows(f, (rows) => rows[i] && (rows[i].name = String(v)))"
          />
          <UInput
            :model-value="row.value"
            type="password"
            placeholder="Value"
            v-bind="{ 'aria-label': 'Value' }"
            autocomplete="off"
            class="flex-[2]"
            @update:model-value="
              (v) => setRows(f, (rows) => rows[i] && (rows[i].value = String(v)))
            "
          />
        </template>
        <UButton
          icon="i-lucide-trash-2"
          color="neutral"
          variant="ghost"
          :aria-label="`Remove ${row.name || 'this variable'}`"
          @click="setRows(f, (rows) => rows.splice(i, 1))"
        />
      </div>
      <UButton
        icon="i-lucide-plus"
        color="neutral"
        variant="ghost"
        size="sm"
        class="self-start"
        label="Add variable"
        @click="setRows(f, (rows) => rows.push({ name: '', value: '' }))"
      />
    </div>
    <div v-else-if="f.type === 'json' && f.add !== undefined" class="flex flex-col gap-3">
      <div
        v-for="(row, i) in readEntries(values[f.key] ?? '')"
        :key="i"
        role="group"
        :aria-label="row.name || `New ${f.label}`"
        class="flex flex-col gap-2 rounded-md border border-default p-2"
      >
        <div class="flex gap-2">
          <UInput
            :model-value="row.name"
            placeholder="name"
            v-bind="{ 'aria-label': 'Name' }"
            autocomplete="off"
            class="min-w-0 flex-1 font-mono"
            @update:model-value="(v) => setEntries(f, (rs) => rs[i] && (rs[i].name = String(v)))"
          />
          <UButton
            icon="i-lucide-trash-2"
            color="neutral"
            variant="ghost"
            :aria-label="`Remove ${row.name || 'this one'}`"
            @click="setEntries(f, (rs) => rs.splice(i, 1))"
          />
        </div>
        <UTextarea
          :model-value="row.text"
          :placeholder="f.placeholder ?? '{ }'"
          :rows="Math.max(3, (f.placeholder ?? '').split('\n').length)"
          autoresize
          :maxrows="12"
          :ui="{ base: 'resize-y' }"
          v-bind="{ 'aria-label': 'Settings' }"
          class="w-full font-mono"
          :color="entryError(f, i, row.text) ? 'error' : 'primary'"
          :highlight="entryError(f, i, row.text) !== false"
          @update:model-value="(v) => setEntries(f, (rs) => rs[i] && (rs[i].text = String(v)))"
          @blur="leaveEntry(f, i)"
        />
        <p v-if="entryError(f, i, row.text)" class="text-xs text-error">
          {{ entryError(f, i, row.text) }}
        </p>
        <slot :name="`row-${f.key}`" :value="row.name.trim()" />
      </div>
      <UButton
        icon="i-lucide-plus"
        color="neutral"
        variant="ghost"
        size="sm"
        class="self-start"
        :label="f.add"
        @click="setEntries(f, (rs) => rs.push({ name: '', text: '' }))"
      />
    </div>
    <div v-else-if="f.type === 'list' && f.add !== undefined" class="flex flex-col gap-2">
      <div v-for="(line, i) in lines(f)" :key="i" class="flex flex-col gap-1">
        <div class="flex gap-2">
          <UInput
            :model-value="line"
            :placeholder="f.placeholder ?? ''"
            v-bind="{ 'aria-label': `${f.label}, row ${i + 1}` }"
            autocomplete="off"
            class="min-w-0 flex-1 font-mono"
            @update:model-value="(v) => setLines(f, (ls) => (ls[i] = String(v)))"
          />
          <UButton
            icon="i-lucide-trash-2"
            color="neutral"
            variant="ghost"
            :aria-label="`Remove ${line || `row ${i + 1}`}`"
            @click="setLines(f, (ls) => ls.splice(i, 1))"
          />
        </div>
        <slot :name="`row-${f.key}`" :value="line.trim()" />
      </div>
      <UButton
        icon="i-lucide-plus"
        color="neutral"
        variant="ghost"
        size="sm"
        class="self-start"
        :label="f.add"
        @click="setLines(f, (ls) => ls.push(''))"
      />
    </div>
    <UTextarea
      v-else-if="f.type === 'textarea' || f.type === 'list' || f.type === 'json'"
      :model-value="values[f.key] ?? ''"
      :placeholder="f.placeholder ?? (f.type === 'json' ? '{ }' : '')"
      :rows="rows(f)"
      autoresize
      :ui="{ base: 'resize-y' }"
      :maxrows="Math.max(10, rows(f))"
      :class="['w-full', f.type === 'textarea' ? '' : 'font-mono']"
      @update:model-value="(v) => (values[f.key] = String(v))"
      @blur="leave(f)"
    />
    <div
      v-else-if="f.type === 'secret' && isSet(f.key) && !replacing.has(f.key)"
      role="group"
      :aria-label="f.label"
      class="flex items-center gap-2"
    >
      <span
        class="flex min-w-0 flex-1 items-center rounded-md border border-dashed border-default px-3 py-1.5 text-sm text-muted"
      >
        Saved. The value can't be shown again.
      </span>
      <UButton
        label="Replace"
        color="neutral"
        variant="outline"
        size="sm"
        :aria-label="`Replace ${f.label}`"
        @click="replacing.add(f.key)"
      />
    </div>
    <UInput
      v-else
      :model-value="values[f.key] ?? ''"
      :type="f.type === 'secret' ? 'password' : 'text'"
      :placeholder="
        f.type === 'secret' && isSet(f.key)
          ? 'Paste the new one; left blank, the saved one stays'
          : (f.placeholder ?? '')
      "
      autocomplete="off"
      class="w-full"
      @update:model-value="(v) => (values[f.key] = String(v))"
    />
    <!-- What a page adds under one field, e.g. the plugins an agent fetched. -->
    <slot :name="`after-${f.key}`" />
  </UFormField>
</template>
