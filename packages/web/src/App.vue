<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import {
  ApiError,
  boardLink,
  call,
  currentBoard,
  messageOf,
  sendJson,
  showBoard,
  type Account,
  type Approval,
  type AuthState,
  type Board,
  type Item,
} from './api'
import AccountMenu from './components/AccountMenu.vue'
import Boards from './components/Boards.vue'
import Accounts from './components/Accounts.vue'
import Agents from './components/Agents.vue'
import General from './components/General.vue'
import Repositories from './components/Repositories.vue'
import Store from './components/Store.vue'
import Tracker from './components/Tracker.vue'
import ItemDetail from './components/ItemDetail.vue'
import Settings from './components/Settings.vue'
import SignIn from './components/SignIn.vue'
import { EDITOR_PROPS, EDITOR_TOOLBAR, MARKDOWN_OPTIONS, toStoredMarkdown } from './editor'
import { copyCode, previewText } from './markdown'

interface Column {
  status: string
  displayName: string
  handledBy?: 'engine' | 'person'
  // Where a person can send the item from this status, the last the main choice.
  outcomes: string[]
  items: Item[]
}

// On a phone a header button is its icon alone, as square as the icon buttons beside it, so
// the row fits; the label stays for screen readers.
const NARROW_ICON = {
  base: 'max-sm:p-1.5',
  label: 'max-sm:sr-only',
  trailingIcon: 'max-sm:hidden',
}
const HANDLED_BY = {
  engine: {
    icon: 'i-lucide-radar',
    color: 'text-info',
    hint: 'An agent picks items up from here on its own',
  },
  person: { icon: 'i-lucide-eye', color: 'text-warning', hint: 'Waiting for a person' },
} as const

const auth = ref<AuthState>()
const signedIn = computed(() => auth.value?.mode === 'none' || auth.value?.me !== undefined)

const columns = ref<Column[]>([])
// Refs an agent is working on right now, and of those the ones told to stop.
const running = ref<string[]>([])
const stopping = ref<string[]>([])
// Calls agents wait on a person for (D107).
const approvals = ref<Approval[]>([])
const waitingOn = (ref: string): Approval[] => approvals.value.filter((a) => a.item === ref)
const loaded = ref(false)
const holdLabel = ref('hold')
const paused = ref(false)
// Set when the engine takes only this person's items (D133): their cards carry no name tag.
const assignee = ref<string>()
// Whose cards this viewer sees (D144), kept in the browser: picked people's, and UNASSIGNED for
// the ones nobody has. None picked: everyone's. Only the engine's own setting decides what it
// takes. People are read on entering and after a tracker save, not with every board reload.
const PEOPLE_KEY = 'tasuki-board-people'
const UNASSIGNED = '_unassigned'
const people = ref<{ id: string; name: string; avatar?: string }[]>([])
const picked = ref<string[]>(
  (() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(PEOPLE_KEY) ?? '[]')
      return Array.isArray(saved) ? saved.filter((v): v is string => typeof v === 'string') : []
    } catch {
      return []
    }
  })(),
)
// Every row a round avatar of one size, so they line up: the picture, else the initials the
// avatar makes of the name, as Jira shows someone without one.
const pickable = computed(() => [
  { label: 'Unassigned', value: UNASSIGNED, avatar: { icon: 'i-lucide-user-x' } },
  ...people.value.map((p) => ({
    label: p.name,
    value: p.id,
    avatar: {
      alt: p.name,
      // Upper case whatever the name's case, as Jira draws them.
      text: p.name
        .split(/\s+/)
        .map((w) => w.charAt(0))
        .join('')
        .slice(0, 2)
        .toUpperCase(),
      ...(p.avatar === undefined ? {} : { src: p.avatar }),
    },
  })),
])
// One picked who is no longer on the tracker would hide cards nobody can unpick.
const shownFor = computed(() =>
  people.value.length === 0
    ? []
    : picked.value.filter((v) => v === UNASSIGNED || people.value.some((p) => p.id === v)),
)
// What the picker wears in front once someone is picked: their faces stacked, as Jira does,
// the names only for a screen reader.
const pickedFaces = computed(() =>
  shownFor.value.flatMap((v) => pickable.value.find((p) => p.value === v) ?? []),
)
const boardUrl = computed(() => {
  if (shownFor.value.length === 0) return '/api/board'
  const query = new URLSearchParams()
  for (const v of shownFor.value)
    if (v === UNASSIGNED) query.set('unassigned', '1')
    else query.append('person', v)
  return `/api/board?${query.toString()}`
})
async function loadPeople(): Promise<void> {
  people.value = await call<typeof people.value>('/api/people').catch(() => [])
}
watch(picked, (now) => {
  try {
    localStorage.setItem(PEOPLE_KEY, JSON.stringify(now))
  } catch {
    // Blocked storage: it lasts until the page reloads.
  }
  void load()
})
// Agents whose last check found an error: their rules start nothing (D119).
const blockedAgents = ref<string[]>([])
// Statuses keyed to something the tracker lacks: the engine starts nothing until they are
// mapped on the settings page (D91).
const unmatched = ref<string[]>([])
const settingsOpen = ref(false)
const generalOpen = ref(false)
const boardsOpen = ref(false)
// The boards this person sees (D155), and the one the page shows.
const boards = ref<Board[]>([])
const shownBoard = computed(() => boards.value.find((b) => b.id === currentBoard()))
const boardItems = computed(() =>
  boards.value.map((b) => ({
    label: b.name,
    icon: b.id === currentBoard() ? 'i-lucide-check' : undefined,
    onSelect: () => location.assign(boardLink(b.id)),
  })),
)
const reposOpen = ref(false)
const trackerOpen = ref(false)
const storeOpen = ref(false)
const agentsOpen = ref(false)
const accountsOpen = ref(false)
const editsFlow = computed(
  () =>
    auth.value?.mode === 'none' ||
    (auth.value?.me !== undefined && auth.value.me.access !== 'member'),
)
// The gear holds what is the instance's, each item for whoever may change it; what is your
// own stays under your name (D105).
const isAdmin = computed(() => auth.value?.mode === 'none' || auth.value?.me?.access === 'admin')
// Grouped by what each page is about; a group only shows when it has a page for whoever looks.
const settingsItems = computed(() =>
  [
    {
      label: 'Work',
      items: [
        ...(editsFlow.value
          ? [{ label: 'Workflow', onSelect: () => (settingsOpen.value = true) }]
          : []),
        ...(isAdmin.value
          ? [
              { label: 'Agents', onSelect: () => (agentsOpen.value = true) },
              { label: 'Repositories', onSelect: () => (reposOpen.value = true) },
            ]
          : []),
      ],
    },
    {
      label: 'Data',
      items: isAdmin.value
        ? [
            { label: 'Tracker', onSelect: () => (trackerOpen.value = true) },
            { label: 'Store', onSelect: () => (storeOpen.value = true) },
          ]
        : [],
    },
    {
      label: 'Engine',
      items: isAdmin.value
        ? [
            { label: 'Boards', onSelect: () => (boardsOpen.value = true) },
            { label: 'General', onSelect: () => (generalOpen.value = true) },
          ]
        : [],
    },
    {
      label: 'People',
      items:
        isAdmin.value && auth.value?.me !== undefined
          ? [{ label: 'Accounts', onSelect: () => (accountsOpen.value = true) }]
          : [],
    },
  ]
    .filter((g) => g.items.length > 0)
    .map((g) => [{ label: g.label, type: 'label' as const }, ...g.items]),
)
const tasks = ref<Record<string, { done: number; total: number }>>({})
// Items a Run sent off on failing or giving up, while they are still where it put them.
const failed = ref<
  Record<string, { outcome: 'failed' | 'max_attempts'; rule: string; attempts: number }>
