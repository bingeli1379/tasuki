<script setup lang="ts">
import { TASK_STATUS_DISPLAY } from '@tasuki/core'
import { computed, ref, watch } from 'vue'
import { ApiError, call, messageOf, sendJson, type Comment, type TaskDetail } from '../api'
import {
  AttachmentImage,
  EDITOR_PROPS,
  EDITOR_TOOLBAR,
  Embed,
  MARKDOWN_OPTIONS,
  TASK_COMMENT_PROPS,
  toStoredMarkdown,
} from '../editor'
import { renderMarkdown } from '../markdown'
import { SPEAKER } from '../speaker'
import ActivityLine from './ActivityLine.vue'
import { TASK_COLOR } from '../task-status'

const props = defineProps<{
  taskRef: string
  // Tasks are edited and deleted only while no agent works on the item (D86).
  agentWorking: boolean
  taskTitle: (ref: string) => string
}>()
// The item detail reads its task list again after any change made here.
const emit = defineEmits<{ changed: [] }>()
const open = defineModel<boolean>('open', { required: true })

const detail = ref<TaskDetail>()
const error = ref('')
const busy = ref(false)
const editing = ref(false)
const draftTitle = ref('')
const draftBody = ref('')
const confirmingDelete = ref(false)
const commentDraft = ref('')
// The comment whose delete waits for a second click.
const confirmingComment = ref<string>()
const toast = useToast()

const extensions = [Embed, AttachmentImage.configure({ itemRef: props.taskRef })]
const editorUi = {
  content:
    'markdown h-auto [&_.ProseMirror]:min-h-[30vh] [&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2',
}
const commentExtensions = [Embed]
const commentUi = {
  content: 'markdown h-auto [&_.ProseMirror]:min-h-20 [&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2',
}

const body = computed(() =>
  detail.value ? renderMarkdown(detail.value.task.body, detail.value.task.ref) : '',
)
const sections = computed(() =>
  (detail.value?.task.sections ?? []).map((s) => ({
    name: s.name,
    html: renderMarkdown(s.body, props.taskRef),
  })),
)
// Newest first on screen. The API keeps them oldest first, the order agents read them in.
// What people and agents said; the lines buttons and moves leave go to the activity.
const comments = computed(() =>
  (detail.value?.comments ?? [])
    .filter((c) => c.kind !== 'system')
    .map((c) => ({
      ...c,
      html: renderMarkdown(c.body, props.taskRef),
    }))
    .reverse(),
)
const activity = computed(() =>
  (detail.value?.comments ?? []).filter((c) => c.kind === 'system').reverse(),
)
// A dispatch rule's agent on this task; once Stop was pressed there is nothing more to press.
const stoppable = computed(() => {
  const run = detail.value?.runs[0]
  return run?.state === 'running' && run.cancelMode !== 'hard'
})

// The person's edges of the task diagram (state-machine.md, D74).
// Rarely needed, so out of the way, as the item detail keeps Delete item.
const more = computed(() => [
  {
    label: props.agentWorking ? 'Delete task (stop the agent first)' : 'Delete task',
    icon: 'i-lucide-trash-2',
    color: 'error' as const,
    disabled: busy.value || props.agentWorking,
    onSelect: () => (confirmingDelete.value = true),
  },
])
const moves = computed((): { label: string; to: string }[] => {
  switch (detail.value?.task.status) {
    case 'to-do':
    case 'in-progress':
      return [{ label: 'Take over', to: 'manual' }]
    case 'manual':
      return [
        { label: 'Hand back', to: 'to-do' },
        { label: 'Mark done', to: 'done' },
      ]
    case 'done':
      return [
        { label: 'Reopen as To Do', to: 'to-do' },
        { label: 'Reopen as Manual', to: 'manual' },
      ]
    default:
      return []
  }
})

// Bumped by every change made here. A read that started before one does not have it, and
// is read again rather than shown over it.
let edits = 0

async function load(): Promise<void> {
  const at = edits
  try {
    const read = await call<TaskDetail>(`/api/tasks/${encodeURIComponent(props.taskRef)}`)
    if (at !== edits) return load()
    detail.value = read
    error.value = ''
  } catch (e) {
    error.value = messageOf(e)
  }
}

watch(
  () => [open.value, props.taskRef] as const,
  async ([isOpen]) => {
    if (!isOpen) return
    detail.value = undefined
    editing.value = false
    confirmingDelete.value = false
    await load()
  },
  { immediate: true },
)

// A 409 carries the task as it is now; show it and let the person decide again.
async function act(work: () => Promise<void>, conflict: string): Promise<void> {
  busy.value = true
  try {
    await work()
    error.value = ''
    emit('changed')
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      toast.add({ title: conflict, color: 'warning' })
      await load()
      emit('changed')
      return
    }
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    busy.value = false
  }
}

