import {
  EditConflict,
  InvalidInput,
  MAX_ATTACHMENT_BYTES,
  NotFound,
  StatusConflict,
  type Attachment,
  type Comment,
  type CommentAuthor,
  type CommentKind,
  type Dependency,
  type DoctorFinding,
  type Heartbeat,
  type Kind,
  type Origin,
  type PluginContext,
  type StatusPush,
  type TrackerPort,
  type WorkUnit,
} from '@tasuki/core'
import { createHash, randomUUID } from 'node:crypto'
import { adfToMarkdown, markdownToAdf, mediaIds, type AdfDoc, type MediaMap } from './adf'
import { JiraHttpError, type JiraFetch, type JiraRequest } from './client'
import type { JiraOptions } from './options'

// A project property: Jira keeps it with the project, outside any issue (D66).
const HEARTBEAT = 'tasuki.heartbeat'
const KINDS: readonly Kind[] = ['item', 'task']

interface JiraWorkflow {
  name: string
  statuses: { statusReference: string }[]
  // GLOBAL: from any status. DIRECTED: from the ones its links name.
  transitions: {
    type: 'GLOBAL' | 'DIRECTED' | 'INITIAL'
    toStatusReference: string
    links?: { fromStatusReference: string }[]
  }[]
}

// Whether the workflow lets an issue in `from` go to `to`.
export function allowsMove(workflow: JiraWorkflow, from: string, to: string): boolean {
  return workflow.transitions.some(
    (t) =>
      t.toStatusReference === to &&
      (t.type === 'GLOBAL' ||
        (t.type === 'DIRECTED' && (t.links ?? []).some((l) => l.fromStatusReference === from))),
  )
}

const FIELDS = [
  'summary',
  'description',
  'status',
  'labels',
  'issuetype',
  'project',
  'attachment',
  'parent',
  'subtasks',
  'issuelinks',
  'assignee',
  'updated',
]

interface JiraAttachment {
  id: string
  filename: string
  mimeType: string
  size: number
  created: string
}

interface Issue {
  key: string
  fields: {
    summary: string
    description: AdfDoc | null
    status: { id: string; name?: string }
    updated?: string
    labels: string[]
    issuetype: { id: string; subtask?: boolean }
    project: { key: string }
    attachment: JiraAttachment[]
    parent?: { key: string }
    // Read straight off the issue, so a sub-task shows here the moment it exists; a search
    // for it may lag (D54).
    subtasks?: { key: string }[]
    // As seen from this issue: inwardIssue is the other end of an "is blocked by".
    issuelinks?: { type: { id: string }; inwardIssue?: { key: string } }[]
    assignee?: { accountId: string; displayName: string } | null
  }
  renderedFields?: { description?: string | null }
  properties?: Record<string, unknown>
}

// The paragraph fields picked on the tracker page (D153), read off the issue by id.
type WithParagraphs = Issue & { fields: Record<string, unknown> }

interface JiraComment {
  id: string
  author?: { displayName?: string }
  body: AdfDoc
  created: string
  renderedBody?: string
  properties?: { key: string; value: unknown }[]
}

// Jira's `updated` also moves when someone comments or attaches a file, which would make an
// edit started before an upload look stale. The version is the content an edit overwrites.
function versionOf(issue: Issue): string {
  return createHash('sha256')
    .update(
      JSON.stringify([issue.fields.summary, issue.fields.description, issue.fields.status.id]),
    )
    .digest('base64url')
    .slice(0, 16)
}

// Agent and engine comments carry this property; a comment without it was written by a
// person, in tasuki or straight in Jira (D61).
const PROPERTY = 'tasuki'

const authorNameOf = (tasuki?: string, jira?: string): { authorName?: string } =>
  tasuki ? { authorName: tasuki } : jira ? { authorName: jira } : {}

// Jira shows every comment as the token's owner, so agent and engine comments also start
// with a visible line saying who wrote them. Reading strips it back off.
const prefixOf = (author: CommentAuthor, kind: CommentKind): string =>
  `tasuki · ${author}${kind === 'note' ? '' : ` · ${kind}`}`

// The rendered HTML is the only place Jira pairs an image's media id with its attachment id.
function mediaMapFrom(html: string | null | undefined, attachments: JiraAttachment[]): MediaMap {
  const byId = new Map(attachments.map((a) => [a.id, a]))
  const map = new Map<string, { id: string; filename: string }>()
  for (const m of (html ?? '').matchAll(
    /href="\/rest\/api\/3\/attachment\/content\/(\d+)"[^]*?data-media-services-id="([^"]+)"/g,
  )) {
    const attachment = byId.get(m[1]!)
    if (attachment) map.set(m[2]!, { id: attachment.id, filename: attachment.filename })
  }
  return map
}

const toAttachment = (target: string, a: JiraAttachment): Attachment => ({
  id: String(a.id),
  target,
  filename: a.filename,
  mimeType: a.mimeType,
  size: a.size,
  createdAt: a.created,
})