>({})
const error = ref('')
const open = ref(false)
const title = ref('')
const body = ref('')
const saving = ref(false)
const dragging = ref<Item>()
// Refs with a move in flight. A second move would carry a stale `from` and hit a conflict
// the person caused themselves, so the card is locked until the first one answers.
const pending = ref<string[]>([])
const over = ref<string>()
// The card a drop would go next to, and on which side of it: the pointer's half (D115).
const slot = ref<{ ref: string; side: 'before' | 'after' }>()
function slotAt(e: DragEvent, item: Item): void {
  if (!dragging.value || dragging.value.ref === item.ref) return void (slot.value = undefined)
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect()
  slot.value = { ref: item.ref, side: e.clientY < box.top + box.height / 2 ? 'before' : 'after' }
}
// The column a drop would actually move the card to; its own column is not one.
const target = computed(() =>
  dragging.value && over.value !== dragging.value.status ? over.value : undefined,
)
const toast = useToast()
// A constant, not a literal in the template: a new object each render rebuilds the editor.
// Height and padding go on the editable element, so all of the box takes a click.
const newItemEditorUi = {
  content:
    'markdown numbered h-auto [&_.ProseMirror]:min-h-40 [&_.ProseMirror]:px-3 [&_.ProseMirror]:py-2',
}
const detailOpen = ref(false)
const detailRef = ref('')
const boardEl = useTemplateRef('boardEl')

const allItems = computed(() => columns.value.flatMap((c) => c.items))
const detailItem = computed(() => allItems.value.find((i) => i.ref === detailRef.value))
// What the board knows about the open item; the detail reads itself again when it changes.
const detailSeen = computed(() => {
  const i = detailItem.value
  const r = detailRef.value
  return i
    ? `${i.status}|${i.version}|${i.labels.join()}|${i.assignee ?? ''}|${running.value.includes(r)}|${stopping.value.includes(r)}|${waitingOn(r).length}`
    : ''
})

// Our own writes, until the board's search has caught up with them (D54). Until then a reload
// still lists the card as it was before, or not at all, and would undo it on screen for a
// moment. `before` is what the board showed then: once it lists anything else, it is newer
// than us, the engine's move included, and wins.
const recent = new Map<string, { item: Item | null; before: string | undefined; at: number }>()
const stateOf = (i: Item | undefined): string | undefined =>
  i === undefined ? undefined : `${i.status}|${i.version}`
function remember(item: Item | null, ref: string, before: Item | undefined): void {
  recent.set(ref, { item, before: stateOf(before), at: Date.now() })
}

function openDetail(item: Item): void {
  detailRef.value = item.ref
  detailOpen.value = true
}

const statusName = (status: string): string =>
  columns.value.find((c) => c.status === status)?.displayName ?? status

const canAnimate = (): boolean =>
  typeof document.startViewTransition === 'function' &&
  !matchMedia('(prefers-reduced-motion: reduce)').matches

