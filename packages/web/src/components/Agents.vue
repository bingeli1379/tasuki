<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { ApiError, call, messageOf, sendJson } from '../api'
import { toOptions, toValues, type OptionField } from '../option-values'
import OptionFields from './OptionFields.vue'

// The agents rules pick from, for an admin (D107). Each form is its runner plugin's own; a
// secret is never sent back, only whether it is set (D106). Saved, the next Run uses it.
const open = defineModel<boolean>('open', { required: true })

interface AgentView {
  name: string
  plugin: string
  options: Record<string, unknown>
  secretsSet: string[]
  fields: OptionField[]
  // Plugins its runner fetched from a git repository, and the commit each is on (D118).
  fetched?: FetchedPlugin[]
}

interface FetchedPlugin {
  source: string
  commit?: string
  checkedAt?: string
  error?: string
}

// One plugin a marketplace lists, as a line under Plugins (D118).
interface RowChoice {
  value: string
  label: string
  description?: string
  unavailable?: string
}

// How an MCP server stood at the last check (D119).
interface Connection {
  status: string
  fix?: string
}

interface Checked {
  findings: Finding[]
  connections: Record<string, Record<string, Connection>>
}

interface Finding {
  level: 'error' | 'warning'
  where: string
  message: string
  fix?: string
}

interface Agent {
  name: string
  // What is saved under this name, unset for one added here.
  saved?: AgentView
  kind: string
  otherPlugin: string
  fields: OptionField[]
  values: Record<string, string>
}

const BUILT_IN = [
  { label: 'claude', value: '@tasuki/claude-cli' },
  { label: 'codex', value: '@tasuki/codex-cli' },
]
const OTHER = '_other'

const version = ref<number>()
const agents = ref<Agent[]>([])
const picked = ref('')
const findings = ref<Finding[]>()
const connections = ref<Checked['connections']>({})
const connectionOf = (server: string): Connection | undefined =>
  connections.value[current.value?.name ?? '']?.[server]
const error = ref('')
const loaded = ref(false)
const saving = ref(false)
const saveError = ref('')
const formEl = useTemplateRef<HTMLFormElement>('form')
const adding = ref(false)
const newName = ref('')
const newKind = ref(BUILT_IN[0]?.value ?? '')
const toast = useToast()
// What is being fetched again: one source, ALL of them, or nothing.
const ALL = '*'
const updating = ref('')
const fetchedOf = (source: string): FetchedPlugin | undefined =>
  current.value?.saved?.fetched?.find((f) => f.source === source)
// A source tasuki fetches rather than a folder on this machine (D118).
const isGit = (source: string): boolean =>
  /^(https?|ssh|git|file):\/\//.test(source) || /^[\w.-]+@[\w.-]+:/.test(source)

// The saved agent's plugins fetched again now: one source, or all of them; what is on the
// page but not saved yet is not.
async function updatePlugins(a: Agent, source?: string): Promise<void> {
  const saved = a.saved
  if (saved === undefined) return
  updating.value = source ?? ALL
  try {
    const res = await call<{ fetched: FetchedPlugin[] }>(
      `/api/agents/${encodeURIComponent(a.name)}/plugins/update`,
      sendJson('POST', source === undefined ? {} : { source }),
    )
    saved.fetched = res.fetched
    const failed = res.fetched.filter((f) => f.error !== undefined)
    toast.add(
      failed.length === 0
        ? { title: 'Plugins up to date: the next Run uses them' }
        : { title: `Could not fetch ${failed.map((f) => f.source).join(', ')}`, color: 'error' },
    )
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    updating.value = ''
  }
}

const pluginOf = (a: Agent): string => (a.kind === OTHER ? a.otherPlugin.trim() : a.kind)
const current = computed(() => agents.value.find((a) => a.name === picked.value))

// The lines under Plugins that name a marketplace, each with what it lists and what is ticked;
// null for a line looked at that is an ordinary one, or could not be read (its fetch says why
// once saved).
const markets = ref<Record<string, { rows: RowChoice[]; picked: string[] } | null>>({})
const plugins = (a: Agent): string[] =>
  a.values['plugins'] ? (JSON.parse(a.values['plugins']) as string[]) : []
