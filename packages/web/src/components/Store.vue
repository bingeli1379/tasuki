<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { call, messageOf, sendJson } from '../api'
import { toOptions, toValues, type OptionField as Field } from '../option-values'
import OptionFields from './OptionFields.vue'

// Which store the engine runs on, for an admin (D131). Saving opens the other store as it is
// and brings the engine back up on it; nothing moves over. A secret is never sent back.
const open = defineModel<boolean>('open', { required: true })

interface StoreView {
  plugin: string
  source: 'board' | 'config' | 'default'
  options: Record<string, unknown>
  secretsSet: string[]
  fields: Field[]
}

const BUILT_IN = [
  { label: 'SQLite', value: '@tasuki/sqlite', description: 'Files in the data folder' },
  {
    label: 'Postgres',
    value: '@tasuki/postgres',
    description: 'A database several machines reach',
  },
]
const OTHER = '_other'

const loaded = ref<StoreView>()
const kind = ref('')
const otherPlugin = ref('')
const fields = ref<Field[]>([])
const values = ref<Record<string, string>>({})
const error = ref('')
const saving = ref(false)
// Set once saved: the engine is coming back up on the new store.
const switching = ref(false)
const toast = useToast()

const plugin = computed(() => (kind.value === OTHER ? otherPlugin.value.trim() : kind.value))
const switched = computed(() => loaded.value !== undefined && plugin.value !== loaded.value.plugin)
const isSet = (key: string) => !switched.value && (loaded.value?.secretsSet.includes(key) ?? false)

function fill(form: Field[], options: Record<string, unknown>): void {
  fields.value = form
  values.value = toValues(form, options, switched.value ? [] : (loaded.value?.secretsSet ?? []))
}

async function load(): Promise<void> {
  try {
    const res = await call<StoreView>('/api/store')
    loaded.value = res
    const builtIn = BUILT_IN.some((b) => b.value === res.plugin)
    kind.value = builtIn ? res.plugin : OTHER
    otherPlugin.value = builtIn ? '' : res.plugin
    fill(res.fields, res.options)
    error.value = ''
  } catch (e) {
    error.value = messageOf(e)
  }
}

watch(open, (isOpen) => {
  if (!isOpen) return
  loaded.value = undefined
  switching.value = false
  error.value = ''
  void load()
})

async function pickPlugin(): Promise<void> {
  if (!loaded.value || plugin.value === '') return
  if (!switched.value) return fill(loaded.value.fields, loaded.value.options)
  try {
    const form = await call<{ fields: Field[] }>(
      `/api/store/form?plugin=${encodeURIComponent(plugin.value)}`,
    )
    fill(form.fields, {})
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}

// Until the engine answers again on the new store.
async function backUp(): Promise<void> {
  for (;;) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      if ((await fetch('/api/health')).ok) return
    } catch {
      // Down while it restarts.
    }
  }
}

async function save(): Promise<void> {
  saving.value = true
  try {
    const { setup } = await call<{ setup?: string }>(
      '/api/store',
      sendJson('PUT', {
        plugin: plugin.value,
        options: toOptions(fields.value, values.value, switched.value ? {} : loaded.value?.options),
      }),
    )
    switching.value = true
    await backUp()
    // The session belongs to the store left behind, so the board drops to sign-in on its own,
    // taking this dialog with it: the setup link has to be opened, not shown.
    location.assign(setup ?? '/')
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Store"
    :dismissible="false"
    description="Where the engine keeps its Runs, accounts and settings. Switching opens the other store as it is: an empty one starts like a fresh init, and the cards stay in their tracker."
    :ui="{ content: 'sm:max-w-2xl', description: 'pe-8' }"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="subtle" :title="error" />
      <p v-else-if="!loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading the store…
      </p>
      <p v-else-if="switching" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Starting again on the new store…
      </p>
      <form v-else class="flex flex-col gap-4" @submit.prevent="save">
        <UFormField
          label="Kind"
          :description="
            loaded.source === 'board'
              ? 'Now the one picked here, over the config file.'
              : loaded.source === 'config'
                ? 'Now the one in the config file.'
                : 'Now the default, SQLite in the data folder.'
          "
        >
          <USelect
            v-model="kind"
            :items="[
              ...BUILT_IN,
              {
                label: 'Another plugin',
                value: OTHER,
                description: 'An npm package or a built plugin folder',
              },
            ]"
            class="w-full"
            @update:model-value="pickPlugin"
          />
        </UFormField>
        <UFormField
          v-if="kind === OTHER"
          label="Package or folder"
          description="An npm package installed next to the config, or the path to a built plugin's folder."
        >
          <UInput
            v-model="otherPlugin"
            placeholder="@acme/tasuki-mysql"
            class="w-full"
            @change="pickPlugin"
          />
        </UFormField>
        <OptionFields
          v-model="values"
          :fields="fields"
          :choices="{}"
          :is-set="isSet"
          :lookup="false"
        />
      </form>
    </template>
    <template #footer>
      <span class="ms-auto flex gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          label="Switch"
          :loading="saving"
          :disabled="!loaded || plugin === '' || switching"
          @click="save"
        />
      </span>
    </template>
  </UModal>
</template>