// A card that changed column flies there (View Transitions). Not one a person is dragging:
// it is already where they dropped it. Not under an open dialog either: the flight is drawn
// above every layer of the page, so no z-index keeps it behind the dialog.
function columnsChange(moved: boolean, update: () => void): void {
  if (!moved || dragging.value || !canAnimate() || document.querySelector('[role="dialog"]'))
    return update()
  document.startViewTransition(async () => {
    update()
    await nextTick()
  })
}

const columnOf = (columns: readonly Column[]): Map<string, string> =>
  new Map(columns.flatMap((c) => c.items.map((i) => [i.ref, c.status] as const)))

// A view-transition-name is an identifier: anything else in a ref becomes _.
const flightName = (ref: string): string => `card-${ref.replace(/[^A-Za-z0-9_-]/g, '_')}`

// Puts the card in the column its status names: in place when it is already there (an
// edit), at the end when it moved.
function place(item: Item): void {
  const was = columnOf(columns.value).get(item.ref)
  columnsChange(was !== undefined && was !== item.status, () => put(item))
}

function put(item: Item): void {
  const target = columns.value.find((c) => c.status === item.status)
  const at = target?.items.findIndex((i) => i.ref === item.ref) ?? -1
  if (target && at >= 0) {
    target.items[at] = item
    return
  }
  for (const column of columns.value) column.items = column.items.filter((i) => i.ref !== item.ref)
  target?.items.push(item)
  // The mark only holds while it stays where the failed Run sent it (D93), so it goes with the
  // move instead of waiting for the next read of the board.
  delete failed.value[item.ref]
}

// Desktop notifications for this viewer when something waits on a person: an item landing in a
// station a person handles, or a call an agent asks to make. Only while the tab is hidden; on
// screen the board shows it. Off unless the viewer turned it on, which also asks the browser.
const NOTIFY_KEY = 'tasuki-notify'
const canNotify = typeof Notification !== 'undefined'
const notifying = ref(
  canNotify &&
    Notification.permission === 'granted' &&
    (() => {
      try {
        return localStorage.getItem(NOTIFY_KEY) === 'true'
      } catch {
        return false
      }
    })(),
)
async function toggleNotify(): Promise<void> {
  const on =
    !notifying.value &&
    (Notification.permission === 'granted' ||
      (await Notification.requestPermission()) === 'granted')
  if (!notifying.value && !on)
    toast.add({
      title: 'The browser does not allow notifications here',
      description: "Allow them in the site's settings, then turn them on again.",
      color: 'warning',
    })
  notifying.value = on
  try {
    localStorage.setItem(NOTIFY_KEY, String(on))
  } catch {
    // Blocked storage: it lasts until the page reloads.
  }
}
function notify(title: string, body: string, item: Item | undefined): void {
  if (!notifying.value || !document.hidden) return
  const n = new Notification(title, { body, tag: title })
  n.onclick = () => {
    window.focus()
    if (item) openDetail(item)
    n.close()
  }
}
function notifyChanges(before: Map<string, string>, board: Column[], asked: Approval[]): void {
  // The first read has nothing to compare with.
  if (!loaded.value) return
  for (const column of board)
    if (column.handledBy === 'person')
      for (const item of column.items) {
        const was = before.get(item.ref)
        if (was !== column.status)
          notify(`${item.ref} waits for you`, `${item.title}: ${column.displayName}`, item)
      }
  const known = new Set(approvals.value.map((a) => a.id))
  for (const a of asked)
    if (!known.has(a.id)) {
      const item = board.flatMap((c) => c.items).find((i) => i.ref === a.item)
      notify(`${a.item}: an agent asks to run ${a.tool}`, item?.title ?? '', item)
    }
}