const move = (to: string): Promise<void> =>
  act(async () => {
    const current = detail.value
    if (!current) return
    const moved = await call<TaskDetail['task']>(
      `/api/tasks/${encodeURIComponent(current.task.ref)}/transition`,
      sendJson('POST', { from: current.task.status, to }),
    )
    // What the write returned is shown at once; the log line it left comes in with a read
    // in the background, which costs Jira seconds.
    if (detail.value) detail.value.task = { ...detail.value.task, ...moved }
    edits++
    void load()
  }, `${props.taskRef} was moved by someone else`)

// Only this task's agent ends, and the person takes the task over (D102).
const stop = (): Promise<void> =>
  act(async () => {
    const stopped = await call<TaskDetail['task']>(
      `/api/tasks/${encodeURIComponent(props.taskRef)}/stop`,
      { method: 'POST' },
    )
    if (detail.value) detail.value.task = { ...detail.value.task, ...stopped }
    edits++
    void load()
  }, `${props.taskRef} was moved by someone else`)

function startEdit(): void {
  if (!detail.value) return
  draftTitle.value = detail.value.task.title
  draftBody.value = detail.value.task.body
  editing.value = true
}

const save = (): Promise<void> =>
  act(async () => {
    const current = detail.value
    if (!current) return
    const changes: { title?: string; body?: string } = {}
    if (draftTitle.value !== current.task.title) changes.title = draftTitle.value
    const stored = toStoredMarkdown(draftBody.value)
    if (stored !== current.task.body) changes.body = stored
    if (changes.title !== undefined || changes.body !== undefined) {
      const edited = await call<TaskDetail['task']>(
        `/api/tasks/${encodeURIComponent(current.task.ref)}`,
        sendJson('PATCH', { expectedVersion: current.task.version, ...changes }),
      )
      if (detail.value) detail.value.task = { ...detail.value.task, ...edited }
      edits++
    }
    editing.value = false
  }, `${props.taskRef} was changed by someone else; your edit is still here`)

// Closing unmounts this component, so it closes only after act has emitted changed.
async function remove(): Promise<void> {
  await act(async () => {
    await call(`/api/tasks/${encodeURIComponent(props.taskRef)}`, { method: 'DELETE' })
  }, `${props.taskRef} was changed by someone else`)
  if (error.value === '') open.value = false
}