let lookingFor: ReturnType<typeof setTimeout> | undefined
watch(
  () => current.value?.values['plugins'],
  () => {
    clearTimeout(lookingFor)
    lookingFor = setTimeout(() => void lookUp(), 600)
  },
)
async function lookUp(): Promise<void> {
  const a = current.value
  if (a === undefined || !a.fields.some((f) => f.key === 'plugins')) return
  for (const line of plugins(a).map((l) => l.trim())) {
    if (line === '' || line in markets.value) continue
    markets.value[line] = null
    try {
      const res = await call<{ rows: RowChoice[] | null }>(
        '/api/agents/expand',
        sendJson('POST', { plugin: pluginOf(a), key: 'plugins', value: line }),
      )
      if (res.rows !== null) markets.value[line] = { rows: res.rows, picked: [] }
    } catch {
      // An ordinary row as far as the page goes.
    }
  }
}
// The marketplace's line gives way to the plugins ticked, less those already there.
function pickFrom(a: Agent, source: string): void {
  const m = markets.value[source]
  if (!m) return
  const lines = plugins(a)
  const fresh = m.picked.filter((v) => !lines.some((l) => l.trim() === v))
  lines.splice(
    lines.findIndex((l) => l.trim() === source),
    1,
    ...fresh,
  )
  a.values['plugins'] = lines.length === 0 ? '' : JSON.stringify(lines)
}
const isSet = (key: string): boolean => {
  const a = current.value
  return (
    a?.saved !== undefined && pluginOf(a) === a.saved.plugin && a.saved.secretsSet.includes(key)
  )
}
const findingsOf = (name: string): Finding[] =>
  (findings.value ?? []).filter((f) => f.where === `agent ${name}`)
const kindOf = (plugin: string): string =>
  BUILT_IN.some((b) => b.value === plugin) ? plugin : OTHER

async function check(): Promise<void> {
  findings.value = undefined
  try {
    const res = await call<Checked>('/api/agents/check')
    findings.value = res.findings
    connections.value = res.connections
  } catch (e) {
    findings.value = [{ level: 'error', where: `agent ${picked.value}`, message: messageOf(e) }]
  }
}