// The done column can be cleared: its cards leave the board and stay in the tracker, until
// someone shows them again (D150).
const doneStatus = ref<string>()
const cleared = ref(0)
const clearOpen = ref(false)
async function clearDone(show: boolean): Promise<void> {
  try {
    await call('/api/board/clear-done', sendJson('POST', { show }))
    clearOpen.value = false
    await load()
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}

async function load(): Promise<void> {
  try {
    const board = await call<{
      columns: Column[]
      running: string[]
      stopping: string[]
      tasks: Record<string, { done: number; total: number }>
      holdLabel: string
      paused: boolean
      roles: { done?: string }
      cleared: number
      sourced: boolean
      unmatched: string[]
      failed: Record<string, { outcome: 'failed' | 'max_attempts'; rule: string; attempts: number }>
      approvals: Approval[]
      blockedAgents: string[]
      assignee?: string
    }>(boardUrl.value)
    const before = columnOf(columns.value)
    notifyChanges(before, board.columns, board.approvals)
    const after = columnOf(board.columns)
    const moved = [...after].some(([ref, status]) => (before.get(ref) ?? status) !== status)
    columnsChange(moved, () => {
      columns.value = board.columns
      for (const [ref, mine] of recent) {
        const listed = stateOf(board.columns.flatMap((c) => c.items).find((i) => i.ref === ref))
        if (Date.now() - mine.at > 60_000 || listed !== mine.before) {
          recent.delete(ref)
          continue
        }
        if (mine.item) put(mine.item)
        else
          for (const column of columns.value)
            column.items = column.items.filter((i) => i.ref !== ref)
      }
    })
    loaded.value = true
    running.value = board.running
    stopping.value = board.stopping
    approvals.value = board.approvals
    holdLabel.value = board.holdLabel
    paused.value = board.paused
    doneStatus.value = board.roles.done
    sourced.value = board.sourced
    cleared.value = board.cleared
    assignee.value = board.assignee
    blockedAgents.value = board.blockedAgents
    unmatched.value = board.unmatched
    failed.value = board.failed
    tasks.value = board.tasks
    error.value = ''
  } catch (e) {
    error.value = messageOf(e)
  }
}

// The engine moves items on its own, so the board reads itself again every few seconds.
// Not while a card is in someone's hand, and not right after a write of ours: the board can
// lag behind writes (D54) and would put the card back where it was for a moment.
// Not while the tab is hidden either, since each read is a search against the tracker;
// coming back reads at once. With notifications on it keeps reading, less often.
const REFRESH_MS = 5000
const HIDDEN_REFRESH_MS = 30_000
let lastRead = 0
let lastWrite = 0
const wrote = (): void => {
  lastWrite = Date.now()
}
function reload(): void {
  if (!signedIn.value) return
  if (document.hidden && (!notifying.value || Date.now() - lastRead < HIDDEN_REFRESH_MS)) return
  if (dragging.value || pending.value.length > 0) return
  if (Date.now() - lastWrite < REFRESH_MS) return
  lastRead = Date.now()
  void load()
}
const refresh = setInterval(reload, REFRESH_MS)
document.addEventListener('visibilitychange', reload)
document.addEventListener('click', copyCode)
onUnmounted(() => {
  clearInterval(refresh)
  document.removeEventListener('visibilitychange', reload)
  document.removeEventListener('click', copyCode)
})

// The global pause (stop-and-recovery.md); kill also stops every agent working now.
async function setPaused(action: 'pause' | 'kill' | 'resume'): Promise<void> {
  try {
    await call(
      `/api/engine/${action === 'resume' ? 'resume' : 'pause'}`,
      sendJson('POST', { kill: action === 'kill' }),
    )
    paused.value = action !== 'resume'
    error.value = ''
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  }
}

// A form opened again starts empty, not with what was typed and left last time.
watch(open, (isOpen) => {
  if (!isOpen) return
  title.value = ''
  body.value = ''
})

async function create(): Promise<void> {
  saving.value = true
  try {
    const item = await call<Item>(
      '/api/items',
      sendJson('POST', { title: title.value, body: toStoredMarkdown(body.value) }),
    )
    // Not a reload: the board may lag behind writes (Jira search index). A read of the board
    // can also land while the create is still on its way and list the item already.
    put(item)
    remember(item, item.ref, undefined)
    wrote()
    title.value = ''
    body.value = ''
    error.value = ''
    open.value = false
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    saving.value = false
  }
}

// A board whose items came from issues closes one when its item reaches done, and the person
// says what goes on it, the agents' summary offered as a draft: plenty of people would rather
// not see an AI's words on their issues (D158).
const sourced = ref(false)
const closing = ref<{
  item: Item
  to: string
  issue: { name: string; url: string }
  text: string
}>()
const closingOpen = computed({
  get: () => closing.value !== undefined,
  set: (isOpen: boolean) => {
    if (!isOpen) closing.value = undefined
  },
})
function closeIssue(): void {
  const asked = closing.value
  if (asked === undefined) return
  closing.value = undefined
  void move(asked.item, asked.to, asked.text)
}

async function move(item: Item, to: string, chosen?: string): Promise<void> {
  if (item.status === to || pending.value.includes(item.ref)) return
  if (sourced.value && to === doneStatus.value && chosen === undefined) {
    try {
      const found = await call<{ issue: { name: string; url: string }; draft: string }>(
        `/api/items/${encodeURIComponent(item.ref)}/closing`,
      )
      // The detail's overlay would sit over this one; the decision is made, as an Accept is.
      detailOpen.value = false
      closing.value = { item, to, issue: found.issue, text: found.draft }
      return
    } catch (e) {
      // 404: a card made on the board, with no issue to close.
      if (!(e instanceof ApiError && e.status === 404)) {
        toast.add({ title: messageOf(e), color: 'error' })
        return
      }
    }
  }
  pending.value.push(item.ref)
  // Moved right away: a Jira move takes a few seconds and the card should not sit still.
  place({ ...item, status: to })
  try {
    // Not a reload, for the same reason as create.
    const moved = await call<Item>(
      `/api/items/${item.ref}/transition`,
      sendJson('POST', {
        from: item.status,
        to,
        ...(chosen === undefined ? {} : { closing: chosen }),
      }),
    )
    place(moved)
    remember(moved, item.ref, item)
    error.value = ''
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.data.item) {
      const now = e.data.item
      place(now)
      const column = columns.value.find((c) => c.status === now.status)
      toast.add({
        title: `${now.ref} was just moved by someone else`,
        description: column
          ? `It is in ${column.displayName} now. Move it again if you still want to.`
          : `Its status is ${now.status}, which is not on this board.`,
        color: 'warning',
      })
      return
    }
    place(item)
    toast.add({ title: messageOf(e), color: 'error' })
  } finally {
    pending.value = pending.value.filter((r) => r !== item.ref)
    wrote()
  }
}

function drop(to: string): void {
  const item = dragging.value
  const at = slot.value
  const place = at && { [at.side]: at.ref }
  if (item && item.status === to && place) void rank(item, place)
  else if (item && item.status !== to)
    // Started before dragging is cleared: move places the card before its first await, and a
    // card still in hand does not fly.
    void (async () => {
      await move(item, to)
      // Moved, it went to the bottom of the column; then where it was dropped.
      if (place && columnOf(columns.value).get(item.ref) === to) await rank(item, place)
    })()
  dragging.value = undefined
  over.value = undefined
  slot.value = undefined
}

