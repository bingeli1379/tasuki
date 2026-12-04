<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ApiError, call, messageOf, sendJson } from '../api'
import { pickFirstChoices, toOptions, toValues, type OptionField as Field } from '../option-values'
import OptionFields from './OptionFields.vue'

// Which tracker the engine runs on, for an admin (D105). The form is the plugin's own; a
// secret is never sent back, only whether it is set (D106).
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ saved: [] }>()

interface TrackerView {
  version?: number
  plugin: string
  options: Record<string, unknown>
  secretsSet: string[]
  fields: Field[]
  lookup: boolean
}

const OTHER = '_other'

// The official plugins, each with whether this engine has it installed (D146).
interface Offered {
  package: string
  label: string
  description: string
  installed: boolean
  install?: string
}
const offered = ref<Offered[]>([])
const kinds = computed(() => [
  ...offered.value.map((p) => ({
    label: p.label,
    value: p.package,
    description: p.installed ? p.description : 'Not installed',
  })),
  { label: 'Another plugin', value: OTHER, description: 'An npm package or a built plugin folder' },
])

const loaded = ref<TrackerView>()
const kind = ref('')
const otherPlugin = ref('')
const fields = ref<Field[]>([])
const lookup = ref(false)
const values = ref<Record<string, string>>({})
const choices = ref<Record<string, { value: string; label: string }[]>>({})
const error = ref('')
const looking = ref(false)
const saving = ref(false)
const toast = useToast()

const plugin = computed(() => (kind.value === OTHER ? otherPlugin.value.trim() : kind.value))
const missing = computed(() => offered.value.find((p) => p.package === kind.value && !p.installed))
const switched = computed(() => loaded.value !== undefined && plugin.value !== loaded.value.plugin)
const isSet = (key: string) => !switched.value && (loaded.value?.secretsSet.includes(key) ?? false)

function fill(view: { fields: Field[]; lookup: boolean }, options: Record<string, unknown>): void {
  fields.value = view.fields
  lookup.value = view.lookup
  values.value = toValues(
    view.fields,
    options,
    switched.value ? [] : (loaded.value?.secretsSet ?? []),
  )
  // What is saved shows as a choice of its own until a lookup brings the real list.
  choices.value = Object.fromEntries(
    view.fields
      .filter((f) => f.type === 'select' && f.choices === undefined && values.value[f.key] !== '')
      .map((f) => [
        f.key,
        [{ value: values.value[f.key] ?? '', label: values.value[f.key] ?? '' }],
      ]),
  )
  lookedUpFrom = source.value
}

// A select a lookup fills holds a value of the place it was looked up in, e.g. a Jira
// project's issue type: when what it was looked up from changes, it is emptied to look up
// again rather than kept pointing into the old place.
const looksUp = (f: Field) => f.type === 'select' && f.choices === undefined
const source = computed(() =>
  JSON.stringify(fields.value.filter((f) => !looksUp(f)).map((f) => values.value[f.key] ?? '')),
)
let lookedUpFrom = ''
watch(source, (now) => {
  if (!lookup.value || now === lookedUpFrom) return
  lookedUpFrom = now
  for (const f of fields.value.filter(looksUp)) values.value[f.key] = ''
  choices.value = {}
})

async function load(): Promise<void> {
  try {
    const [res, plugins] = await Promise.all([
      call<TrackerView>('/api/tracker'),
      call<Offered[]>('/api/tracker/plugins'),
    ])
    loaded.value = res
    offered.value = plugins
    const builtIn = plugins.some((p) => p.package === res.plugin)
    kind.value = builtIn ? res.plugin : OTHER
    otherPlugin.value = builtIn ? '' : res.plugin
    fill(res, res.options)
    error.value = ''
    // A saved tracker has what a lookup needs, so its selects show names rather than ids
    // without a click; a new one waits for the form to be filled.
    if (res.lookup && res.version !== undefined) void lookUp()
  } catch (e) {
    error.value = messageOf(e)
  }
}

watch(open, (isOpen) => {
  if (!isOpen) return
  loaded.value = undefined
  error.value = ''
  void load()
})

