<script setup lang="ts">
import { runReport, TASK_STATUS_DISPLAY } from '@tasuki/core'
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import {
  ApiError,
  attachmentUrl,
  call,
  callText,
  hasInput,
  toolOf,
  messageOf,
  sendJson,
  type Approval,
  type Attachment,
  type Comment,
  type Item,
  type ItemDetail,
  type Run,
} from '../api'
import {
  AttachmentImage,
  EDITOR_PROPS,
  EDITOR_TOOLBAR,
  Embed,
  MARKDOWN_OPTIONS,
  ITEM_COMMENT_PROPS,
  toStoredMarkdown,
} from '../editor'
import { renderMarkdown } from '../markdown'
import { SPEAKER } from '../speaker'
import { TASK_COLOR } from '../task-status'
import ActivityLine from './ActivityLine.vue'
import TaskDetail from './TaskDetail.vue'

const props = defineProps<{
  itemRef: string
  statusName: (status: string) => string
  holdLabel: string
  // The card as the board has it: shown at once, while the rest is read.
  initial?: Item | undefined
  // Changes whenever the board sees this item change (status, version, Run): read again.
  seen: string
  columns: { status: string; displayName: string; outcomes: string[] }[]
  // Calls an agent on this item waits on a person for (D107).
  approvals: Approval[]
  // Allowing a call for good changes the agent, which only an admin does.
  isAdmin: boolean
}>()
const emit = defineEmits<{
  updated: [item: Item]
  move: [to: string]
  deleted: [ref: string]
  answered: []
}>()
const open = defineModel<boolean>('open', { required: true })

const detail = ref<ItemDetail>()
const error = ref('')
const editing = ref(false)
const draftTitle = ref('')
const draftBody = ref('')
const saving = ref(false)
const commentDraft = ref('')
// The comment whose delete waits for a second click.
const confirmingComment = ref<string>()
const deletingComment = ref(false)
// The comment thread can be folded away; the choice is the viewer's own and outlives the
// dialog. Storage may be blocked, so a failed read or write just keeps the default.
const COMMENTS_KEY = 'tasuki-comments-shown'
const readShown = (): boolean => {
  try {
    return localStorage.getItem(COMMENTS_KEY) !== 'false'
  } catch {
    return true
  }
}
const commentsShown = ref(readShown())
function toggleComments(): void {
  commentsShown.value = !commentsShown.value
  try {
    localStorage.setItem(COMMENTS_KEY, String(commentsShown.value))
  } catch {
    // Blocked storage: the choice lasts until the page reloads.
  }
}
const commenting = ref(false)
const uploading = ref(false)
const moving = ref(false)
const controlling = ref(false)
const confirmingDelete = ref(false)
const openTask = ref<string>()
const taskOpen = computed({
  get: () => openTask.value !== undefined,
  set: (value) => {
    if (!value) openTask.value = undefined
  },
})
const toast = useToast()
const bodyEditor = useTemplateRef('bodyEditor')
const fileInput = useTemplateRef('fileInput')
// The image attachment shown full size.
const preview = ref<Attachment>()

// Passed to UEditor once: a new object on each render makes it rebuild the editor and
// register its plugins twice ("Adding different instances of a keyed plugin").
const extensions = [Embed, AttachmentImage.configure({ itemRef: props.itemRef })]
// On the editable element itself, not the wrapper: padding and height on the wrapper are
// blank space a click does not reach the editor through.
const editorUi = {
  content:
    'markdown numbered h-auto [&_.ProseMirror]:min-h-[60vh] [&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2',
}
// What a person types is what the comment shows: a plain box saved as markdown turned a typed
// ">=22" into a quote.
const commentExtensions = [Embed]
const commentUi = {
  content: 'markdown h-auto [&_.ProseMirror]:min-h-24 [&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2',
}

const item = computed(() => detail.value?.item ?? props.initial)
// Who it can be assigned to; nobody when the tracker has no assignees (D133). A select item
// cannot carry an empty value, so unassigned has one of its own.
const UNASSIGNED = '-'
const people = ref<{ id: string; name: string }[]>([])
call<{ id: string; name: string }[]>('/api/people')
  .then((list) => (people.value = list))
  .catch(() => {})