// The card goes there on the board at once, then the tracker is told (D115).
async function rank(item: Item, place: { before?: string; after?: string }): Promise<void> {
  const anchor = place.before ?? place.after
  const column = columns.value.find((c) => c.items.some((i) => i.ref === item.ref))
  if (!column || anchor === undefined || anchor === item.ref) return
  const card = column.items.find((i) => i.ref === item.ref)
  const rest = column.items.filter((i) => i.ref !== item.ref)
  const at = rest.findIndex((i) => i.ref === anchor)
  if (!card || at < 0) return
  rest.splice(place.before !== undefined ? at : at + 1, 0, card)
  column.items = rest
  pending.value.push(item.ref)
  try {
    await call(`/api/items/${item.ref}/rank`, sendJson('POST', place))
  } catch (e) {
    toast.add({ title: messageOf(e), color: 'error' })
    void load()
  } finally {
    pending.value = pending.value.filter((r) => r !== item.ref)
    wrote()
  }
}

// Near either edge while dragging, the board scrolls, so a column out of view can be reached.
function edgeScroll(e: DragEvent): void {
  const el = boardEl.value
  if (!el || !dragging.value) return
  const { left, right } = el.getBoundingClientRect()
  if (e.clientX < left + 80) el.scrollLeft -= 24
  else if (e.clientX > right - 80) el.scrollLeft += 24
}

function updated(item: Item): void {
  remember(
    item,
    item.ref,
    allItems.value.find((i) => i.ref === item.ref),
  )
  place(item)
  wrote()
}

function deleted(ref: string): void {
  remember(
    null,
    ref,
    allItems.value.find((i) => i.ref === ref),
  )
  for (const column of columns.value) column.items = column.items.filter((i) => i.ref !== ref)
  wrote()
}

// dragleave also fires when the pointer moves onto a card inside the column.
function leave(e: DragEvent, status: string): void {
  const column = e.currentTarget as Node
  if (over.value === status && !column.contains(e.relatedTarget as Node | null)) {
    over.value = undefined
    slot.value = undefined
  }
}

// Same storage key and values as Nuxt UI's color-mode plugin (VueUse useDark), which reads
// them on the next load.
const SCHEME_KEY = 'vueuse-color-scheme'
function initialDark(): boolean {
  let stored: string | null = null
  try {
    stored = localStorage.getItem(SCHEME_KEY)
  } catch {
    // Storage blocked: follow the system.
  }
  if (stored === 'dark' || stored === 'light') return stored === 'dark'
  return matchMedia('(prefers-color-scheme: dark)').matches
}
const dark = ref(initialDark())

function toggleTheme(e: MouseEvent): void {
  const apply = (): void => {
    dark.value = !dark.value
    document.documentElement.classList.toggle('dark', dark.value)
    try {
      localStorage.setItem(SCHEME_KEY, dark.value ? 'dark' : 'light')
    } catch {
      // Storage blocked: the switch lasts until the page reloads.
    }
  }
  const root = document.documentElement.style
  root.setProperty('--reveal-x', `${e.clientX}px`)
  root.setProperty('--reveal-y', `${e.clientY}px`)
  if (!canAnimate()) return apply()
  // Marks the reveal as this switch's, so a card's flight never plays it.
  const html = document.documentElement
  html.classList.add('theme-switch')
  void document
    .startViewTransition(apply)
    .finished.finally(() => html.classList.remove('theme-switch'))
}

async function start(): Promise<void> {
  try {
    auth.value = await call<AuthState>('/api/auth/state')
  } catch (e) {
    error.value = messageOf(e)
    auth.value = { mode: 'none', needsSetup: false }
  }
  if (signedIn.value) await openBoard()
}

// The board in the address when this person sees it, else their first (D155).
async function openBoard(): Promise<void> {
  try {
    boards.value = (await call<{ boards: Board[] }>('/api/boards')).boards
  } catch (e) {
    error.value = messageOf(e)
    return
  }
  const first = boards.value[0]
  if (first === undefined) {
    error.value = 'There is no board you can see: ask an admin to add you to one.'
    return
  }
  showBoard(boards.value.some((b) => b.id === currentBoard()) ? currentBoard() : first.id)
  await Promise.all([load(), loadPeople()])
}

function enter(me: Account): void {
  if (auth.value) auth.value = { ...auth.value, needsSetup: false, me }
  void openBoard()
}

onMounted(start)
</script>