// Another plugin brings another form; back to the one in use brings back what is saved.
async function pickPlugin(): Promise<void> {
  if (!loaded.value || plugin.value === '') return
  if (missing.value !== undefined) return fill({ fields: [], lookup: false }, {})
  if (!switched.value) return fill(loaded.value, loaded.value.options)
  try {
    fill(
      await call<{ fields: Field[]; lookup: boolean }>(
        `/api/tracker/form?plugin=${encodeURIComponent(plugin.value)}`,
      ),
      {},
    )
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}

async function lookUp(): Promise<void> {
  looking.value = true
  try {
    choices.value = await call(
      '/api/tracker/choices',
      sendJson('POST', {
        plugin: plugin.value,
        options: toOptions(fields.value, values.value, switched.value ? {} : loaded.value?.options),
      }),
    )
    values.value = pickFirstChoices(
      values.value,
      choices.value,
      new Set(fields.value.filter((f) => f.required === true).map((f) => f.key)),
      new Set(fields.value.filter((f) => f.multiple === true).map((f) => f.key)),
    )
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    looking.value = false
  }
}

// After `tasuki plugin add`, without reopening the page.
async function checkAgain(): Promise<void> {
  try {
    offered.value = await call<Offered[]>('/api/tracker/plugins')
    await pickPlugin()
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}

async function copy(text: string): Promise<void> {
  await navigator.clipboard.writeText(text)
  toast.add({ title: 'Copied', color: 'success' })
}

async function save(): Promise<void> {
  saving.value = true
  try {
    const version = loaded.value?.version
    await call(
      '/api/tracker',
      sendJson('PUT', {
        ...(version === undefined ? {} : { version }),
        plugin: plugin.value,
        options: toOptions(fields.value, values.value, switched.value ? {} : loaded.value?.options),
      }),
    )
    toast.add({ title: 'Saved: the engine runs on it now', color: 'success' })
    open.value = false
    emit('saved')
  } catch (e) {
    if (e instanceof ApiError && e.status === 409)
      toast.add({
        title: 'Someone else saved the tracker meanwhile',
        description: 'Reload to see theirs; what you changed here is not kept.',
        color: 'error',
        actions: [{ label: 'Reload', onClick: () => void load() }],
      })
    else toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Tracker"
    :dismissible="false"
    description="Where the items live. Changing it needs an empty board and no agent running."
    :ui="{ content: 'sm:max-w-2xl', description: 'pe-8' }"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="subtle" :title="error" />
      <p v-else-if="!loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading the tracker…
      </p>
      <form v-else class="flex flex-col gap-4" @submit.prevent="save">
        <UFormField label="Kind">
          <USelect v-model="kind" :items="kinds" class="w-full" @update:model-value="pickPlugin" />
        </UFormField>
        <UAlert
          v-if="missing"
          color="warning"
          variant="subtle"
          :title="`${missing.label} is not installed on this engine`"
        >
          <template #description>
            <span class="flex flex-col items-start gap-2">
              <span class="flex items-start gap-2 self-stretch">
                <code class="min-w-0 flex-1 font-mono text-xs break-all">{{
                  missing.install
                }}</code>
                <UButton
                  icon="i-lucide-copy"
                  aria-label="Copy"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="copy(missing.install ?? '')"
                />
              </span>
              <UButton
                label="Check again"
                color="neutral"
                variant="outline"
                size="xs"
                @click="checkAgain"
              />
            </span>
          </template>
        </UAlert>
        <UFormField
          v-if="kind === OTHER"
          label="Package or folder"
          description="An npm package installed next to the config, or the path to a built plugin's folder; ~ works, and a relative one starts from the config's folder."
        >
          <UInput
            v-model="otherPlugin"
            placeholder="@acme/tasuki-linear"
            class="w-full"
            @change="pickPlugin"
          />
        </UFormField>
        <OptionFields
          v-model="values"
          :fields="fields"
          :choices="choices"
          :is-set="isSet"
          :lookup="lookup"
        />
        <div v-if="lookup">
          <UButton
            label="Look up"
            icon="i-lucide-search"
            color="neutral"
            variant="outline"
            :loading="looking"
            @click="lookUp"
          />
        </div>
      </form>
    </template>
    <template #footer>
      <span class="ms-auto flex gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          label="Save"
          :loading="saving"
          :disabled="!loaded || plugin === '' || missing !== undefined"
          @click="save"
        />
      </span>
    </template>
  </UModal>
</template>