async function assign(to: string): Promise<void> {
  const current = detail.value
  if (!current) return
  try {
    const assigned = await call<Item>(
      `/api/items/${encodeURIComponent(current.item.ref)}/assignee`,
      sendJson('PUT', { assignee: to === UNASSIGNED ? null : to }),
    )
    current.item = assigned
    emit('updated', assigned)
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}
const held = computed(() => item.value?.labels.includes(props.holdLabel) ?? false)
// Runs come newest first; once Stop was pressed on it there is nothing more to press.
const stoppable = computed(() => {
  const run = detail.value?.runs[0]
  return run?.state === 'running' && run.cancelMode !== 'hard'
})
const more = computed(() => [
  {
    label: 'Move to',
    icon: 'i-lucide-columns-3',
    children: props.columns
      .filter((c) => c.status !== item.value?.status)
      .map((c) => ({ label: c.displayName, onSelect: () => emit('move', c.status) })),
  },
  {
    label: 'Delete item',
    icon: 'i-lucide-trash-2',
    color: 'error' as const,
    onSelect: () => (confirmingDelete.value = true),
  },
])

const body = computed(() => (item.value ? renderMarkdown(item.value.body, item.value.ref) : ''))
const sections = computed(() =>
  (item.value?.sections ?? []).map((s) => ({
    name: s.name,
    html: renderMarkdown(s.body, props.itemRef),
  })),
)
// Newest first on screen. The API keeps them oldest first, the order agents read them in.
// What people and agents said; the records of what happened are under Activity.
const comments = computed(() =>
  (detail.value?.comments ?? [])
    .filter((c) => c.kind !== 'system')
    .map((c) => ({
      ...c,
      html: renderMarkdown(c.body, props.itemRef),
    }))
    .reverse(),
)

// Runs and the records of moves, newest first. The engine's comment on a Run's end says what
// the Run line already shows, so it is left out.
type Activity =
  | { kind: 'run'; at: string; run: Run }
  | { kind: 'log'; at: string; comment: Comment }
const activity = computed((): Activity[] => {
  const runs = detail.value?.runs ?? []
  const reports = runs.map((r) => runReport(r.rule, r.attempt))
  return [
    ...runs.map((run) => ({ kind: 'run' as const, at: run.startedAt, run })),
    ...(detail.value?.comments ?? [])
      .filter(
        (c) =>
          c.kind === 'system' &&
          !(c.author === 'engine' && reports.some((p) => c.body.startsWith(p))),
      )
      .map((c) => ({ kind: 'log' as const, at: c.createdAt, comment: c })),
  ].sort((a, b) => b.at.localeCompare(a.at))
})
// An agent stopped here and asked: the answer goes back to where its Run started.
const answerTo = computed(() => detail.value?.answerTo)

// Bumped by every change made here. A read that started before one does not have it, and
// is read again rather than shown over it.
let edits = 0

async function load(): Promise<void> {
  const at = edits
  try {
    const read = await call<ItemDetail>(`/api/items/${encodeURIComponent(props.itemRef)}`)
    if (at !== edits) return load()
    detail.value = read
    error.value = ''
  } catch (e) {
    error.value = messageOf(e)
  }
}

// Every opening starts clean and reads afresh: someone may have edited or commented in the
// tracker meanwhile, and a draft left from last time is not what the person came back for.
watch(
  () => [open.value, props.itemRef] as const,
  async ([isOpen]) => {
    if (!isOpen) return
    detail.value = undefined
    editing.value = false
    commentDraft.value = ''
    confirmingDelete.value = false
    error.value = ''
    await load()
  },
  { immediate: true },
)

// The board read itself again and this item changed: the engine moved it, a Run started or
// ended. Not mid-edit, where it would replace what the person is reading.
watch(
  () => props.seen,
  () => {
    if (open.value && detail.value !== undefined && !editing.value) void load()
  },
)

// Back from another tab, likely the tracker's own page: a comment made there changes nothing
// the board sees, so it is read here (D153).
function onVisible(): void {
  if (!document.hidden && open.value && detail.value !== undefined && !editing.value) void load()
}
onMounted(() => document.addEventListener('visibilitychange', onVisible))
onUnmounted(() => document.removeEventListener('visibilitychange', onVisible))

function startEdit(): void {
  if (!item.value) return
  draftTitle.value = item.value.title
  draftBody.value = item.value.body
  editing.value = true
}

async function save(): Promise<void> {
  const current = detail.value
  if (!current) return
  const changes: { title?: string; body?: string } = {}
  if (draftTitle.value !== current.item.title) changes.title = draftTitle.value
  // An untouched body is not sent: rewriting it could only lose formatting.
  const body = toStoredMarkdown(draftBody.value)
  if (body !== current.item.body) changes.body = body
  if (changes.title === undefined && changes.body === undefined) {
    editing.value = false
    return
  }
  saving.value = true
  try {
    const item = await call<Item>(
      `/api/items/${encodeURIComponent(current.item.ref)}`,
      sendJson('PATCH', { expectedVersion: current.item.version, ...changes }),
    )
    if (detail.value) detail.value.item = item
    edits++
    editing.value = false
    error.value = ''
    emit('updated', item)
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.data.item) {
      // Theirs is shown underneath; the draft stays, and saving again replaces theirs.
      if (detail.value) detail.value.item = e.data.item
      emit('updated', e.data.item)
      toast.add({
        title: `${e.data.item.ref} was changed by someone else`,
        description: 'Your edit is still here. Check their version below, then save again.',
        color: 'warning',
      })
      return
    }
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    saving.value = false
  }
}

