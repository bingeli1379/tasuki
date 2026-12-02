<script setup lang="ts">
import { ref, watch } from 'vue'
import { ApiError, call, messageOf, sendJson } from '../api'

// The repositories agents work in, for an admin (D120). tasuki keeps a clone of each and
// fetches it before Runs; a deploy key is never sent back, only whether there is one.
const open = defineModel<boolean>('open', { required: true })

interface RepoView {
  name: string
  url: string
  auth: 'machine' | 'key'
  path: string
  defaultBranch?: string
  fetchedAt?: string
  error?: string
}

interface Row {
  name: string
  url: string
  auth: 'machine' | 'key'
  // A key pasted here; blank keeps the saved one.
  key: string
  saved?: RepoView
  replacing: boolean
}

const AUTHS: { value: Row['auth']; label: string }[] = [
  { value: 'machine', label: "This machine's git sign-in (ssh-agent, ~/.ssh)" },
  { value: 'key', label: 'A deploy key for this repository' },
]

const version = ref<number>()
const rows = ref<Row[]>([])
const loaded = ref(false)
const error = ref('')
const saving = ref(false)
const fetching = ref(false)
const toast = useToast()

function show(res: { version?: number; repos: RepoView[] }): void {
  version.value = res.version
  rows.value = res.repos.map((r) => ({
    name: r.name,
    url: r.url,
    auth: r.auth,
    key: '',
    saved: r,
    replacing: false,
  }))
  loaded.value = true
}

async function load(): Promise<void> {
  try {
    show(await call<{ version?: number; repos: RepoView[] }>('/api/repos'))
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

const unreachable = (repos: RepoView[]): string[] =>
  repos.filter((r) => r.error !== undefined).map((r) => r.name)

async function save(): Promise<void> {
  saving.value = true
  try {
    const repos = Object.fromEntries(
      rows.value.map((r) => [
        r.name.trim(),
        { url: r.url.trim(), auth: r.auth, ...(r.key.trim() === '' ? {} : { key: r.key }) },
      ]),
    )
    const res = await call<{ version?: number; repos: RepoView[] }>(
      '/api/repos',
      sendJson('PUT', {
        ...(version.value === undefined ? {} : { version: version.value }),
        repos,
      }),
    )
    show(res)
    const broken = unreachable(res.repos)
    // Saved either way; one git cannot reach stays on the page with what git said.
    if (broken.length === 0) {
      toast.add({ title: 'Saved and fetched: the next Run works on these', color: 'success' })
      open.value = false
    } else
      toast.add({
        title: `Saved, but ${broken.join(', ')} could not be fetched`,
        description: 'What git said is under each one.',
        color: 'error',
      })
  } catch (e) {
    if (e instanceof ApiError && e.status === 409)
      toast.add({
        title: 'Someone else saved the repositories meanwhile',
        description: 'Reload to see theirs; what you changed here is not kept.',
        color: 'error',
        actions: [{ label: 'Reload', onClick: () => void load() }],
      })
    else toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    saving.value = false
  }
}

// Fetches what is saved now, without saving what is on the page.
async function fetchNow(): Promise<void> {
  fetching.value = true
  try {
    const res = await call<{ version?: number; repos: RepoView[] }>(
      '/api/repos/fetch',
      sendJson('POST', {}),
    )
    for (const r of rows.value) {
      const fresh = res.repos.find((f) => f.name === r.saved?.name)
      if (fresh !== undefined) r.saved = fresh
    }
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    fetching.value = false
  }
}

function add(): void {
  rows.value.push({ name: '', url: '', auth: 'machine', key: '', replacing: false })
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Repositories"
    description="What agents work in. tasuki keeps a clone of each and fetches it before a Run; an agent adds a worktree from it, and an item names it by its name."
    :ui="{ content: 'sm:max-w-3xl', description: 'pe-8' }"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="subtle" :title="error" />
      <p v-else-if="!loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading the repositories…
      </p>
      <form v-else class="flex flex-col gap-4" @submit.prevent="save">
        <p v-if="rows.length === 0" class="text-sm text-muted">
          None yet: agents clone what an item names on their own, every time.
        </p>
        <div
          v-for="(r, i) in rows"
          :key="i"
          role="group"
          :aria-label="r.name || 'New repository'"
          class="flex flex-col gap-3 rounded-md border border-default p-3"
        >
          <div class="flex gap-2">
            <UFormField label="Name" class="w-40 shrink-0">
              <UInput
                v-model="r.name"
                placeholder="web"
                :disabled="r.saved !== undefined"
                autocomplete="off"
                class="w-full font-mono"
              />
            </UFormField>
            <UFormField label="URL" class="min-w-0 flex-1">
              <UInput
                v-model="r.url"
                placeholder="git@github.com:acme/web.git"
                autocomplete="off"
                class="w-full font-mono"
              />
            </UFormField>
            <UButton
              icon="i-lucide-trash-2"
              color="neutral"
              variant="ghost"
              class="self-end"
              :aria-label="`Remove ${r.name || 'this repository'}`"
              @click="rows.splice(i, 1)"
            />
          </div>
          <UFormField label="Sign-in">
            <USelect v-model="r.auth" :items="AUTHS" class="w-full" />
          </UFormField>
          <template v-if="r.auth === 'key'">
            <div
              v-if="r.saved?.auth === 'key' && !r.replacing"
              role="group"
              aria-label="Deploy key"
              class="flex items-center gap-2"
            >
              <span
                class="flex min-w-0 flex-1 items-center rounded-md border border-dashed border-default px-3 py-1.5 text-sm text-muted"
              >
                Saved. The key can't be shown again.
              </span>
              <UButton
                label="Replace"
                color="neutral"
                variant="outline"
                size="sm"
                @click="r.replacing = true"
              />
            </div>
            <UFormField
              v-else
              label="Deploy key"
              description="The private key, with write access when agents push. It works for this repository alone."
            >
              <UTextarea
                v-model="r.key"
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                :rows="3"
                autocomplete="off"
                class="w-full font-mono"
              />
            </UFormField>
          </template>
          <p v-if="r.saved?.error" class="text-xs break-words text-error">
            Could not fetch: {{ r.saved.error }}
          </p>
          <p v-else-if="r.saved?.fetchedAt" class="text-xs text-dimmed">
            Fetched {{ new Date(r.saved.fetchedAt).toLocaleString()
            }}{{ r.saved.defaultBranch ? `, default branch ${r.saved.defaultBranch}` : '' }}
          </p>
          <p v-else class="text-xs text-dimmed">Fetched when saved</p>
        </div>
        <UButton
          icon="i-lucide-plus"
          color="neutral"
          variant="ghost"
          size="sm"
          class="self-start"
          label="Add repository"
          @click="add"
        />
      </form>
    </template>
    <template #footer>
      <UButton
        label="Fetch now"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="ghost"
        :loading="fetching"
        :disabled="!loaded || rows.every((r) => r.saved === undefined)"
        @click="fetchNow"
      />
      <span class="ms-auto flex gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          :label="saving ? 'Saving and fetching…' : 'Save'"
          :loading="saving"
          :disabled="!loaded"
          @click="save"
        />
      </span>
    </template>
  </UModal>
</template>