export function createJiraTracker(
  ctx: PluginContext,
  options: JiraOptions,
  jira: JiraRequest,
  jiraFetch: JiraFetch,
): TrackerPort {
  const paragraphs = options.paragraphFields ?? []
  const readFields = [...FIELDS, ...paragraphs]
  const getIssue = (key: string, rendered = false): Promise<Issue> =>
    jira(
      'GET',
      `/issue/${key}?fields=${readFields.join(',')}&properties=${PROPERTY}${rendered ? '&expand=renderedFields' : ''}`,
    )

  // A field's name changes rarely and only shows in Jira's field list, read once per tracker:
  // saving the tracker page makes a new one, which reads it again.
  let fieldNames: Promise<Map<string, string>> | undefined
  function namesOfFields(): Promise<Map<string, string>> {
    if (fieldNames !== undefined) return fieldNames
    const read = jira<{ id: string; name: string }[]>('GET', '/field').then(
      (all) => new Map(all.map((f) => [f.id, f.name])),
    )
    fieldNames = read
    read.catch(() => {
      if (fieldNames === read) fieldNames = undefined
    })
    return read
  }

  async function sectionsOf(issue: Issue): Promise<{ name: string; body: string }[]> {
    if (paragraphs.length === 0) return []
    const names = await namesOfFields()
    return paragraphs.flatMap((id) => {
      const doc = (issue as WithParagraphs).fields[id] as AdfDoc | null | undefined
      const body = adfToMarkdown(doc)
      return body === '' ? [] : [{ name: names.get(id) ?? id, body }]
    })
  }

  const kindOf = (issue: Issue): Kind | undefined =>
    options.issueTypes.items.includes(issue.fields.issuetype.id)
      ? 'item'
      : issue.fields.issuetype.subtask === true
        ? 'task'
        : undefined
  // Every sub-task is a task, whichever sub-task type made it (D152).
  const typeIn = (kind: Kind): string =>
    kind === 'item'
      ? `issuetype in (${options.issueTypes.items.join(', ')})`
      : 'issuetype in subTaskIssueTypes()'
  // The issue types a kind's statuses come from: a task's are those of the type new ones are.
  const typesOf = (kind: Kind): readonly string[] =>
    kind === 'item' ? options.issueTypes.items : [options.issueTypes.task]

  // An issue outside the project or of a type tasuki does not use is not ours.
  async function getUnit(key: string): Promise<Issue> {
    let issue: Issue
    try {
      issue = await getIssue(key)
    } catch (e) {
      if (e instanceof JiraHttpError && e.status === 404)
        throw new NotFound(`${key} does not exist`)
      throw e
    }
    if (issue.fields.project.key !== options.project || kindOf(issue) === undefined)
      throw new NotFound(`${key} is not a tasuki item or task in ${options.project}`, {
        foreign: true,
      })
    return issue
  }

  async function getItem(key: string): Promise<Issue> {
    const issue = await getUnit(key)
    if (kindOf(issue) !== 'item') throw new NotFound(`${key} is not an item`)
    return issue
  }

  async function search(jql: string): Promise<Issue[]> {
    const issues: Issue[] = []
    let nextPageToken: string | undefined
    do {
      const page = await jira<{ issues: Issue[]; nextPageToken?: string }>('POST', '/search/jql', {
        jql,
        fields: readFields,
        properties: [PROPERTY],
        maxResults: 100,
        ...(nextPageToken === undefined ? {} : { nextPageToken }),
      })
      issues.push(...page.issues)
      nextPageToken = page.nextPageToken
    } while (nextPageToken !== undefined)
    return issues
  }

  // Bulk fetch reads the issues themselves; a search, even `key in (...)`, can miss one made
  // a moment ago (D54). Ordered as the parent lists them, which is creation order.
  async function childIssues(item: string): Promise<Issue[]> {
    const keys = ((await getItem(item)).fields.subtasks ?? []).map((t) => t.key)
    const issues: Issue[] = []
    for (let i = 0; i < keys.length; i += 100) {
      const page = await jira<{ issues: Issue[] }>('POST', '/issue/bulkfetch', {
        issueIdsOrKeys: keys.slice(i, i + 100),
        fields: readFields,
        properties: [PROPERTY],
      })
      issues.push(...page.issues)
    }
    return issues
      .filter((issue) => kindOf(issue) === 'task')
      .sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key))
  }

  async function toWorkUnit(issue: Issue): Promise<WorkUnit> {
    const description = issue.fields.description
    // Rendering costs Jira a pass over the issue, so it is asked for only when there are images.
    let mediaMap: MediaMap = new Map()
    if (mediaIds(description).length > 0) {
      const html =
        issue.renderedFields?.description ??
        (await getIssue(issue.key, true)).renderedFields?.description
      mediaMap = mediaMapFrom(html, issue.fields.attachment)
    }
    const key = issue.fields.status.id
    const kind = kindOf(issue) ?? 'item'
    // A sub-task made in Jira by hand carries no property: a person's.
    const origin = (issue.properties?.[PROPERTY] as { origin?: Origin } | undefined)?.origin
    const status = ctx.statuses.fromTracker(kind, key)
    const sections = await sectionsOf(issue)
    return {
      ref: issue.key,
      kind,
      // An item's parent is its epic, which tasuki does not track.
      ...(kind === 'task' && issue.fields.parent ? { parent: issue.fields.parent.key } : {}),
      title: issue.fields.summary,
      body: adfToMarkdown(description, mediaMap),
      ...(sections.length === 0 ? {} : { sections }),
      status: status ?? key,
      ...(status === undefined && issue.fields.status.name !== undefined
        ? { statusName: issue.fields.status.name }
        : {}),
      labels: issue.fields.labels,
      ...(issue.fields.assignee
        ? {
            assignee: issue.fields.assignee.accountId,
            assigneeName: issue.fields.assignee.displayName,
          }
        : {}),
      ...(kind === 'task' ? { origin: origin ?? 'human' } : {}),
      version: versionOf(issue),
      ...(issue.fields.updated === undefined ? {} : { updatedAt: issue.fields.updated }),
    }
  }

  // Jira embeds an image by its media id, which only shows in the URL an attachment's
  // download redirects to. Not a documented API: if it stops appearing, saving an image
  // fails with this error and nothing is written (D61).
  function mediaResolver(issue: Issue): (attachmentId: string) => Promise<string> {
    return async (attachmentId) => {
      if (!issue.fields.attachment.some((a) => String(a.id) === attachmentId))
        throw new InvalidInput(`${issue.key} has no attachment ${attachmentId}`)
      const res = await jiraFetch(`/attachment/content/${attachmentId}`, {
        redirect: 'manual',
        headers: { Accept: '*/*' },
      })
      const id = /\/file\/([0-9a-f-]{36})\//.exec(res.headers.get('location') ?? '')?.[1]
      if (id === undefined)
        throw new Error(`Jira did not reveal the media id of attachment ${attachmentId}`)
      return id
    }
  }

  async function moveTo(key: string, statusId: string): Promise<void> {
    const { transitions } = await jira<{ transitions: { id: string; to: { id: string } }[] }>(
      'GET',
      `/issue/${key}/transitions`,
    )
    const transition = transitions.find((t) => t.to.id === statusId)
    if (transition === undefined)
      throw new Error(`${key}: the workflow has no transition to status ${statusId}`)
    await jira('POST', `/issue/${key}/transitions`, { transition: { id: transition.id } })
  }

  async function toComment(target: string, c: JiraComment, mediaMap: MediaMap): Promise<Comment> {
    const meta = c.properties?.find((p) => p.key === PROPERTY)?.value as
      | { author: CommentAuthor; kind: CommentKind; name?: string }
      | undefined
    const author = meta?.author ?? 'human'
    const kind = meta?.kind ?? 'note'
    let content = c.body.content
    const first = content[0]?.content?.map((n) => n.text ?? '').join('')
    if (meta && first === prefixOf(author, kind)) content = content.slice(1)
    return {
      id: c.id,
      target,
      author,
      ...authorNameOf(meta?.name, c.author?.displayName),
      kind,
      body: adfToMarkdown({ ...c.body, content }, mediaMap),
      createdAt: c.created,
    }
  }

  // One project property per assignee, so engines taking different people's items each keep
  // their own (D133).
  const heartbeatKey =
    options.assignee === undefined ? HEARTBEAT : `${HEARTBEAT}.${options.assignee}`

  // Puts the project's first board's columns in this order of status ids, then reads the board
  // back (D135). Only Jira's own internal API moves columns; it has answered 500 and saved
  // anyway, so the read back is what says whether it worked.
  async function orderBoard(order: string[]): Promise<boolean> {
    const { values: boards } = await jira<{ values: { id: number }[] }>(
      'GET',
      `/rest/agile/1.0/board?projectKeyOrId=${options.project}`,
    )
    const board = boards[0]
    if (board === undefined) return false
    const shown = async () =>
      (
        await jira<{ columnConfig: { columns: { statuses: { id: string }[] }[] } }>(
          'GET',
          `/rest/agile/1.0/board/${board.id}/configuration`,
        )
      ).columnConfig.columns.flatMap((c) => c.statuses.map((st) => st.id))
    const inOrder = (ids: string[]) => {
      const seen = ids.filter((id) => order.includes(id))
      return seen.every((id, i) => i === 0 || order.indexOf(seen[i - 1] ?? '') < order.indexOf(id))
    }
    if (inOrder(await shown())) return true
    try {
      type Column = {
        id: number
        name: string
        min: string
        max: string
        mappedStatuses: { id: string }[]
      }
      const model = await jira<{ rapidListConfig: { mappedColumns: Column[] } }>(
        'GET',
        `/rest/greenhopper/1.0/rapidviewconfig/editmodel.json?rapidViewId=${board.id}`,
      )
      const rank = (c: Column) => {
        const at = c.mappedStatuses.map((st) => order.indexOf(st.id)).filter((i) => i !== -1)
        return at.length === 0 ? order.length : Math.min(...at)
      }
      await jira('PUT', '/rest/greenhopper/1.0/rapidviewconfig/columns', {
        rapidViewId: board.id,
        currentStatisticsField: { id: 'none_' },
        showDaysInColumn: false,
        mappedColumns: [...model.rapidListConfig.mappedColumns]
          .sort((a, b) => rank(a) - rank(b))
          .map((c) => ({
            id: c.id,
            name: c.name,
            min: c.min,
            max: c.max,
            mappedStatuses: c.mappedStatuses.map((st) => ({ id: st.id })),
          })),
      }).catch(() => {})
    } catch {
      return false
    }
    return inOrder(await shown())
  }

  // The project's statuses by issue type and every board's columns. listStatuses for each kind
  // and doctor all need them, and a start asks for them back to back: kept a few seconds so
  // that run reads them once, not so long that a column a person just moved in Jira is missed
  // on the next look. Pushing the stations changes both, so it drops what is kept.
  interface Layout {
    types: { id: string; statuses: { id: string; name: string }[] }[]
    boards: { name: string; columns: { name: string; statuses: { id: string }[] }[] }[]
  }
  let layoutRead: { readAt: number; layout: Promise<Layout> } | undefined
  function layout(): Promise<Layout> {
    const now = ctx.clock.now().getTime()
    if (layoutRead !== undefined && now - layoutRead.readAt < 10_000) return layoutRead.layout
    const read = (async (): Promise<Layout> => {
      const [types, { values }] = await Promise.all([
        jira<Layout['types']>('GET', `/project/${options.project}/statuses`),
        jira<{ values: { id: number; name: string }[] }>(
          'GET',
          `/rest/agile/1.0/board?projectKeyOrId=${options.project}`,
        ),
      ])
      const boards = await Promise.all(
        values.map(async (board) => ({
          name: board.name,
          columns: (
            await jira<{ columnConfig: { columns: Layout['boards'][number]['columns'] } }>(
              'GET',
              `/rest/agile/1.0/board/${board.id}/configuration`,
            )
          ).columnConfig.columns,
        })),
      )
      return { types, boards }
    })()
    layoutRead = { readAt: now, layout: read }
    read.catch(() => {
      if (layoutRead?.layout === read) layoutRead = undefined
    })
    return read
  }

  // The items tasuki sees are the ones the project's first board shows (D140): on a board with
  // sprints, those of the sprints under way; on one without, all of them. A sprint starts or
  // ends rarely, so the answer is kept a minute rather than asked on every list.
  let sprints: { readAt: number; ids: number[] | undefined } | undefined
  async function activeSprints(): Promise<number[] | undefined> {
    const now = ctx.clock.now().getTime()
    if (sprints !== undefined && now - sprints.readAt < 60_000) return sprints.ids
    const { values: boards } = await jira<{ values: { id: number }[] }>(
      'GET',
      `/rest/agile/1.0/board?projectKeyOrId=${options.project}`,
    )
    let ids: number[] | undefined
    if (boards[0] !== undefined)
      try {
        const { values } = await jira<{ values: { id: number }[] }>(
          'GET',
          `/rest/agile/1.0/board/${boards[0].id}/sprint?state=active`,
        )
        ids = values.map((v) => v.id)
      } catch (e) {
        // Jira's way of saying the board has no sprints. Anything else is not an answer:
        // taking it as "all items" would let the engine at the backlog.
        if (!(e instanceof JiraHttpError && e.status === 400)) throw e
      }
    sprints = { readAt: now, ids }
    return ids
  }
  // undefined when no sprint is under way on a board that has them: it shows no items then.
  async function itemScope(): Promise<string | undefined> {
    const ids = await activeSprints()
    if (ids === undefined) return ''
    return ids.length === 0 ? undefined : ` AND sprint in (${ids.join(', ')})`
  }

  return {
    ...(options.assignee === undefined ? {} : { assignee: options.assignee }),

    async list(kind, statuses) {
      // `status in ()` is not valid JQL.
      if (statuses.length === 0) return []
      const keys = statuses.map((s) => ctx.statuses.toTracker(kind, s))
      // Tasks follow their item, which is what the scope is about.
      const scope = kind === 'item' ? await itemScope() : ''
      if (scope === undefined) return []
      const issues = await search(
        `project = "${options.project}" AND ${typeIn(kind)} AND status in (${keys.join(', ')})${scope} ORDER BY Rank ASC`,
      )
      return Promise.all(issues.map(toWorkUnit))
    },

    async children(item) {
      return Promise.all((await childIssues(item)).map(toWorkUnit))
    },

    async dependencies(item) {
      const issues = await childIssues(item)
      const siblings = new Set(issues.map((i) => i.key))
      return issues.flatMap((issue): Dependency[] =>
        (issue.fields.issuelinks ?? [])
          .filter((l) => l.type.id === options.dependencyLinkType)
          .flatMap((l) =>
            l.inwardIssue && siblings.has(l.inwardIssue.key)
              ? [{ task: issue.key, blockedBy: l.inwardIssue.key }]
              : [],
          ),
      )
    },

    // Three kinds of call, none atomic together (D47): if a link fails the task exists
    // without it, and the error says so.
    async createTask(item, task) {
      const parent = await getItem(item)
      const siblings = new Set((parent.fields.subtasks ?? []).map((t) => t.key))
      const foreign = task.blockedBy.filter((ref) => !siblings.has(ref))
      if (foreign.length > 0)
        throw new InvalidInput(`${foreign.join(', ')} is not a task of ${item}`)
      const statusId = ctx.statuses.toTracker('task', task.status)
      const fields: Record<string, unknown> = {
        project: { key: options.project },
        issuetype: { id: options.issueTypes.task },
        parent: { key: item },
        summary: task.title,
      }
      if (task.body !== '')
        fields['description'] = await markdownToAdf(task.body, (id) =>
          Promise.reject(new InvalidInput(`a new task has no attachment ${id} yet`)),
        )
      const { key } = await jira<{ key: string }>('POST', '/issue', {
        fields,
        properties: [{ key: PROPERTY, value: { origin: task.origin } }],
      })
      if ((await getIssue(key)).fields.status.id !== statusId) await moveTo(key, statusId)
      for (const blocker of task.blockedBy)
        await jira('POST', '/issueLink', {
          type: { id: options.dependencyLinkType },
          inwardIssue: { key: blocker },
          outwardIssue: { key },
        })
      return toWorkUnit(await getIssue(key))
    },

    async createItem(item) {
      const statusId = ctx.statuses.toTracker('item', item.status)
      const fields: Record<string, unknown> = {
        project: { key: options.project },
        issuetype: { id: options.issueTypes.items[0] },
        summary: item.title,
      }
      // A new issue has no attachments yet, so its body cannot embed one.
      if (item.body !== '')
        fields['description'] = await markdownToAdf(item.body, (id) =>
          Promise.reject(new InvalidInput(`a new item has no attachment ${id} yet`)),
        )
      const { key } = await jira<{ key: string }>('POST', '/issue', { fields })
      // New issues land in the workflow's initial status. Two calls, not atomic (D47):
      // if the move fails the issue stays where Jira put it, and the error says so.
      let issue = await getIssue(key)
      if (issue.fields.status.id !== statusId) {
        await moveTo(key, statusId)
        issue = await getIssue(key)
      }
      // Into the sprint under way, or it lands in the backlog, off the board it was made on.
      const sprint = (await activeSprints())?.[0]
      if (sprint !== undefined)
        await jira('POST', `/rest/agile/1.0/sprint/${sprint}/issue`, { issues: [key] })
      return toWorkUnit(issue)
    },

    async get(ref) {
      return toWorkUnit(await getUnit(ref))
    },

    // The agile view of the issue names the sprint it is in now; a search would lag behind an
    // item made a moment ago (D54).
    async inScope(item) {
      const ids = await activeSprints()
      if (ids === undefined || ids.length === 0) return true
      const { fields } = await jira<{ fields: { sprint?: { id: number } | null } }>(
        'GET',
        `/rest/agile/1.0/issue/${item}?fields=sprint`,
      )
      return fields.sprint != null && ids.includes(fields.sprint.id)
    },

    // Jira has no conditional transition, so this re-reads right before moving and accepts
    // the small window between the two calls (stop-and-recovery.md).
    async transition(ref, expectedFrom, to) {
      const issue = await getUnit(ref)
      const kind = kindOf(issue) ?? 'item'
      // An item in a status no station is keyed to moves from Jira's own key (D134).
      const from = ctx.statuses.mapped(kind).includes(expectedFrom)
        ? ctx.statuses.toTracker(kind, expectedFrom)
        : expectedFrom
      if (issue.fields.status.id !== from)
        throw new StatusConflict(expectedFrom, await toWorkUnit(issue))
      await moveTo(ref, ctx.statuses.toTracker(kind, to))
      return toWorkUnit(await getIssue(ref))
    },

    // Same re-read before writing as transition.
    async updateItem(ref, expectedVersion, patch) {
      const issue = await getUnit(ref)
      if (versionOf(issue) !== expectedVersion) throw new EditConflict(await toWorkUnit(issue))
      const fields: Record<string, unknown> = {}
      if (patch.title !== undefined) fields['summary'] = patch.title
      if (patch.body !== undefined)
        fields['description'] =
          patch.body === '' ? null : await markdownToAdf(patch.body, mediaResolver(issue))
      await jira('PUT', `/issue/${ref}`, { fields })
      return toWorkUnit(await getIssue(ref))
    },

    // Jira's own Rank, the order its boards show (D115). It answers 207 when an issue could not
    // be ranked, so the entries are read for errors.
    async rank(ref, place) {
      const anchor = 'before' in place ? place.before : place.after
      await getItem(ref)
      await getItem(anchor)
      if (ref === anchor) return
      const result = await jira<{ entries?: { issueKey: string; errors?: string[] }[] }>(
        'PUT',
        '/rest/agile/1.0/issue/rank',
        'before' in place
          ? { issues: [ref], rankBeforeIssue: anchor }
          : { issues: [ref], rankAfterIssue: anchor },
      )
      const failed = result?.entries?.find((e) => (e.errors ?? []).length > 0)
      if (failed !== undefined)
        throw new Error(`Jira could not rank ${ref}: ${(failed.errors ?? []).join('; ')}`)
    },

    // Jira takes the issue's links, comments and attachments with it.
    async deleteTask(ref) {
      if (kindOf(await getUnit(ref)) !== 'task') throw new NotFound(`${ref} is not a task`)
      await jira('DELETE', `/issue/${ref}`)
    },

    // Its sub-tasks go with it, and Jira takes their links, comments and attachments along.
    async deleteItem(ref) {
      if (kindOf(await getUnit(ref)) !== 'item') throw new NotFound(`${ref} is not an item`)
      await jira('DELETE', `/issue/${ref}?deleteSubtasks=true`)
    },

    // update.labels adds or removes the one label, unlike fields.labels, which replaces all.
    async addLabel(ref, label) {
      await getUnit(ref)
      await jira('PUT', `/issue/${ref}`, { update: { labels: [{ add: label }] } })
      return toWorkUnit(await getIssue(ref))
    },
    async removeLabel(ref, label) {
      await getUnit(ref)
      await jira('PUT', `/issue/${ref}`, { update: { labels: [{ remove: label }] } })
      return toWorkUnit(await getIssue(ref))
    },

    async comments(target) {
      await getUnit(target)
      const fetchAll = async (expand: string): Promise<JiraComment[]> => {
        const all: JiraComment[] = []
        let total = 0
        do {
          const page = await jira<{ comments: JiraComment[]; total: number }>(
            'GET',
            `/issue/${target}/comment?orderBy=created&expand=${expand}&startAt=${all.length}&maxResults=100`,
          )
          all.push(...page.comments)
          total = page.total
          if (page.comments.length === 0) break
        } while (all.length < total)
        return all
      }
      let comments = await fetchAll('properties')
      let mediaMap: MediaMap = new Map()
      if (comments.some((c) => mediaIds(c.body).length > 0)) {
        comments = await fetchAll('properties,renderedBody')
        const issue = await getIssue(target)
        mediaMap = mediaMapFrom(
          comments.map((c) => c.renderedBody ?? '').join('\n'),
          issue.fields.attachment,
        )
      }
      return Promise.all(comments.map((c) => toComment(target, c, mediaMap)))
    },

    async addComment(comment) {
      const issue = await getUnit(comment.target)
      const body = await markdownToAdf(comment.body, mediaResolver(issue))
      const human = comment.author === 'human'
      // A person's own note written before sign-in existed is the only comment without the
      // property: one written straight in Jira has none either. A person's system line (D74)
      // carries it, with no visible prefix. Every comment tasuki writes shows the engine's
      // Jira account, so the signed-in person's name rides in the property (D89).
      const tagged = !human || comment.kind !== 'note' || comment.authorName !== undefined
      if (!human)
        body.content.unshift({
          type: 'paragraph',
          content: [
            { type: 'text', text: prefixOf(comment.author, comment.kind), marks: [{ type: 'em' }] },
          ],
        })
      const created = await jira<JiraComment>('POST', `/issue/${comment.target}/comment`, {
        body,
        ...(!tagged
          ? {}
          : {
              properties: [
                {
                  key: PROPERTY,
                  value: {
                    author: comment.author,
                    kind: comment.kind,
                    ...(comment.authorName === undefined ? {} : { name: comment.authorName }),
                  },
                },
              ],
            }),
      })
      return {
        id: created.id,
        target: comment.target,
        author: comment.author,
        ...authorNameOf(comment.authorName, created.author?.displayName),
        kind: comment.kind,
        body: comment.body,
        createdAt: created.created,
      }
    },

    async attachments(target) {
      const issue = await getUnit(target)
      return issue.fields.attachment.map((a) => toAttachment(target, a))
    },

    async addAttachment(target, attachment) {
      await getUnit(target)
      const form = new FormData()
      form.append(
        'file',
        new Blob([attachment.data as Uint8Array<ArrayBuffer>], { type: attachment.mimeType }),
        attachment.filename,
      )
      const res = await jiraFetch(`/issue/${target}/attachments`, {
        method: 'POST',
        // Jira refuses uploads without this, as CSRF protection.
        headers: { 'X-Atlassian-Token': 'no-check' },
        body: form,
      })
      const [created] = (await res.json()) as JiraAttachment[]
      if (created === undefined) throw new Error(`Jira returned no attachment for ${target}`)
      return toAttachment(target, created)
    },

    async readAttachment(target, id) {
      const issue = await getUnit(target)
      const found = issue.fields.attachment.find((a) => String(a.id) === id)
      if (found === undefined) throw new NotFound(`${target} has no attachment ${id}`)
      // Someone may have put a far bigger file on the issue in Jira; the engine would hold
      // all of it in memory to pass it on.
      if (found.size > MAX_ATTACHMENT_BYTES)
        throw new InvalidInput(`${found.filename} is larger than 10 MB; open it in Jira`)
      // The download redirects to Atlassian's media service with a token in the URL.
      const res = await jiraFetch(`/attachment/content/${id}`, { headers: { Accept: '*/*' } })
      return {
        attachment: toAttachment(target, found),
        data: new Uint8Array(await res.arrayBuffer()),
      }
    },

    // Only the status changes, newest first, in one call however long the issue's history.
    async lastStatusChange(ref) {
      const { issueChangeLogs } = await jira<{
        issueChangeLogs: { changeHistories: { created: number }[] }[]
      }>('POST', '/changelog/bulkfetch', {
        issueIdsOrKeys: [ref],
        fieldIds: ['status'],
        maxResults: 1000,
      })
      const times = (issueChangeLogs[0]?.changeHistories ?? []).map((h) => h.created)
      return times.length === 0 ? undefined : new Date(Math.max(...times)).toISOString()
    },

    async listStatuses(kind) {
      // Per issue type, as the project's workflow gives them, in the order the project's first
      // board shows them; one on no column comes last (D134).
      const { types, boards } = await layout()
      const columns = boards[0]?.columns ?? []
      const order = columns.flatMap((c) => c.statuses.map((s) => s.id))
      const columnOf = new Map(columns.flatMap((c) => c.statuses.map((s) => [s.id, c.name])))
      const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
      // Only a status every one of the kind's types has can hold any of its units.
      const [first = [], ...rest] = typesOf(kind).map(
        (id) => types.find((t) => t.id === id)?.statuses ?? [],
      )
      return first
        .filter((s) => rest.every((other) => other.some((o) => o.id === s.id)))
        .map((s) => {
          const column = columnOf.get(s.id)
          return { key: s.id, name: s.name, ...(column === undefined ? {} : { column }) }
        })
        .sort((a, b) => rank(a.key) - rank(b.key))
    },

    async pushStatuses(stations, preview) {
      const project = await jira<{ id: string; style?: string; issueTypes: { id: string }[] }>(
        'GET',
        `/project/${options.project}`,
      )
      // A company-managed workflow is shared across projects and only a Jira admin edits it.
      if (project.style !== 'next-gen')
        throw new InvalidInput(
          `${options.project} is a company-managed project: ask a Jira admin to change its workflow`,
        )
      type Status = {
        id: string
        name: string
        statusCategory: string
        statusReference: string
        description?: string
      }
      const read = () =>
        jira<{
          statuses: Status[]
          workflows: (JiraWorkflow & {
            id: string
            version: unknown
            statuses: unknown[]
            transitions: { id: string }[]
          })[]
        }>('POST', '/workflows?expand=values.transitions', {
          projectAndIssueTypes: options.issueTypes.items.map((issueTypeId) => ({
            projectId: project.id,
            issueTypeId,
          })),
        })
      const current = await read()
      const workflow = current.workflows[0]
      if (workflow === undefined) throw new InvalidInput(`no workflow for ${options.project}`)
      // Jira answers each workflow once, however many of the types share it.
      if (current.workflows.length > 1)
        throw new InvalidInput(
          `the issue types for items use ${current.workflows.length} workflows in ${options.project}: give them one, or pick the types that share one`,
        )
      const held = new Set(
        workflow.statuses.map((st) => (st as { statusReference: string }).statusReference),
      )
      const byName = new Map(current.statuses.map((st) => [st.name.toLowerCase(), st.id]))
      // A station without a status of its own takes one of the same name before a new one.
      const keyOf = (st: (typeof stations)[number]) =>
        st.key !== undefined && held.has(st.key) ? st.key : byName.get(st.name.toLowerCase())
      // A station and a task status of the same name share one status, made once.
      const missing = [
        ...new Map(
          stations
            .filter((st) => keyOf(st) === undefined)
            .map((st) => [st.name.toLowerCase(), st] as const),
        ).values(),
      ]
      const used = new Set([
        ...stations.map(keyOf),
        ...ctx.statuses.mapped('task').map((t) => ctx.statuses.toTracker('task', t)),
      ])
      const left = current.statuses
        .filter((st) => held.has(st.id) && !used.has(st.id))
        .map((st) => ({ key: st.id, name: st.name }))
      const keyed = () =>
        stations.flatMap((st) => {
          const key = keyOf(st)
          return key === undefined ? [] : [{ kind: st.kind, id: st.id, key }]
        })
      if (preview) return { added: missing.map(({ name }) => ({ name })), keys: keyed(), left }

      if (missing.length > 0) {
        const refs = missing.map(() => randomUUID())
        const top = Math.max(
          0,
          ...workflow.transitions.map((t) => Number((t as { id?: string }).id) || 0),
        )
        const category = { todo: 'TODO', 'in-progress': 'IN_PROGRESS', done: 'DONE' } as const
        await jira('POST', '/workflows/update', {
          statuses: [
            ...current.statuses.map(
              ({ id, name, statusCategory, statusReference, description }) => ({
                id,
                name,
                statusCategory,
                statusReference,
                description: description ?? '',
              }),
            ),
            ...missing.map((st, i) => ({
              name: st.name,
              statusCategory: category[st.category],
              statusReference: refs[i],
              description: '',
            })),
          ],
          workflows: [
            {
              id: workflow.id,
              version: workflow.version,
              statuses: [
                ...workflow.statuses,
                ...refs.map((ref) => ({ statusReference: ref, properties: {}, layout: {} })),
              ],
              // From anywhere, as the project's own statuses are (D59).
              transitions: [
                ...workflow.transitions,
                ...missing.map((st, i) => ({
                  id: String(top + 10 * (i + 1)),
                  type: 'GLOBAL',
                  toStatusReference: refs[i],
                  links: [],
                  name: st.name,
                  actions: [],
                  validators: [],
                  triggers: [],
                  properties: {},
                })),
              ],
            },
          ],
        })
        const after = await read()
        for (const st of after.statuses) byName.set(st.name.toLowerCase(), st.id)
        for (const st of after.workflows[0]?.statuses ?? [])
          held.add((st as { statusReference: string }).statusReference)
      }
      const keys = keyed()
      // The board in the stations' order; task statuses sit wherever the board has them.
      const order = [...new Set(keys.filter((k) => k.kind === 'item').map((k) => k.key))]
      const ordered = await orderBoard(order)
      layoutRead = undefined
      return {
        added: missing.map(({ name }) => {
          const key = byName.get(name.toLowerCase())
          return { name, ...(key === undefined ? {} : { key }) }
        }),
        keys,
        left,
        ordered,
      } satisfies StatusPush
    },

    async listUnkeyed() {
      const keys = ctx.statuses.mapped('item').map((s) => ctx.statuses.toTracker('item', s))
      const scope = await itemScope()
      if (scope === undefined) return []
      const issues = await search(
        `project = "${options.project}" AND ${typeIn('item')}${keys.length > 0 ? ` AND status not in (${keys.join(', ')})` : ''}${scope} ORDER BY Rank ASC`,
      )
      return Promise.all(issues.map(toWorkUnit))
    },

    async doctor(transitions) {
      const [project, { types, boards }] = await Promise.all([
        jira<{ id: string }>('GET', `/project/${options.project}`),
        layout(),
      ])
      const byKind = await Promise.all(
        KINDS.map(async (kind): Promise<DoctorFinding[]> => {
          const wanted = transitions.filter((t) => t.kind === kind)
          if (wanted.length === 0) return []
          const ids = typesOf(kind)
          const { workflows } = await jira<{ workflows: JiraWorkflow[] }>('POST', '/workflows', {
            projectAndIssueTypes: ids.map((issueTypeId) => ({
              projectId: project.id,
              issueTypeId,
            })),
          })
          if (workflows.length === 0)
            return [
              { level: 'error', message: `no workflow for ${kind} issue type ${ids.join(', ')}` },
            ]
          const mapped = ctx.statuses.mapped(kind)
          const found: DoctorFinding[] = []
          for (const workflow of workflows) {
            const held = new Set(workflow.statuses.map((s) => s.statusReference))
            for (const { from, to } of wanted) {
              // A status keyed to nothing in the workflow is reported once, by listStatuses.
              if (!mapped.includes(from) || !mapped.includes(to)) continue
              const keys = [
                ctx.statuses.toTracker(kind, from),
                ctx.statuses.toTracker(kind, to),
              ] as const
              if (!keys.every((k) => held.has(k))) continue
              if (!allowsMove(workflow, ...keys))
                found.push({
                  level: 'error',
                  message: `${kind} ${from} → ${to}: workflow "${workflow.name}" has no transition from status ${keys[0]} to ${keys[1]}`,
                })
            }
          }
          return found
        }),
      )
      const findings = byKind.flat()
      // A status no board column shows is a card nobody sees on the Jira board (plan.md 14).
      // One the project lacks is listStatuses' to report, as above.
      const inProject = new Set(types.flatMap((t) => t.statuses.map((st) => st.id)))
      for (const board of boards) {
        const shown = new Set(board.columns.flatMap((c) => c.statuses.map((s) => s.id)))
        for (const kind of KINDS)
          for (const status of ctx.statuses.mapped(kind)) {
            const key = ctx.statuses.toTracker(kind, status)
            if (inProject.has(key) && !shown.has(key))
              findings.push({
                level: 'warning',
                message: `board "${board.name}" has no column for ${kind} status ${status} (${key}): those cards do not show on it`,
              })
          }
      }
      return findings
    },

    async readHeartbeats() {
      const { keys } = await jira<{ keys: { key: string }[] }>(
        'GET',
        `/project/${options.project}/properties`,
      )
      const beats: Heartbeat[] = []
      for (const { key } of keys) {
        if (key !== HEARTBEAT && !key.startsWith(`${HEARTBEAT}.`)) continue
        try {
          const { value } = await jira<{ value: Heartbeat }>(
            'GET',
            `/project/${options.project}/properties/${key}`,
          )
          beats.push(value)
        } catch (e) {
          // Cleared between the two reads.
          if (!(e instanceof JiraHttpError && e.status === 404)) throw e
        }
      }
      return beats
    },

    async writeHeartbeat(beat) {
      const path = `/project/${options.project}/properties/${heartbeatKey}`
      if (beat !== undefined) return void (await jira('PUT', path, beat))
      try {
        await jira('DELETE', path)
      } catch (e) {
        if (!(e instanceof JiraHttpError && e.status === 404)) throw e
      }
    },

    async assign(ref, assignee) {
      const issue = await getUnit(ref)
      if (kindOf(issue) !== 'item') throw new NotFound(`${ref} is not an item`)
      await jira('PUT', `/issue/${ref}/assignee`, { accountId: assignee ?? null })
      return toWorkUnit(await getUnit(ref))
    },

    async people() {
      const users = await jira<
        {
          accountId: string
          displayName: string
          accountType: string
          avatarUrls?: Record<string, string>
        }[]
      >(
        'GET',
        `/user/assignable/search?project=${encodeURIComponent(options.project)}&maxResults=1000`,
      )
      // Apps and customers show up too; only people do the work.
      return users
        .filter((u) => u.accountType === 'atlassian')
        .map((u) => {
          // Served from a public CDN, so the board shows it without the Jira token.
          const avatar = u.avatarUrls?.['48x48']
          return { id: u.accountId, name: u.displayName, ...(avatar ? { avatar } : {}) }
        })
    },

    async deleteComment(target, id) {
      await getUnit(target)
      try {
        // Scoped to the issue: Jira answers 404 for a comment that belongs to another one.
        await jira('DELETE', `/issue/${target}/comment/${id}`)
      } catch (e) {
        if (e instanceof JiraHttpError && e.status === 404)
          throw new NotFound(`${target} has no comment ${id}`)
        throw e
      }
    },

    async deleteAttachment(target, id) {
      const issue = await getUnit(target)
      // The attachment API takes any id, so check it belongs to this issue first.
      if (!issue.fields.attachment.some((a) => String(a.id) === id))
        throw new NotFound(`${target} has no attachment ${id}`)
      await jira('DELETE', `/attachment/${id}`)
    },
  }
}
