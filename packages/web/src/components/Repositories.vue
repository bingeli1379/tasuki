<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ApiError, call, messageOf, sendJson } from '../api'

// The repositories agents work in, for an admin (D120). tasuki keeps a clone of each and
// fetches it before Runs. SSH keys are kept apart, each repository naming the one it uses; a
// key is never sent back, only its name.
const open = defineModel<boolean>('open', { required: true })

interface RepoView {
  name: string
  url: string
  key?: string
  path: string
  defaultBranch?: string
  fetchedAt?: string
  error?: string
}

interface Listing {
  version?: number
  keys: string[]
  repos: RepoView[]
}

interface KeyRow {
  name: string
  // A key pasted here; blank keeps the saved one.
  key: string
  saved: boolean
}

interface RepoRow {
  name: string
  url: string
  // The name of its key, or MACHINE.
  key: string
  saved?: RepoView
}

const MACHINE = '_machine'

const version = ref<number>()
const keys = ref<KeyRow[]>([])
const repos = ref<RepoRow[]>([])
const loaded = ref(false)
const error = ref('')
const saving = ref(false)
const fetching = ref(false)
const toast = useToast()

const keyItems = computed(() => [
  { value: MACHINE, label: "This machine's git sign-in (ssh-agent, ~/.ssh)" },
  ...keys.value
    .filter((k) => k.name.trim() !== '')
    .map((k) => ({ value: k.name.trim(), label: k.name.trim() })),
])
// An account's url ends in /*: its repositories are cloned when an agent asks for one.
const isAccount = (url: string): boolean => /\/\*(\.git)?$/.test(url.trim())
const usedBy = (key: string): string[] =>
  repos.value.filter((r) => r.key === key).map((r) => r.name || 'a new repository')

function show(res: Listing): void {
  version.value = res.version
  keys.value = res.keys.map((name) => ({ name, key: '', saved: true }))
  repos.value = res.repos.map((r) => ({
    name: r.name,
    url: r.url,
    key: r.key ?? MACHINE,
    saved: r,
  }))
  loaded.value = true
}

async function load(): Promise<void> {
  try {
    show(await call<Listing>('/api/repos'))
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
    const body = {
      keys: Object.fromEntries(
        keys.value.map((k) => [k.name.trim(), k.key.trim() === '' ? {} : { key: k.key }]),
      ),
      repos: Object.fromEntries(
        repos.value.map((r) => [
          r.name.trim(),
          { url: r.url.trim(), ...(r.key === MACHINE ? {} : { key: r.key }) },
        ]),
      ),
    }
    const res = await call<Listing>(
      '/api/repos',
      sendJson('PUT', {
        ...(version.value === undefined ? {} : { version: version.value }),
        ...body,
      }),
    )
    show(res)
    const broken = res.repos.filter((r) => r.error !== undefined).map((r) => r.name)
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
    const res = await call<Listing>('/api/repos/fetch', sendJson('POST', {}))
    for (const r of repos.value) {
      const fresh = res.repos.find((f) => f.name === r.saved?.name)
      if (fresh !== undefined) r.saved = fresh
    }
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    fetching.value = false
  }
}

// With a single key, a new repository most likely uses it.
function addRepo(): void {
  const only = keys.value.length === 1 ? keys.value[0]?.name.trim() : undefined
  repos.value.push({ name: '', url: '', key: only || MACHINE })
}

// A key taken off leaves the repositories on it on this machine's sign-in.
function removeKey(i: number): void {
  const name = keys.value[i]?.name.trim()
  keys.value.splice(i, 1)
  for (const r of repos.value) if (r.key === name) r.key = MACHINE
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Repositories"
    :dismissible="false"
    description="What agents work in. tasuki keeps a clone of each and fetches it before a Run; an agent adds a worktree from it, and an item names it by its name. An account stands for all its repositories, each cloned the first time an agent needs it."
    :ui="{ content: 'sm:max-w-3xl', description: 'pe-8' }"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="subtle" :title="error" />
      <p v-else-if="!loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading the repositories…
      </p>
      <form v-else class="flex flex-col gap-6" @submit.prevent="save">
        <section aria-label="SSH keys" class="flex flex-col gap-3">
          <div>
            <h3 class="font-semibold text-highlighted">SSH keys</h3>
            <p class="text-sm text-muted">
              Private keys for git over ssh, each pasted once. One on your account, or a machine
              user's, serves every repository it can reach; a deploy key serves its own. Not needed
              when this machine signs in already. A plugin on the Agents page fetched from a
              repository or an account below signs in the same way.
            </p>
          </div>
          <div
            v-for="(k, i) in keys"
            :key="i"
            role="group"
            :aria-label="k.name || 'New key'"
            class="flex flex-col gap-2 rounded-md border border-default p-3"
          >
            <div class="flex gap-2">
              <UFormField label="Name" class="min-w-0 flex-1">
                <UInput
                  v-model="k.name"
                  placeholder="github-me"
                  :disabled="k.saved"
                  autocomplete="off"
                  class="w-full font-mono"
                />
              </UFormField>
              <UButton
                icon="i-lucide-trash-2"
                color="neutral"
                variant="ghost"
                class="self-end"
                :aria-label="`Remove ${k.name || 'this key'}`"
                @click="removeKey(i)"
              />
            </div>
            <span
              v-if="k.saved"
              class="flex items-center rounded-md border border-dashed border-default px-3 py-1.5 text-sm text-muted"
            >
              Saved. The key can't be shown again; to change it, remove it and add it again.
            </span>
            <UFormField v-else label="Private key">
              <!-- A password box, as for a token: the key is never on screen. -->
              <UInput
                v-model="k.key"
                type="password"
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                autocomplete="off"
                class="w-full font-mono"
              />
            </UFormField>
            <p v-if="usedBy(k.name.trim()).length > 0" class="text-xs text-dimmed">
              Used by {{ usedBy(k.name.trim()).join(', ') }}
            </p>
          </div>
          <UButton
            icon="i-lucide-plus"
            color="neutral"
            variant="ghost"
            size="sm"
            class="self-start"
            label="Add SSH key"
            @click="keys.push({ name: '', key: '', saved: false })"
          />
        </section>

        <section aria-label="Repositories" class="flex flex-col gap-3">
          <h3 class="font-semibold text-highlighted">Repositories</h3>
          <p v-if="repos.length === 0" class="text-sm text-muted">
            None yet: agents clone what an item names on their own, every time.
          </p>
          <div
            v-for="(r, i) in repos"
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
              <UFormField label="URL" hint="owner/* for a whole account" class="min-w-0 flex-1">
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
                @click="repos.splice(i, 1)"
              />
            </div>
            <UFormField label="Sign-in">
              <USelect v-model="r.key" :items="keyItems" class="w-full" />
            </UFormField>
            <p v-if="isAccount(r.url)" class="text-xs text-dimmed">
              Each repository under it is cloned the first time an agent asks for it, as
              {{ r.name || '<name>' }}/&lt;repository&gt;. Plugins fetched from it use its sign-in.
            </p>
            <p v-else-if="r.saved?.error" class="text-xs break-words text-error">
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
            @click="addRepo"
          />
        </section>
      </form>
    </template>
    <template #footer>
      <UButton
        label="Fetch now"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="ghost"
        :loading="fetching"
        :disabled="!loaded || repos.every((r) => r.saved === undefined)"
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