// checked: what a save's own check found, shown as it is instead of asking again.
async function load(checked?: Checked): Promise<void> {
  saveError.value = ''
  try {
    const res = await call<{ version?: number; agents: AgentView[] }>('/api/agents')
    version.value = res.version
    agents.value = res.agents.map((a) => ({
      name: a.name,
      saved: a,
      kind: kindOf(a.plugin),
      otherPlugin: kindOf(a.plugin) === OTHER ? a.plugin : '',
      fields: a.fields,
      values: toValues(a.fields, a.options, a.secretsSet),
    }))
    if (!agents.value.some((a) => a.name === picked.value))
      picked.value = agents.value[0]?.name ?? ''
    loaded.value = true
    error.value = ''
    if (checked === undefined) void check()
    else {
      findings.value = checked.findings
      connections.value = checked.connections
    }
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

// Another plugin brings another form; back to the saved one brings back what is saved.
async function pickPlugin(a: Agent): Promise<void> {
  const plugin = pluginOf(a)
  if (plugin === '') return
  if (a.saved !== undefined && plugin === a.saved.plugin) {
    a.fields = a.saved.fields
    a.values = toValues(a.fields, a.saved.options, a.saved.secretsSet)
    return
  }
  try {
    const form = await call<{ fields: OptionField[]; defaults: Record<string, unknown> }>(
      `/api/agents/form?plugin=${encodeURIComponent(plugin)}`,
    )
    a.fields = form.fields
    a.values = toValues(form.fields, form.defaults)
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}

async function add(): Promise<void> {
  const name = newName.value.trim()
  if (name === '') return
  if (agents.value.some((a) => a.name === name))
    return void toast.add({ title: `There is an agent ${name} already`, color: 'error' })
  const agent: Agent = { name, kind: newKind.value, otherPlugin: '', fields: [], values: {} }
  agents.value.push(agent)
  picked.value = name
  adding.value = false
  newName.value = ''
  await pickPlugin(agents.value.at(-1) ?? agent)
}

function remove(name: string): void {
  agents.value = agents.value.filter((a) => a.name !== name)
  picked.value = agents.value[0]?.name ?? ''
}

async function copy(text: string): Promise<void> {
  await navigator.clipboard.writeText(text)
  toast.add({ title: 'Copied', color: 'success' })
}

async function save(): Promise<void> {
  saving.value = true
  saveError.value = ''
  try {
    const body = Object.fromEntries(
      agents.value.map((a) => [
        a.name,
        {
          plugin: pluginOf(a),
          options: toOptions(
            a.fields,
            a.values,
            a.saved !== undefined && pluginOf(a) === a.saved.plugin ? a.saved.options : {},
          ),
        },
      ]),
    )
    const res = await call<Checked & { version: number }>(
      '/api/agents',
      sendJson('PUT', {
        ...(version.value === undefined ? {} : { version: version.value }),
        agents: body,
      }),
    )
    const broken = [
      ...new Set(
        res.findings.filter((f) => f.level === 'error').map((f) => f.where.replace(/^agent /, '')),
      ),
    ]
    if (broken.length === 0) {
      toast.add({ title: 'Saved: the next Run uses it', color: 'success' })
      open.value = false
      return
    }
    // Saved all the same: what is wrong may only be put right outside, e.g. a sign-in on this
    // machine. The page stays open on it (D119).
    await load(res)
    picked.value = broken[0] ?? picked.value
    await nextTick()
    // The errors are at the top of the agent's form, where the save left them out of sight.
    formEl.value?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    saveError.value = `Saved, but ${broken.join(', ')} ${broken.length === 1 ? 'has' : 'have'} the errors shown above: ${broken.length === 1 ? 'its' : 'their'} rules start nothing until they are fixed.`
  } catch (e) {
    if (e instanceof ApiError && e.status === 409)
      toast.add({
        title: 'Someone else saved the agents meanwhile',
        description: 'Reload to see theirs; what you changed here is not kept.',
        color: 'error',
        actions: [{ label: 'Reload', onClick: () => void load() }],
      })
    // Next to Save, where it was pressed, and kept until the next try.
    else saveError.value = messageOf(e)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Agents"
    :dismissible="false"
    description="What rules run on. A rule picks one by name; a save applies from the next Run."
    :ui="{ content: 'sm:max-w-3xl', description: 'pe-8' }"
  >
    <template #body>
      <UAlert v-if="error" color="error" variant="subtle" :title="error" />
      <p v-else-if="!loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Loading the agents…
      </p>
      <div v-else class="flex flex-col gap-4">
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            v-for="a in agents"
            :key="a.name"
            :label="a.name"
            :color="a.name === picked ? 'primary' : 'neutral'"
            :variant="a.name === picked ? 'solid' : 'outline'"
            size="sm"
            :icon="
              findingsOf(a.name).some((f) => f.level === 'error')
                ? 'i-lucide-circle-alert'
                : undefined
            "
            @click="picked = a.name"
          />
          <UButton
            v-if="!adding"
            label="Add agent"
            icon="i-lucide-plus"
            color="neutral"
            variant="ghost"
            size="sm"
            @click="adding = true"
          />
        </div>
        <form v-if="adding" class="flex flex-wrap items-end gap-2" @submit.prevent="add">
          <UFormField label="Name" description="Lowercase; a rule picks it by this, for good.">
            <UInput v-model="newName" placeholder="claude-review" autofocus />
          </UFormField>
          <UFormField label="Runs on">
            <USelect
              v-model="newKind"
              :items="[...BUILT_IN, { label: 'Another plugin', value: OTHER }]"
            />
          </UFormField>
          <UButton type="submit" label="Add" />
          <UButton label="Cancel" color="neutral" variant="ghost" @click="adding = false" />
        </form>
        <p v-if="agents.length === 0" class="text-sm text-muted">
          No agents: rules have nothing to run on.
        </p>
        <form v-if="current" ref="form" class="flex flex-col gap-4" @submit.prevent="save">
          <p v-if="findings === undefined" class="flex items-center gap-2 text-sm text-muted">
            <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
            Checking {{ current.name }}…
          </p>
          <UAlert
            v-for="(f, i) in findingsOf(current.name)"
            :key="i"
            :color="f.level === 'error' ? 'error' : 'warning'"
            variant="subtle"
            :title="f.message"
          >
            <template v-if="f.fix" #description>
              <span class="flex items-start gap-2">
                <code class="min-w-0 flex-1 font-mono text-xs break-all">{{ f.fix }}</code>
                <UButton
                  icon="i-lucide-copy"
                  aria-label="Copy"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="copy(f.fix)"
                />
              </span>
            </template>
          </UAlert>
          <UFormField label="Runs on">
            <USelect
              v-model="current.kind"
              :items="[...BUILT_IN, { label: 'Another plugin', value: OTHER }]"
              class="w-full"
              @update:model-value="pickPlugin(current)"
            />
          </UFormField>
          <UFormField
            v-if="current.kind === OTHER"
            label="Package or folder"
            description="An npm package installed next to the config, or the path to a built plugin's folder; ~ works, and a relative one starts from the config's folder."
          >
            <UInput
              v-model="current.otherPlugin"
              placeholder="@acme/tasuki-gemini"
              class="w-full"
              @change="pickPlugin(current)"
            />
          </UFormField>
          <OptionFields v-model="current.values" :fields="current.fields" :is-set="isSet">
            <template #row-plugins="{ value }">
              <div
                v-if="markets[value]"
                role="group"
                :aria-label="`Plugins of ${value}`"
                class="mt-2 flex flex-col gap-3 rounded-md border border-default p-3"
              >
                <!-- One group, so the field's label stays on the field and each box has its own. -->
                <UCheckboxGroup
                  legend="A marketplace: tick the plugins to put in its place."
                  :model-value="markets[value]?.picked"
                  :items="
                    (markets[value]?.rows ?? []).map((row) => ({
                      label: row.label,
                      ...((row.unavailable ?? row.description) === undefined
                        ? {}
                        : { description: row.unavailable ?? row.description }),
                      value: row.value || `unavailable:${row.label}`,
                      disabled: row.unavailable !== undefined,
                    }))
                  "
                  :ui="{ legend: 'text-sm font-normal text-muted mb-2' }"
                  @update:model-value="
                    (v) => markets[value] && (markets[value].picked = v as string[])
                  "
                />
                <UButton
                  class="self-start"
                  size="sm"
                  :label="
                    (markets[value]?.picked.length ?? 0) === 1
                      ? 'Add 1 plugin'
                      : `Add ${markets[value]?.picked.length ?? 0} plugins`
                  "
                  :disabled="(markets[value]?.picked.length ?? 0) === 0"
                  @click="pickFrom(current, value)"
                />
              </div>
              <p v-else class="flex min-w-0 items-center gap-2 ps-1 text-xs text-dimmed">
                <template v-if="fetchedOf(value)">
                  <span class="min-w-0 truncate">
                    {{
                      fetchedOf(value)?.commit === undefined
                        ? 'Not fetched yet'
                        : `On ${fetchedOf(value)?.commit?.slice(0, 7)}`
                    }}{{
                      fetchedOf(value)?.checkedAt === undefined
                        ? ''
                        : `, checked ${new Date(fetchedOf(value)?.checkedAt ?? '').toLocaleString()}`
                    }}
                  </span>
                  <UButton
                    icon="i-lucide-refresh-cw"
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    :aria-label="`Update ${value}`"
                    :loading="updating === value"
                    :disabled="updating !== ''"
                    @click="updatePlugins(current, value)"
                  />
                </template>
                <span v-else-if="value === ''" />
                <span v-else-if="isGit(value)">Fetched when saved</span>
                <span v-else>On this machine</span>
              </p>
              <p v-if="fetchedOf(value)?.error" class="ps-1 text-xs text-error">
                {{ fetchedOf(value)?.error }}
              </p>
            </template>
            <template #row-mcpServers="{ value }">
              <template v-if="value !== ''">
                <p v-if="findings === undefined" class="text-xs text-dimmed">Checking…</p>
                <p
                  v-else-if="connectionOf(value)?.status === 'connected'"
                  class="flex items-center gap-1 text-xs text-success"
                >
                  <UIcon name="i-lucide-circle-check" class="size-3.5" />
                  Connected
                </p>
                <template v-else-if="connectionOf(value)?.status === 'needs-auth'">
                  <p class="flex items-center gap-1 text-xs text-error">
                    <UIcon name="i-lucide-circle-alert" class="size-3.5" />
                    Needs a sign-in: a token in its headers, or sign in once on this machine
                  </p>
                  <span v-if="connectionOf(value)?.fix" class="flex items-start gap-2">
                    <code class="min-w-0 flex-1 font-mono text-xs break-all text-muted">{{
                      connectionOf(value)?.fix
                    }}</code>
                    <UButton
                      icon="i-lucide-copy"
                      :aria-label="`Copy the sign-in for ${value}`"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      @click="copy(connectionOf(value)?.fix ?? '')"
                    />
                  </span>
                </template>
                <p
                  v-else-if="connectionOf(value) !== undefined"
                  class="flex items-center gap-1 text-xs text-error"
                >
                  <UIcon name="i-lucide-circle-alert" class="size-3.5" />
                  {{ connectionOf(value)?.status }}
                </p>
                <p v-else class="text-xs text-dimmed">Checked when saved</p>
              </template>
            </template>
            <template #after-plugins>
              <UButton
                v-if="current.saved?.fetched?.length"
                label="Update all"
                icon="i-lucide-refresh-cw"
                color="neutral"
                variant="outline"
                size="sm"
                class="mt-2 self-start"
                :loading="updating === ALL"
                :disabled="updating !== ''"
                @click="updatePlugins(current)"
              />
            </template>
          </OptionFields>
          <div>
            <UButton
              :label="`Remove ${current.name}`"
              icon="i-lucide-trash-2"
              color="error"
              variant="ghost"
              size="sm"
              @click="remove(current.name)"
            />
          </div>
        </form>
      </div>
    </template>
    <template #footer>
      <UAlert
        v-if="saveError"
        color="error"
        variant="subtle"
        :title="saveError"
        class="me-auto min-w-0 flex-1"
        :ui="{ title: 'break-words' }"
      />
      <span class="ms-auto flex shrink-0 gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          :label="saving ? 'Saving and checking…' : 'Save'"
          :loading="saving"
          :disabled="!loaded"
          @click="save"
        />
      </span>
    </template>
  </UModal>
</template>