async function addComment(): Promise<void> {
  const current = detail.value
  if (!current) return
  commenting.value = true
  try {
    const comment = await call<Comment>(
      `/api/items/${encodeURIComponent(current.item.ref)}/comments`,
      sendJson('POST', { body: toStoredMarkdown(commentDraft.value) }),
    )
    detail.value?.comments.push(comment)
    edits++
    commentDraft.value = ''
    error.value = ''
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    commenting.value = false
  }
}

async function answerAndSend(): Promise<void> {
  const current = detail.value
  if (!current) return
  commenting.value = true
  try {
    const item = await call<Item>(
      `/api/items/${encodeURIComponent(current.item.ref)}/answer`,
      sendJson('POST', { from: current.item.status, answer: toStoredMarkdown(commentDraft.value) }),
    )
    edits++
    commentDraft.value = ''
    emit('updated', item)
    open.value = false
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.data.item) emit('updated', e.data.item)
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    commenting.value = false
  }
}

// The attachment asking whether it should really go: deleting it cannot be undone. Its error
// shows by the list, where the person is looking, not at the top of the dialog.
const confirmingAttachment = ref<string>()
const removingAttachment = ref(false)
const attachmentError = ref('')
async function removeComment(id: string): Promise<void> {
  deletingComment.value = true
  try {
    await call(
      `/api/items/${encodeURIComponent(props.itemRef)}/comments/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
    edits++
    confirmingComment.value = undefined
    // Read again, as after any other change here.
    await load()
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    deletingComment.value = false
  }
}

async function removeAttachment(a: Attachment): Promise<void> {
  removingAttachment.value = true
  try {
    await call(
      `/api/items/${encodeURIComponent(props.itemRef)}/attachments/${encodeURIComponent(a.id)}`,
      { method: 'DELETE' },
    )
    edits++
    confirmingAttachment.value = undefined
    attachmentError.value = ''
    // Read again: the deletion left a line among the comments.
    await load()
  } catch (e) {
    attachmentError.value = messageOf(e)
  } finally {
    removingAttachment.value = false
  }
}

async function upload(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const current = detail.value
  if (!file || !current) return
  uploading.value = true
  try {
    const form = new FormData()
    form.append('file', file)
    const attachment = await call<Attachment>(
      `/api/items/${encodeURIComponent(current.item.ref)}/attachments`,
      { method: 'POST', body: form },
    )
    detail.value?.attachments.push(attachment)
    edits++
    error.value = ''
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    uploading.value = false
    input.value = ''
  }
}

function insert(attachment: Attachment): void {
  bodyEditor.value?.editor
    ?.chain()
    .focus()
    .setImage({ src: `attachment:${attachment.id}`, alt: attachment.filename })
    .run()
}

// Stop and hold leave the status alone; reading again shows the Run winding down.
async function control(action: 'stop' | 'hold' | 'release'): Promise<void> {
  const current = detail.value
  if (!current) return
  controlling.value = true
  try {
    const ref = encodeURIComponent(current.item.ref)
    const item = await call<Item>(
      action === 'stop' ? `/api/items/${ref}/stop` : `/api/items/${ref}/hold`,
      { method: action === 'stop' ? 'POST' : action === 'hold' ? 'PUT' : 'DELETE' },
    )
    emit('updated', item)
    await load()
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    controlling.value = false
  }
  // The engine ends a stopped agent within seconds: show it happen rather than leave
  // "stopping" up until the next opening.
  for (let i = 0; i < 30 && open.value; i++) {
    const run = detail.value?.runs[0]
    if (run?.state !== 'running' || run.cancelMode !== 'hard') break
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await load()
  }
}

async function remove(): Promise<void> {
  controlling.value = true
  try {
    await call(`/api/items/${encodeURIComponent(props.itemRef)}`, { method: 'DELETE' })
    emit('deleted', props.itemRef)
    open.value = false
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
    confirmingDelete.value = false
  } finally {
    controlling.value = false
  }
}

// What a person can conclude in the item's status, as the workflow lists it, each button
// named after where it goes (D82).
const outcomes = computed(() =>
  (props.columns.find((c) => c.status === item.value?.status)?.outcomes ?? []).map((to) => ({
    to,
    label: `→ ${props.columns.find((c) => c.status === to)?.displayName ?? to}`,
  })),
)

async function decide(to: string): Promise<void> {
  const current = detail.value
  if (!current) return
  moving.value = true
  try {
    const ref = encodeURIComponent(current.item.ref)
    const item = await call<Item>(
      `/api/items/${ref}/transition`,
      sendJson('POST', { from: current.item.status, to }),
    )
    if (detail.value) detail.value.item = item
    edits++
    error.value = ''
    emit('updated', item)
    open.value = false
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.data.item) {
      if (detail.value) detail.value.item = e.data.item
      emit('updated', e.data.item)
      toast.add({
        title: `${e.data.item.ref} was moved by someone else`,
        description: `It is in ${props.statusName(e.data.item.status)} now.`,
        color: 'warning',
      })
      return
    }
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    moving.value = false
  }
}

const taskStatus = (t: { status: string; statusName?: string }): string =>
  t.statusName ?? TASK_STATUS_DISPLAY[t.status] ?? t.status
const taskTitle = (ref: string): string =>
  detail.value?.tasks.find((t) => t.ref === ref)?.title ?? ref
// A blocker by its ref and title, so two tasks with similar titles cannot be mixed up.
const taskName = (ref: string): string => {
  const title = taskTitle(ref)
  return title === ref ? ref : `${ref} ${title}`
}

const isImage = (a: Attachment): boolean => a.mimeType.startsWith('image/')
const size = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`
const answering = ref('')
async function answer(a: Approval, decision: 'allow' | 'allow-always' | 'deny'): Promise<void> {
  answering.value = a.id
  try {
    await call(`/api/approvals/${a.id}`, sendJson('POST', { decision }))
    toast.add({
      title:
        decision === 'deny'
          ? 'Denied: the agent asks on the item instead'
          : decision === 'allow'
            ? 'Allowed once: the agent carries on'
            : `Allowed for good on ${a.agent}: the agent carries on`,
      color: decision === 'deny' ? 'neutral' : 'success',
    })
    emit('answered')
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    answering.value = ''
  }
}

const outcomeColor = (r: Run): 'primary' | 'success' | 'warning' | 'error' | 'neutral' =>
  r.outcome === undefined
    ? 'primary'
    : r.outcome === 'succeeded'
      ? 'success'
      : r.outcome === 'failed' || r.outcome === 'max_attempts'
        ? 'error'
        : r.outcome === 'needs_input' || r.outcome === 'blocked_manual'
          ? 'warning'
          : 'neutral'
const authorOf = (c: Comment): string =>
  c.author === 'human' ? (c.authorName ?? 'You') : c.author === 'agent' ? 'Agent' : 'Engine'
// The timeline dot: a Run's in the colour of how it ended, a person's line in grey.
const DOT: Record<ReturnType<typeof outcomeColor>, string> = {
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  error: 'bg-error',
  neutral: 'bg-accented',
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="item?.ref ?? itemRef"
    :dismissible="!editing && commentDraft.trim() === ''"
    :description="item ? statusName(item.status) : 'Loading…'"
    :ui="{
      content: 'sm:max-w-5xl',
      header: 'py-3 sm:py-3 min-h-0',
      description: 'sr-only',
      close: 'top-1.5 end-4',
    }"
  >
    <!-- Ref and status on one quiet line; the item's own title below is the heading. -->
    <template #title>
      <span class="flex items-center gap-2 text-sm">
        <span class="font-medium text-dimmed">{{ item?.ref ?? itemRef }}</span>
        <UBadge
          v-if="item"
          :label="statusName(item.status)"
          color="neutral"
          variant="subtle"
          size="sm"
        />
        <USelect
          v-if="item && detail && people.length > 0"
          :model-value="item.assignee ?? UNASSIGNED"
          :items="[
            { label: 'Unassigned', value: UNASSIGNED },
            ...people.map((p) => ({ label: p.name, value: p.id })),
          ]"
          icon="i-lucide-user"
          size="xs"
          variant="ghost"
          @update:model-value="(v) => assign(String(v))"
        />
      </span>
    </template>
    <template #body>
      <div class="flex flex-col gap-8">
        <UAlert v-if="error" color="error" variant="subtle" :title="error" />
        <UAlert
          v-if="confirmingDelete"
          color="error"
          variant="subtle"
          :title="`Delete ${itemRef} with its tasks, comments and attachments?`"
          description="This cannot be undone."
          :actions="[
            {
              label: 'Keep it',
              color: 'neutral',
              variant: 'outline',
              onClick: () => (confirmingDelete = false),
            },
            { label: 'Delete for good', color: 'error', loading: controlling, onClick: remove },
          ]"
        />

        <template v-if="item">
          <section v-if="!editing" class="flex flex-col gap-3">
            <!-- The buttons drop under a long title rather than squeeze it. -->
            <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <h2 class="min-w-64 flex-1 text-xl font-semibold">
                {{ item.title }}
                <UBadge
                  v-if="held"
                  label="On hold"
                  color="warning"
                  variant="subtle"
                  size="sm"
                  class="ms-1 align-middle"
                />
              </h2>
              <span class="ms-auto flex shrink-0 flex-wrap justify-end gap-2">
                <UButton
                  v-if="stoppable"
                  label="Stop"
                  color="error"
                  variant="outline"
                  size="sm"
                  :disabled="controlling"
                  @click="control('stop')"
                />
                <UButton
                  :label="held ? 'Release' : 'Hold'"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  :disabled="controlling || !detail"
                  @click="control(held ? 'release' : 'hold')"
                />
                <UButton
                  label="Edit"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  :disabled="!detail"
                  @click="startEdit"
                />
                <UDropdownMenu
                  :items="more"
                  :content="{ align: 'end' }"
                  :ui="{ itemLeadingIcon: 'size-4' }"
                >
                  <UButton
                    icon="i-lucide-ellipsis"
                    aria-label="More actions"
                    color="neutral"
                    variant="outline"
                    size="sm"
                  />
                </UDropdownMenu>
              </span>
            </div>
            <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
            <div v-if="item.body" class="markdown" v-html="body" />
            <p v-else class="text-sm text-muted">No description.</p>
            <section
              v-for="s in sections"
              :key="s.name"
              class="flex flex-col gap-1"
              :aria-label="s.name"
            >
              <h3 class="text-sm font-semibold text-highlighted">{{ s.name }}</h3>
              <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
              <div class="markdown" v-html="s.html" />
            </section>
          </section>

          <!-- Not a <form>: the editor toolbar buttons would submit it. -->
          <div v-else class="flex flex-col gap-3">
            <UFormField label="Title" required>
              <UInput v-model="draftTitle" required class="w-full" />
            </UFormField>
            <div class="flex flex-col gap-1">
              <span class="text-sm font-medium">Body</span>
              <UEditor
                ref="bodyEditor"
                v-slot="{ editor }"
                v-model="draftBody"
                content-type="markdown"
                :markdown="MARKDOWN_OPTIONS"
                :image="false"
                :mention="false"
                :extensions="extensions"
                :editor-props="EDITOR_PROPS"
                class="rounded-md border border-default"
                :ui="editorUi"
              >
                <UEditorToolbar
                  :editor="editor"
                  :items="EDITOR_TOOLBAR"
                  class="flex-wrap border-b border-default px-2 py-1"
                />
              </UEditor>
            </div>
            <div class="flex justify-end gap-2">
              <UButton label="Cancel" color="neutral" variant="outline" @click="editing = false" />
              <UButton label="Save" :loading="saving" @click="save" />
            </div>
          </div>
        </template>

        <p v-if="!detail && !error" class="flex items-center gap-2 text-sm text-muted">
          <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
          Loading tasks, runs and comments…
        </p>

        <template v-if="detail">
          <!-- Work on the left, what came with it on the right, so a row never stretches across
               the whole dialog. -->
          <div class="grid gap-8 lg:grid-cols-[minmax(0,1fr)_16rem]">
            <div class="flex min-w-0 flex-col gap-8">
              <section aria-labelledby="tasks-heading" class="flex flex-col gap-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <h3 id="tasks-heading" class="text-sm font-semibold text-highlighted">Tasks</h3>
                  <!-- The last outcome is the way forward, so it is the solid one. -->
                  <span v-if="outcomes.length > 0" class="ms-auto flex flex-wrap justify-end gap-2">
                    <UButton
                      v-for="({ to, label }, i) in outcomes"
                      :key="to"
                      :label="label"
                      size="sm"
                      :color="i === outcomes.length - 1 ? 'primary' : 'neutral'"
                      :variant="i === outcomes.length - 1 ? 'solid' : 'outline'"
                      :disabled="moving"
                      @click="decide(to)"
                    />
                  </span>
                </div>
                <p v-if="detail.tasks.length === 0" class="text-sm text-muted">No tasks yet.</p>
                <ol class="flex flex-col">
                  <li v-for="t in detail.tasks" :key="t.ref" :aria-label="`Task ${t.title}`">
                    <!-- The whole row opens the task, so the status lines up with what it belongs to. -->
                    <button
                      type="button"
                      class="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto_6.5rem] items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary"
                      @click="openTask = t.ref"
                    >
                      <span class="flex min-w-0 flex-col">
                        <span class="truncate">
                          <span class="text-muted">{{ t.ref }}</span> {{ t.title }}
                        </span>
                        <span
                          v-if="t.blockedBy.length > 0"
                          class="flex items-center gap-1 truncate text-xs text-muted"
                        >
                          <UIcon name="i-lucide-corner-down-right" class="size-3.5 shrink-0" />
                          Waits for {{ t.blockedBy.map(taskName).join(', ') }}
                        </span>
                      </span>
                      <span class="text-xs text-muted">{{ t.origin }}</span>
                      <UBadge
                        :label="taskStatus(t)"
                        :color="TASK_COLOR[t.status] ?? 'neutral'"
                        variant="subtle"
                        size="sm"
                        class="justify-self-end"
                      />
                    </button>
                  </li>
                </ol>
              </section>

              <section aria-labelledby="comments-heading" class="flex flex-col gap-3">
                <h3 id="comments-heading" class="text-sm font-semibold text-highlighted">
                  Comments
                </h3>
                <!-- Not a <form>: the editor toolbar buttons would submit it. -->
                <div class="flex flex-col gap-2">
                  <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <span id="item-comment-label" class="text-sm font-medium">{{
                      answerTo ? 'Answer the agent' : 'Add a comment'
                    }}</span>
                    <span v-if="answerTo" class="text-sm text-muted"
                      >its run goes on from {{ statusName(answerTo) }}</span
                    >
                  </div>
                  <UEditor
                    v-slot="{ editor }"
                    v-model="commentDraft"
                    content-type="markdown"
                    :markdown="MARKDOWN_OPTIONS"
                    :image="false"
                    :mention="false"
                    :extensions="commentExtensions"
                    :editor-props="ITEM_COMMENT_PROPS"
                    class="rounded-md border border-default"
                    :ui="commentUi"
                  >
                    <UEditorToolbar
                      :editor="editor"
                      :items="EDITOR_TOOLBAR"
                      class="flex-wrap border-b border-default px-2 py-1"
                    />
                  </UEditor>
                  <span class="flex gap-2 self-end">
                    <UButton
                      label="Comment"
                      :color="answerTo ? 'neutral' : 'primary'"
                      :variant="answerTo ? 'ghost' : 'solid'"
                      :loading="commenting"
                      :disabled="commentDraft.trim() === ''"
                      @click="addComment"
                    />
                    <UButton
                      v-if="answerTo"
                      :label="`Answer and send to ${statusName(answerTo)}`"
                      icon="i-lucide-corner-up-left"
                      :loading="commenting"
                      :disabled="commentDraft.trim() === ''"
                      @click="answerAndSend"
                    />
                  </span>
                </div>
                <p v-if="comments.length === 0" class="text-sm text-muted">No comments yet.</p>
                <UButton
                  v-else
                  :label="`${comments.length} ${comments.length === 1 ? 'comment' : 'comments'} · ${commentsShown ? 'Hide' : 'Show'}`"
                  :icon="commentsShown ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
                  :aria-expanded="commentsShown"
                  aria-controls="comment-thread"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  class="self-start"
                  @click="toggleComments"
                />
                <!-- Rows of 1fr to 0fr slide the thread shut at its own height; hidden once shut. -->
                <div
                  id="comment-thread"
                  class="grid transition-[grid-template-rows,visibility] duration-300 ease-out"
                  :class="commentsShown ? 'grid-rows-[1fr]' : 'invisible grid-rows-[0fr]'"
                >
                  <div class="flex min-h-0 flex-col gap-3 overflow-hidden">
                    <article
                      v-for="c in comments"
                      :key="c.id"
                      :aria-label="`Comment by ${authorOf(c)}`"
                      class="rounded-md border p-3"
                      :class="SPEAKER[c.author].card"
                    >
                      <p class="mb-2 flex items-center gap-2 text-xs text-muted">
                        <UIcon :name="SPEAKER[c.author].icon" class="size-4 shrink-0" />
                        <span class="text-sm font-semibold text-highlighted">{{
                          authorOf(c)
                        }}</span>
                        <UBadge
                          v-if="c.kind !== 'note'"
                          :label="c.kind"
                          size="sm"
                          variant="subtle"
                        />
                        <time :datetime="c.createdAt">{{
                          new Date(c.createdAt).toLocaleString()
                        }}</time>
                        <span v-if="c.mine" class="ms-auto flex gap-1">
                          <template v-if="confirmingComment === c.id">
                            <UButton
                              label="Delete"
                              color="error"
                              size="xs"
                              :loading="deletingComment"
                              @click="removeComment(c.id)"
                            />
                            <UButton
                              label="Keep"
                              color="neutral"
                              variant="ghost"
                              size="xs"
                              @click="confirmingComment = undefined"
                            />
                          </template>
                          <UButton
                            v-else
                            icon="i-lucide-trash-2"
                            color="neutral"
                            variant="ghost"
                            size="xs"
                            aria-label="Delete comment"
                            @click="confirmingComment = c.id"
                          />
                        </span>
                      </p>
                      <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
                      <div class="markdown" v-html="c.html" />
                    </article>
                  </div>
                </div>
              </section>
            </div>
            <aside class="flex min-w-0 flex-col gap-8 lg:border-l lg:border-default lg:pl-6">
              <section aria-labelledby="attachments-heading" class="flex flex-col gap-2">
                <div class="flex items-center justify-between">
                  <h3 id="attachments-heading" class="text-sm font-semibold text-highlighted">
                    Attachments
                  </h3>
                  <!-- The browser's own file input reads "Choose file, no file chosen" in the
                       system language; a button opens it instead. -->
                  <input
                    ref="fileInput"
                    type="file"
                    aria-label="Attach a file"
                    tabindex="-1"
                    class="sr-only"
                    :disabled="uploading"
                    @change="upload"
                  />
                  <UButton
                    label="Attach"
                    icon="i-lucide-paperclip"
                    color="neutral"
                    variant="ghost"
                    size="sm"
                    :loading="uploading"
                    @click="fileInput?.click()"
                  />
                </div>
                <p v-if="detail.attachments.length === 0" class="text-sm text-muted">None yet.</p>
                <ul class="flex flex-col gap-2">
                  <li
                    v-for="a in detail.attachments"
                    :key="a.id"
                    class="flex min-w-0 items-center gap-3 text-sm"
                  >
                    <!-- Every attachment the same row; an image's square is its thumbnail. -->
                    <button
                      v-if="isImage(a)"
                      type="button"
                      :aria-label="`Preview ${a.filename}`"
                      class="size-11 shrink-0 cursor-zoom-in overflow-hidden rounded-md bg-elevated ring-1 ring-(--ui-border-muted) focus-visible:outline-2 focus-visible:outline-primary"
                      @click="preview = a"
                    >
                      <img
                        :src="attachmentUrl(detail.item.ref, a.id)"
                        alt=""
                        loading="lazy"
                        class="size-full object-cover"
                      />
                    </button>
                    <span
                      v-else
                      class="flex size-11 shrink-0 items-center justify-center rounded-md bg-elevated text-muted"
                    >
                      <UIcon name="i-lucide-file" class="size-5" />
                    </span>
                    <span class="flex min-w-0 flex-col">
                      <a
                        :href="attachmentUrl(detail.item.ref, a.id)"
                        target="_blank"
                        class="truncate hover:underline"
                      >
                        {{ a.filename }}
                      </a>
                      <span class="text-xs text-muted">{{ size(a.size) }}</span>
                    </span>
                    <span class="ml-auto flex shrink-0 items-center gap-1">
                      <UButton
                        v-if="editing && isImage(a)"
                        label="Insert"
                        :aria-label="`Insert ${a.filename}`"
                        size="xs"
                        color="neutral"
                        variant="outline"
                        @click="insert(a)"
                      />
                      <template v-if="confirmingAttachment === a.id">
                        <UButton
                          label="Keep"
                          size="xs"
                          color="neutral"
                          variant="ghost"
                          @click="confirmingAttachment = undefined"
                        />
                        <UButton
                          label="Delete"
                          :aria-label="`Delete ${a.filename} for good`"
                          size="xs"
                          color="error"
                          :loading="removingAttachment"
                          @click="removeAttachment(a)"
                        />
                      </template>
                      <UButton
                        v-else
                        icon="i-lucide-trash-2"
                        :aria-label="`Delete ${a.filename}`"
                        size="xs"
                        color="neutral"
                        variant="ghost"
                        class="text-dimmed hover:text-error"
                        @click="((confirmingAttachment = a.id), (attachmentError = ''))"
                      />
                    </span>
                  </li>
                </ul>
                <p v-if="attachmentError" role="alert" class="text-sm text-error">
                  {{ attachmentError }}
                </p>
              </section>

              <section
                v-if="approvals.length > 0"
                aria-labelledby="approvals-heading"
                class="flex flex-col gap-2 rounded-lg bg-warning/10 p-3"
              >
                <h3 id="approvals-heading" class="text-sm font-semibold text-highlighted">
                  Waiting for you
                </h3>
                <div
                  v-for="a in approvals"
                  :key="a.id"
                  :aria-label="`${a.agent} asks to use ${a.tool}`"
                  class="flex flex-col gap-2 text-sm"
                >
                  <p class="min-w-0 break-words">
                    <code class="font-mono">{{ a.agent }}</code> asks to use
                    <code class="font-mono break-words" :title="a.tool">{{
                      toolOf(a.tool).name
                    }}</code>
                    <template v-if="toolOf(a.tool).server !== undefined">
                      from the MCP server
                      <code class="font-mono break-words">{{ toolOf(a.tool).server }}</code>
                    </template>
                  </p>
                  <template v-if="hasInput(a.input)">
                    <span class="text-xs text-muted">Input</span>
                    <pre
                      class="max-h-32 overflow-auto rounded bg-default p-2 font-mono text-xs break-all whitespace-pre-wrap"
                      >{{ callText(a.input) }}</pre>
                  </template>
                  <span class="flex flex-wrap gap-2">
                    <UButton
                      label="Approve"
                      size="sm"
                      :loading="answering === a.id"
                      @click="answer(a, 'allow')"
                    />
                    <UButton
                      v-if="isAdmin"
                      label="Always allow"
                      size="sm"
                      color="neutral"
                      variant="outline"
                      :disabled="answering === a.id"
                      @click="answer(a, 'allow-always')"
                    />
                    <UButton
                      label="Deny"
                      size="sm"
                      color="error"
                      variant="ghost"
                      :disabled="answering === a.id"
                      @click="answer(a, 'deny')"
                    />
                  </span>
                </div>
              </section>

              <section aria-labelledby="activity-heading" class="flex flex-col gap-2">
                <h3 id="activity-heading" class="text-sm font-semibold text-highlighted">
                  Activity
                </h3>
                <p v-if="activity.length === 0" class="text-sm text-muted">Nothing yet.</p>
                <!-- A timeline: the line keeps the entries apart from the heading above them. -->
                <ul
                  v-if="activity.length > 0"
                  class="ms-1 flex flex-col gap-4 border-s border-default ps-4"
                >
                  <template v-for="a in activity" :key="a.kind === 'run' ? a.run.id : a.comment.id">
                    <li
                      v-if="a.kind === 'run'"
                      :aria-label="`Run ${a.run.rule} attempt ${a.run.attempt}`"
                      class="relative flex flex-col gap-1 text-sm"
                    >
                      <span
                        aria-hidden="true"
                        class="absolute -start-[21.5px] top-1.5 size-2.5 rounded-full ring-4 ring-(--ui-bg)"
                        :class="DOT[outcomeColor(a.run)]"
                      />
                      <!-- Three lines, as a person's move: what happened, from where to where, who. -->
                      <span
                        class="flex flex-wrap items-center gap-1.5 font-medium text-highlighted"
                      >
                        <span>Ran {{ a.run.rule }}</span>
                        <span v-if="a.run.attempt > 1" class="text-muted"
                          >attempt {{ a.run.attempt }}</span
                        >
                        <span v-if="a.run.target !== detail.item.ref"
                          >on {{ taskTitle(a.run.target) }}</span
                        >
                        <UBadge
                          :label="
                            a.run.outcome ??
                            (a.run.cancelMode === undefined ? 'running' : 'stopping')
                          "
                          :color="outcomeColor(a.run)"
                          variant="subtle"
                          size="sm"
                        />
                      </span>
                      <span
                        v-if="a.run.from && a.run.target === detail.item.ref"
                        class="flex flex-wrap items-center gap-1"
                      >
                        <UBadge
                          :label="statusName(a.run.from)"
                          color="neutral"
                          variant="outline"
                          size="sm"
                        />
                        <template v-if="a.run.to">
                          <span aria-hidden="true" class="text-muted">→</span>
                          <span class="sr-only">to</span>
                          <UBadge
                            :label="statusName(a.run.to)"
                            color="neutral"
                            variant="outline"
                            size="sm"
                          />
                        </template>
                      </span>
                      <ul
                        v-if="a.run.denials && a.run.denials.length > 0"
                        :aria-label="`Refused to run ${a.run.rule}`"
                        class="flex flex-col gap-0.5 text-xs text-error"
                      >
                        <li v-for="(d, i) in a.run.denials" :key="i" class="flex gap-1">
                          <UIcon name="i-lucide-ban" class="mt-0.5 size-3 shrink-0" />
                          <span
                            >Refused {{ d.tool }}:
                            <code class="font-mono break-all">{{ callText(d.input) }}</code></span
                          >
                        </li>
                      </ul>
                      <span class="text-xs text-muted">
                        {{ a.run.agent }},
                        <time :datetime="a.run.startedAt">{{
                          new Date(a.run.startedAt).toLocaleString()
                        }}</time>
                      </span>
                    </li>
                    <ActivityLine v-else :comment="a.comment" :unit-ref="detail.item.ref" />
                  </template>
                </ul>
              </section>
            </aside>
          </div>

          <TaskDetail
            v-if="openTask"
            v-model:open="taskOpen"
            :task-ref="openTask"
            :agent-working="detail.runs[0]?.state === 'running'"
            :task-title="taskTitle"
            @changed="load"
          />

          <UModal
            :open="preview !== undefined"
            :title="preview?.filename ?? ''"
            :ui="{ content: 'sm:max-w-4xl' }"
            @update:open="(v) => !v && (preview = undefined)"
          >
            <template #body>
              <img
                v-if="preview"
                :src="attachmentUrl(detail.item.ref, preview.id)"
                :alt="preview.filename"
                class="mx-auto max-h-[75vh] rounded-lg object-contain"
              />
            </template>
          </UModal>
        </template>
      </div>
    </template>
  </UModal>
</template>