async function removeComment(id: string): Promise<void> {
  busy.value = true
  try {
    await call(
      `/api/tasks/${encodeURIComponent(props.taskRef)}/comments/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
    edits++
    confirmingComment.value = undefined
    // Read again, as after any other change here.
    await load()
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    busy.value = false
  }
}

async function addComment(): Promise<void> {
  const current = detail.value
  if (!current) return
  busy.value = true
  try {
    const comment = await call<Comment>(
      `/api/tasks/${encodeURIComponent(current.task.ref)}/comments`,
      sendJson('POST', { body: toStoredMarkdown(commentDraft.value) }),
    )
    detail.value?.comments.push(comment)
    edits++
    commentDraft.value = ''
    error.value = ''
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    busy.value = false
  }
}

const authorOf = (c: Comment): string =>
  c.author === 'human' ? (c.authorName ?? 'You') : c.author === 'agent' ? 'Agent' : 'Engine'
</script>

<template>
  <UModal
    v-model:open="open"
    :title="detail?.task.ref ?? taskRef"
    :dismissible="!editing && commentDraft.trim() === ''"
    :description="detail ? `Task of ${detail.task.parent}` : 'Loading…'"
    :ui="{ content: 'sm:max-w-3xl' }"
  >
    <!-- The status beside the ref, as the item detail shows it. -->
    <template #title>
      <span class="flex items-center gap-2">
        {{ detail?.task.ref ?? taskRef }}
        <UBadge
          v-if="detail"
          :label="
            detail.task.statusName ?? TASK_STATUS_DISPLAY[detail.task.status] ?? detail.task.status
          "
          :color="TASK_COLOR[detail.task.status] ?? 'neutral'"
          variant="subtle"
          size="sm"
        />
      </span>
    </template>
    <template #body>
      <div class="flex flex-col gap-6">
        <UAlert v-if="error" color="error" variant="subtle" :title="error" />

        <template v-if="detail">
          <UAlert
            v-if="confirmingDelete"
            color="error"
            variant="subtle"
            :title="`Delete ${detail.task.ref} and its comments?`"
            description="This cannot be undone."
            :actions="[
              {
                label: 'Keep it',
                color: 'neutral',
                variant: 'outline',
                onClick: () => (confirmingDelete = false),
              },
              { label: 'Delete for good', color: 'error', loading: busy, onClick: remove },
            ]"
          />
          <section v-if="!editing" class="flex flex-col gap-3">
            <!-- The buttons drop under a long title rather than squeeze it. -->
            <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <h2 class="min-w-64 flex-1 text-xl font-semibold">{{ detail.task.title }}</h2>
              <span class="ms-auto flex shrink-0 flex-wrap justify-end gap-2">
                <UButton
                  v-if="stoppable"
                  label="Stop"
                  color="error"
                  variant="outline"
                  size="sm"
                  :disabled="busy"
                  @click="stop"
                />
                <UButton
                  v-for="m in moves"
                  :key="m.to"
                  :label="m.label"
                  size="sm"
                  :color="m.to === 'done' ? 'primary' : 'neutral'"
                  :variant="m.to === 'done' ? 'solid' : 'outline'"
                  :disabled="busy"
                  @click="move(m.to)"
                />
                <UTooltip text="Stop the agent first" :disabled="!agentWorking">
                  <UButton
                    label="Edit"
                    color="neutral"
                    variant="outline"
                    size="sm"
                    :disabled="agentWorking"
                    @click="startEdit"
                  />
                </UTooltip>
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
            <p class="flex flex-wrap gap-x-3 text-xs text-muted">
              <span v-if="detail.task.origin">from {{ detail.task.origin }}</span>
              <span v-if="detail.task.blockedBy.length > 0" class="flex items-center gap-1">
                <UIcon name="i-lucide-corner-down-right" class="size-3.5 shrink-0" />
                Waits for
                {{
                  detail.task.blockedBy
                    .map((r) => (taskTitle(r) === r ? r : `${r} ${taskTitle(r)}`))
                    .join(', ')
                }}
              </span>
            </p>
            <!-- eslint-disable-next-line vue/no-v-html -- markdown-it with html disabled -->
            <div v-if="detail.task.body" class="markdown" v-html="body" />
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
            <div class="flex items-center justify-end gap-2">
              <span class="flex gap-2">
                <UButton
                  label="Cancel"
                  color="neutral"
                  variant="outline"
                  @click="editing = false"
                />
                <UButton label="Save" :loading="busy" @click="save" />
              </span>
            </div>
          </div>

          <section aria-labelledby="task-comments-heading" class="flex flex-col gap-3">
            <h3 id="task-comments-heading" class="text-sm font-medium">Comments</h3>
            <!-- Not a <form>: the editor toolbar buttons would submit it. -->
            <div class="flex flex-col gap-2">
              <span id="task-comment-label" class="text-sm font-medium">Add a comment</span>
              <UEditor
                v-slot="{ editor }"
                v-model="commentDraft"
                content-type="markdown"
                :markdown="MARKDOWN_OPTIONS"
                :image="false"
                :mention="false"
                :extensions="commentExtensions"
                :editor-props="TASK_COMMENT_PROPS"
                class="rounded-md border border-default"
                :ui="commentUi"
              >
                <UEditorToolbar
                  :editor="editor"
                  :items="EDITOR_TOOLBAR"
                  class="flex-wrap border-b border-default px-2 py-1"
                />
              </UEditor>
              <UButton
                label="Comment"
                :loading="busy"
                :disabled="commentDraft.trim() === ''"
                class="self-end"
                @click="addComment"
              />
            </div>
            <p v-if="comments.length === 0" class="text-sm text-muted">No comments yet.</p>
            <article
              v-for="c in comments"
              :key="c.id"
              :aria-label="`Comment by ${authorOf(c)}`"
              class="rounded-md border p-3"
              :class="SPEAKER[c.author].card"
            >
              <p class="mb-2 flex items-center gap-2 text-xs text-muted">
                <UIcon :name="SPEAKER[c.author].icon" class="size-4 shrink-0" />
                <span class="text-sm font-semibold text-highlighted">{{ authorOf(c) }}</span>
                <UBadge v-if="c.kind !== 'note'" :label="c.kind" size="sm" variant="subtle" />
                <time :datetime="c.createdAt">{{ new Date(c.createdAt).toLocaleString() }}</time>
                <span v-if="c.mine" class="ms-auto flex gap-1">
                  <template v-if="confirmingComment === c.id">
                    <UButton
                      label="Delete"
                      color="error"
                      size="xs"
                      :loading="busy"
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
          </section>

          <section aria-labelledby="task-activity-heading" class="flex flex-col gap-2">
            <h3 id="task-activity-heading" class="text-sm font-medium">Activity</h3>
            <p v-if="activity.length === 0" class="text-sm text-muted">Nothing yet.</p>
            <ul v-else class="ms-1 flex flex-col gap-4 border-s border-default ps-4">
              <ActivityLine v-for="c in activity" :key="c.id" :comment="c" :unit-ref="taskRef" />
            </ul>
          </section>
        </template>
      </div>
    </template>
  </UModal>
</template>