<template>
  <UApp>
    <SignIn v-if="auth && !signedIn" :state="auth" @signed-in="enter" />
    <template v-else-if="auth">
      <div class="flex min-h-screen flex-col bg-muted">
        <header class="flex items-center justify-between px-6 pt-5 pb-3">
          <h1
            class="flex items-center gap-3 text-2xl font-extrabold tracking-tight text-highlighted"
            style="font-stretch: 78%"
          >
            <span
              aria-hidden="true"
              class="block h-6 w-2.5 -skew-x-[28deg] rounded-[3px] bg-sash"
            />
            <!-- On a phone the sash alone, so the buttons fit on one line. -->
            <span class="sr-only sm:not-sr-only">Tasuki</span>
            <UDropdownMenu
              v-if="boards.length > 1 && shownBoard"
              :items="boardItems"
              :content="{ align: 'end' }"
            >
              <UButton
                :label="shownBoard.name"
                aria-label="Board"
                color="neutral"
                variant="ghost"
                trailing-icon="i-lucide-chevrons-up-down"
                class="text-base font-semibold"
              />
            </UDropdownMenu>
          </h1>
          <span class="flex items-center gap-2">
            <USelectMenu
              v-if="people.length > 0"
              v-model="picked"
              :items="pickable"
              value-key="value"
              multiple
              placeholder="Everyone"
              :search-input="false"
              :content="{ align: 'end' }"
              :variant="shownFor.length > 0 ? 'soft' : 'outline'"
              :ui="{
                base:
                  shownFor.length > 0
                    ? 'py-1 max-sm:pe-1 bg-primary/10 hover:bg-primary/15 focus:bg-primary/15'
                    : 'max-sm:px-0',
                leading: 'max-sm:ps-1.5',
                placeholder: 'max-sm:sr-only',
                trailing: 'max-sm:hidden',
                content: 'min-w-48',
              }"
              :class="shownFor.length > 0 ? '' : 'w-44 max-sm:size-8'"
            >
              <template v-if="shownFor.length === 0" #leading>
                <UIcon name="i-lucide-users" class="size-5 shrink-0 text-dimmed" />
              </template>
              <template v-if="shownFor.length > 0" #default>
                <span class="sr-only">{{ pickedFaces.map((p) => p.label).join(', ') }}</span>
                <UAvatarGroup :max="3" size="xs" :ui="{ base: '-me-2' }">
                  <UAvatar v-for="p in pickedFaces" :key="p.value" v-bind="p.avatar" />
                </UAvatarGroup>
              </template>
            </USelectMenu>
            <UButton
              v-if="paused"
              label="Resume"
              icon="i-lucide-play"
              color="neutral"
              variant="outline"
              :ui="NARROW_ICON"
              @click="setPaused('resume')"
            />
            <UDropdownMenu
              v-else
              :content="{ align: 'end' }"
              :ui="{ itemLeadingIcon: 'size-4' }"
              :items="[
                { label: 'Pause', onSelect: () => setPaused('pause') },
                {
                  label: 'Pause and stop all agents',
                  color: 'error',
                  onSelect: () => setPaused('kill'),
                },
              ]"
            >
              <UButton
                label="Pause"
                icon="i-lucide-pause"
                color="neutral"
                variant="outline"
                trailing-icon="i-lucide-chevron-down"
                :ui="NARROW_ICON"
              />
            </UDropdownMenu>
            <UModal
              v-model:open="open"
              title="New item"
              :dismissible="false"
              :ui="{ content: 'sm:max-w-3xl' }"
            >
              <UButton label="New item" icon="i-lucide-plus" :ui="NARROW_ICON" />
              <template #body>
                <!-- Only the title is a form, so Enter there creates the item; the editor toolbar
                 buttons would submit a form around them. -->
                <div class="flex flex-col gap-4">
                  <form @submit.prevent="create">
                    <UFormField label="Title" required>
                      <UInput v-model="title" required autofocus class="w-full" />
                    </UFormField>
                  </form>
                  <div class="flex flex-col gap-1">
                    <span class="text-sm font-medium">Body</span>
                    <UEditor
                      v-slot="{ editor }"
                      v-model="body"
                      content-type="markdown"
                      :markdown="MARKDOWN_OPTIONS"
                      :image="false"
                      :mention="false"
                      :editor-props="EDITOR_PROPS"
                      class="rounded-md border border-default"
                      :ui="newItemEditorUi"
                    >
                      <UEditorToolbar
                        :editor="editor"
                        :items="EDITOR_TOOLBAR"
                        class="flex-wrap border-b border-default px-2 py-1"
                      />
                    </UEditor>
                  </div>
                  <UButton
                    label="Create"
                    :loading="saving"
                    :disabled="title.trim() === ''"
                    class="self-end"
                    @click="create"
                  />
                </div>
              </template>
            </UModal>
            <UModal
              v-model:open="closingOpen"
              :title="`Close ${closing?.issue.name ?? 'the issue'}`"
              description="Done closes its issue. What is here goes on it as a comment: change it, write your own, or empty it to close without one."
              :ui="{ content: 'sm:max-w-2xl' }"
            >
              <template #body>
                <div v-if="closing" class="flex flex-col gap-2">
                  <ULink :to="closing.issue.url" target="_blank" class="text-sm text-muted">
                    {{ closing.issue.url }}
                  </ULink>
                  <UFormField label="Comment">
                    <UTextarea
                      v-model="closing.text"
                      placeholder="No comment"
                      :rows="8"
                      autoresize
                      class="w-full"
                    />
                  </UFormField>
                </div>
              </template>
              <template #footer>
                <span class="ms-auto flex gap-2">
                  <UButton
                    label="Cancel"
                    color="neutral"
                    variant="ghost"
                    @click="closingOpen = false"
                  />
                  <UButton label="Close issue" @click="closeIssue" />
                </span>
              </template>
            </UModal>
            <UTooltip
              v-if="canNotify"
              :text="
                notifying
                  ? 'Notifying you when something waits on you: turn off'
                  : 'Notify me when something waits on me'
              "
              :delay-duration="100"
            >
              <UButton
                :icon="notifying ? 'i-lucide-bell-ring' : 'i-lucide-bell-off'"
                :aria-label="notifying ? 'Turn notifications off' : 'Turn notifications on'"
                :aria-pressed="notifying"
                color="neutral"
                variant="ghost"
                @click="toggleNotify"
              />
            </UTooltip>
            <UTooltip
              :text="dark ? 'Switch to light mode' : 'Switch to dark mode'"
              :delay-duration="100"
            >
              <UButton
                :icon="dark ? 'i-lucide-sun' : 'i-lucide-moon'"
                :aria-label="dark ? 'Switch to light mode' : 'Switch to dark mode'"
                color="neutral"
                variant="ghost"
                @click="toggleTheme"
              />
            </UTooltip>
            <UDropdownMenu v-if="editsFlow" :items="settingsItems" :content="{ align: 'end' }">
              <UButton
                icon="i-lucide-settings"
                aria-label="Settings"
                color="neutral"
                variant="ghost"
              />
            </UDropdownMenu>
            <Settings v-if="editsFlow" v-model:open="settingsOpen" @saved="load" />
            <Tracker
              v-if="isAdmin"
              v-model:open="trackerOpen"
              @saved="
                () => {
                  void load()
                  void loadPeople()
                }
              "
            />
            <Store v-if="isAdmin" v-model:open="storeOpen" />
            <Agents v-if="isAdmin" v-model:open="agentsOpen" />
            <Repositories v-if="isAdmin" v-model:open="reposOpen" />
            <General v-if="isAdmin" v-model:open="generalOpen" />
            <Boards
              v-if="isAdmin"
              v-model:open="boardsOpen"
              :signs-in="auth.mode !== 'none'"
              @saved="openBoard"
            />
            <Accounts
              v-if="isAdmin && auth.me"
              v-model:open="accountsOpen"
              :me="auth.me"
              :keeps-accounts="auth.mode === 'builtin'"
            />
            <AccountMenu v-if="auth.mode !== 'none' && auth.me" :me="auth.me" :mode="auth.mode" />
          </span>
        </header>

        <main class="flex flex-1 flex-col px-6 pt-2 pb-2">
          <UAlert v-if="error" color="error" variant="subtle" :title="error" class="mb-4" />
          <UAlert
            v-if="paused"
            color="warning"
            variant="subtle"
            title="The engine is paused: no agent starts on any item until you resume it."
            class="mb-4"
          />
          <UAlert
            v-if="blockedAgents.length > 0"
            color="error"
            variant="subtle"
            :title="`${blockedAgents.length === 1 ? 'Agent' : 'Agents'} ${blockedAgents.join(', ')} ${blockedAgents.length === 1 ? 'has' : 'have'} a setup error, so ${blockedAgents.length === 1 ? 'its' : 'their'} rules start nothing until it is fixed.`"
            :actions="isAdmin ? [{ label: 'Open Agents', onClick: () => (agentsOpen = true) }] : []"
            class="mb-4"
          />
          <UAlert
            v-if="unmatched.length > 0"
            color="warning"
            variant="subtle"
            :title="`${unmatched.length} ${unmatched.length === 1 ? 'status is' : 'statuses are'} not matched to the tracker yet, so no agent starts: ${unmatched.join(', ')}.`"
            :actions="
              editsFlow ? [{ label: 'Open settings', onClick: () => (settingsOpen = true) }] : []
            "
            class="mb-4"
          />

          <p v-if="!loaded && !error" class="flex items-center gap-2 text-sm text-muted">
            <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
            Loading the board…
          </p>
          <div
            ref="boardEl"
            class="scrollbar-always flex flex-1 items-stretch gap-4 overflow-x-auto pb-3"
            @dragover="edgeScroll"
          >
            <section
              v-for="column in columns"
              :key="column.status"
              :aria-labelledby="`column-${column.status}`"
              class="flex w-72 shrink-0 flex-col gap-2 rounded-2xl p-2.5 transition-[background-color,box-shadow] duration-200"
              :class="
                target === column.status
                  ? 'bg-primary/10 ring-2 ring-primary ring-inset'
                  : 'bg-(--lane)'
              "
              @dragenter.prevent="over = column.status"
              @dragleave="leave($event, column.status)"
              @dragover.prevent
              @drop.prevent="drop(column.status)"
            >
              <h2
                class="flex items-center justify-between px-1.5 pt-1 pb-1 text-[15px] font-semibold"
              >
                <span class="flex items-center gap-1.5">
                  <UTooltip
                    v-if="column.handledBy"
                    :text="HANDLED_BY[column.handledBy].hint"
                    :delay-duration="100"
                  >
                    <span
                      role="img"
                      :aria-label="HANDLED_BY[column.handledBy].hint"
                      class="flex cursor-help"
                    >
                      <UIcon
                        :name="HANDLED_BY[column.handledBy].icon"
                        class="size-4"
                        :class="HANDLED_BY[column.handledBy].color"
                      />
                    </span>
                  </UTooltip>
                  <span :id="`column-${column.status}`">{{ column.displayName }}</span>
                </span>
                <span class="flex items-center gap-1">
                  <UModal
                    v-if="column.status === doneStatus && column.items.length > 0"
                    v-model:open="clearOpen"
                    :title="`Clear ${column.displayName}?`"
                    :description="`The ${column.items.length} cards in it leave the board for everyone. They stay in the tracker, and Show brings them back.`"
                  >
                    <UButton
                      icon="i-lucide-eraser"
                      :aria-label="`Clear ${column.displayName}`"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                    />
                    <template #footer>
                      <span class="ms-auto flex gap-2">
                        <UButton
                          label="Cancel"
                          color="neutral"
                          variant="ghost"
                          @click="clearOpen = false"
                        />
                        <UButton label="Clear" @click="clearDone(false)" />
                      </span>
                    </template>
                  </UModal>
                  <span class="text-sm font-medium text-dimmed">{{ column.items.length }}</span>
                </span>
              </h2>
              <TransitionGroup name="card" tag="div" class="flex flex-col gap-2">
                <article
                  v-for="item in column.items"
                  :key="item.ref"
                  :aria-label="item.title"
                  :style="{ viewTransitionName: flightName(item.ref) }"
                  :draggable="!pending.includes(item.ref)"
                  class="card-frame rounded-[calc(var(--radius-xl)+1.5px)] p-[1.5px] transition-colors duration-150"
                  :class="{
                    'opacity-60': pending.includes(item.ref),
                    'drop-before': slot?.ref === item.ref && slot.side === 'before',
                    'drop-after': slot?.ref === item.ref && slot.side === 'after',
                    'agent-ring': running.includes(item.ref),
                    'agent-ring-stopping': stopping.includes(item.ref),
                    'agent-failed': failed[item.ref] && !running.includes(item.ref),
                  }"
                  @dragstart="dragging = item"
                  @dragover="slotAt($event, item)"
                  @dragend="((dragging = undefined), (over = undefined), (slot = undefined))"
                >
                  <div
                    class="relative rounded-xl bg-default p-3 shadow-[0_1px_2px_rgb(22_26_46/0.06)]"
                  >
                    <div class="flex items-center justify-between">
                      <p class="flex min-h-5 items-center gap-2 text-xs text-muted">
                        <span class="font-medium text-dimmed">{{ item.ref }}</span>
                        <UBadge
                          v-if="waitingOn(item.ref).length > 0"
                          label="Waiting for you"
                          icon="i-lucide-hand"
                          color="warning"
                          variant="subtle"
                          size="sm"
                        />
                        <UBadge
                          v-else-if="running.includes(item.ref)"
                          :label="stopping.includes(item.ref) ? 'Stopping' : 'Running'"
                          :color="stopping.includes(item.ref) ? 'error' : 'primary'"
                          variant="subtle"
                          size="sm"
                        />
                        <UTooltip
                          v-if="failed[item.ref] && !running.includes(item.ref)"
                          :text="`Rule ${failed[item.ref]?.rule} moved it here. Open it to see why.`"
                          :delay-duration="100"
                        >
                          <UBadge
                            :label="
                              failed[item.ref]?.outcome === 'max_attempts'
                                ? `Gave up after ${failed[item.ref]?.attempts} tries`
                                : 'Failed'
                            "
                            icon="i-lucide-circle-x"
                            color="error"
                            variant="subtle"
                            size="sm"
                            class="relative z-10"
                          />
                        </UTooltip>
                        <UBadge
                          v-if="item.assignee !== undefined && item.assignee !== assignee"
                          :label="item.assigneeName ?? item.assignee"
                          icon="i-lucide-user"
                          color="neutral"
                          variant="outline"
                          size="sm"
                        />
                        <UBadge
                          v-if="item.labels.includes(holdLabel)"
                          label="On hold"
                          color="warning"
                          variant="subtle"
                          size="sm"
                        />
                        <UBadge
                          v-if="tasks[item.ref]"
                          :label="`${tasks[item.ref]?.done}/${tasks[item.ref]?.total} tasks`"
                          color="neutral"
                          variant="outline"
                          size="sm"
                        />
                      </p>
                    </div>
                    <!-- Its ::after covers the whole card, so a click anywhere opens the item while
                     keyboard users still get one focusable button; moving without dragging is
                     in the item's own More menu. -->
                    <button
                      type="button"
                      class="mt-1 cursor-pointer text-left leading-snug font-semibold text-highlighted after:absolute after:inset-0 after:rounded-xl hover:text-primary focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary"
                      @click="openDetail(item)"
                    >
                      {{ item.title }}
                    </button>
                    <!-- One line each, an empty body included, so cards line up. -->
                    <p class="mt-1 line-clamp-1 text-sm text-muted">
                      {{ previewText(item.body) }}
                      <template v-if="!previewText(item.body)">
                        <span class="text-dimmed" aria-hidden="true">—</span>
                        <span class="sr-only">No description</span>
                      </template>
                    </p>
                  </div>
                </article>
              </TransitionGroup>
              <p
                v-if="column.status === doneStatus && cleared > 0"
                class="flex items-center justify-between px-1.5 text-sm text-muted"
              >
                {{ cleared }} cleared
                <UButton
                  label="Show"
                  color="neutral"
                  variant="link"
                  size="xs"
                  @click="clearDone(true)"
                />
              </p>
              <div
                v-if="target === column.status"
                class="rounded-md border-2 border-dashed border-primary p-3 text-center text-sm text-primary"
              >
                Drop here
              </div>
            </section>
          </div>
        </main>
      </div>
      <!-- Keyed: each item gets a fresh editor, whose image extension is bound to its ref. -->
      <ItemDetail
        v-if="detailRef && columns.length > 0"
        :key="detailRef"
        v-model:open="detailOpen"
        :item-ref="detailRef"
        :status-name="statusName"
        :hold-label="holdLabel"
        :initial="detailItem"
        :seen="detailSeen"
        :columns="columns"
        :approvals="waitingOn(detailRef)"
        :is-admin="isAdmin"
        @answered="load"
        @updated="updated"
        @move="(to) => detailItem && move(detailItem, to)"
        @deleted="deleted"
      />
    </template>
  </UApp>
</template>
