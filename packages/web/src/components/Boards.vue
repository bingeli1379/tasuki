<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ApiError, call, messageOf, sendJson, type Account, type Board } from '../api'

// The boards the engine serves, for an admin (D155): add, rename, remove, and who sees each.
const open = defineModel<boolean>('open', { required: true })
const props = defineProps<{ signsIn: boolean }>()
const emit = defineEmits<{ saved: [] }>()

interface Row {
  // Unset until saved: the engine names a new board after what it is called.
  id?: string
  name: string
  people: string[]
}

const version = ref<number>()
const rows = ref<Row[]>([])
const accounts = ref<Account[]>([])
const loaded = ref(false)
const error = ref('')
const saving = ref(false)
const toast = useToast()

const everyone = computed(() =>
  accounts.value
    .filter((a) => a.access !== 'admin')
    .map((a) => ({ label: a.displayName || a.username, value: a.userId })),
)

async function load(): Promise<void> {
  try {
    const [res, people] = await Promise.all([
      call<{ version?: number; boards: Board[] }>('/api/boards'),
      props.signsIn ? call<Account[]>('/api/accounts') : Promise.resolve([]),
    ])
    version.value = res.version
    rows.value = res.boards.map((b) => ({ id: b.id, name: b.name, people: b.people ?? [] }))
    accounts.value = people
    loaded.value = true
    error.value = ''
  } catch (e) {
    error.value = messageOf(e)
  }
}

watch(open, (isOpen) => {
  if (!isOpen) return
  loaded.value = false
  error.value = ''
  void load()
})

async function save(): Promise<void> {
  saving.value = true
  try {
    const boards = rows.value.map((r) => ({
      ...(r.id === undefined ? {} : { id: r.id }),
      name: r.name,
      // Nobody picked: everyone sees it.
      ...(r.people.length === 0 ? {} : { people: r.people }),
    }))
    await call(
      '/api/boards',
      sendJson('PUT', {
        ...(version.value === undefined ? {} : { version: version.value }),
        boards,
      }),
    )
    toast.add({ title: 'Saved: each board runs on its own from now', color: 'success' })
    open.value = false
    emit('saved')
  } catch (e) {
    if (e instanceof ApiError && e.status === 409)
      toast.add({
        title: 'Someone else saved the boards meanwhile',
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
    title="Boards"
    :dismissible="false"
    description="Each board has its own tracker, workflow and cards, and they all run at once. Agents, repositories, the store and the limits are shared."
    :ui="{ content: 'sm:max-w-2xl', description: 'pe-8' }"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="subtle" :title="error" />
      <p v-else-if="!loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading the boards…
      </p>
      <form v-else class="flex flex-col gap-3" @submit.prevent="save">
        <div
          v-for="(row, i) in rows"
          :key="row.id ?? `new-${i}`"
          class="flex items-end gap-2"
          :aria-label="`Board ${i + 1}`"
          role="group"
        >
          <UFormField label="Name" class="flex-1">
            <UInput v-model="row.name" class="w-full" placeholder="GitHub issues" />
          </UFormField>
          <UFormField v-if="signsIn" label="Who sees it" class="flex-1">
            <USelectMenu
              v-model="row.people"
              :items="everyone"
              value-key="value"
              multiple
              placeholder="Everyone"
              :content="{ align: 'end' }"
              class="w-full"
            />
          </UFormField>
          <UButton
            icon="i-lucide-trash-2"
            color="neutral"
            variant="ghost"
            :aria-label="`Remove ${row.name}`"
            :disabled="rows.length === 1"
            @click="rows.splice(i, 1)"
          />
        </div>
        <p v-if="signsIn" class="text-xs text-muted">Admins see every board.</p>
        <UButton
          label="Add board"
          icon="i-lucide-plus"
          color="neutral"
          variant="outline"
          class="self-start"
          @click="rows.push({ name: '', people: [] })"
        />
      </form>
    </template>
    <template #footer>
      <span class="ms-auto flex gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton label="Save" :loading="saving" :disabled="!loaded" @click="save" />
      </span>
    </template>
  </UModal>
</template>
