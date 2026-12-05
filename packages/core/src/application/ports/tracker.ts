import type { Attachment } from '../../domain/attachment'
import type { Comment, CommentAuthor, CommentKind } from '../../domain/comment'
import type { Transition } from '../../domain/transition'
import type { Dependency, Kind, Origin, Ref, WorkUnit } from '../../domain/work-unit'
import type { DoctorFinding } from './doctor'

export interface NewItem {
  title: string
  body: string
  status: string
}

export interface NewTask {
  title: string
  body: string
  status: string
  origin: Origin
  // Tasks of the same item this one waits for.
  blockedBy: Ref[]
}

export interface ItemPatch {
  title?: string
  body?: string
}

export interface NewComment {
  target: Ref
  author: CommentAuthor
  // The signed-in person behind a human comment; the tracker reads it back as authorName.
  authorName?: string
  kind: CommentKind
  body: string
}

export interface NewAttachment {
  filename: string
  mimeType: string
  data: Uint8Array
}

export type RankPlace = { before: Ref } | { after: Ref }

// A status the tracker itself holds, that a station or task status can be keyed to.
export interface TrackerStatus {
  key: string
  name: string
  // The column of the tracker's own board it sits in, which is what people there know it by;
  // left out when it sits in none, or the tracker has no board.
  column?: string
}

// The engine running rules on the project, written every poll round (D66).
export interface Heartbeat {
  // The same across restarts of one engine: its machine and data dir.
  engineId: string
  lastSeen: string
  // Whose items it takes, as the tracker's assignee; unset: everyone's (D133).
  assignee?: string
}

// A station as pushed to the tracker's own statuses (D135): key when it has one already.
// A station (kind item) or a task status (kind task) to give a status of the tracker's own.
export interface StationToPush {
  kind: Kind
  id: string
  name: string
  key?: string
  category: 'todo' | 'in-progress' | 'done'
}

// What pushing does, or did: the statuses added, one per name, keyed once they exist; the key
// every station and task status ends up with, ones matched by name included, so the flow can
// take them all; the tracker's statuses nothing has, which stay; whether its board shows the
// stations in order.
export interface StatusPush {
  added: { name: string; key?: string }[]
  keys: { kind: Kind; id: string; key: string }[]
  left: TrackerStatus[]
  // Unset on a preview.
  ordered?: boolean
}

// Someone an item can be assigned to.
export interface Person {
  id: string
  name: string
  // A picture of them a browser can load without signing in to the tracker.
  avatar?: string
}

// Each call takes effect on its own; there is no transaction across calls (D47).
export interface TrackerPort {
  // May lag behind writes by a few seconds: Jira serves it from a search index.
  // Callers that just wrote must use what the write returned, not re-list.
  // Every unit in any of the statuses, in one query: Jira rate-limits per call. Items come in
  // rank order, a new one last (D115).
  list(kind: Kind, statuses: readonly string[]): Promise<WorkUnit[]>
  // Throws NotFound when the tracker has no such unit, with `foreign` set when it has one that
  // is not tasuki's (another project, a type tasuki does not take).
  get(ref: Ref): Promise<WorkUnit>
  // Whether the item is among those list would show, for a tracker that shows only part of
  // what get reaches, as Jira only the sprints under way (D140). While no part is under way,
  // every item counts: a sprint just ended is not a person taking the item off. Left out by a
  // tracker whose list shows everything get reaches.
  inScope?(item: Ref): Promise<boolean>
  // The item's tasks, oldest first. Unlike list, sees a task the moment it is created: a
  // verdict is checked against it right after the agent made it.
  children(item: Ref): Promise<WorkUnit[]>
  // Between the item's tasks. Same freshness as children.
  dependencies(item: Ref): Promise<Dependency[]>
  createItem(item: NewItem): Promise<WorkUnit>
  // Throws NotFound when item is not an item, InvalidInput when a blockedBy ref is not one
  // of its tasks. The task and its dependencies are separate writes (D47).
  createTask(item: Ref, task: NewTask): Promise<WorkUnit>
  // Compare-and-set: throws StatusConflict when the unit is not in expectedFrom, NotFound
  // when it does not exist. Returns the unit after the move.
  transition(ref: Ref, expectedFrom: string, to: string): Promise<WorkUnit>
  // Puts the item just before or just after another one in the rank list (D115). Leaves the
  // version alone. Throws NotFound when either is not an item.
  rank(ref: Ref, place: RankPlace): Promise<void>
  // Throws EditConflict when the unit is no longer at expectedVersion. Fields left out
  // of the patch are not written at all.
  updateItem(ref: Ref, expectedVersion: string, patch: ItemPatch): Promise<WorkUnit>
  // Removes the task with its dependencies either way, comments and attachments; a task that
  // waited for it no longer does. Its ref is never handed out again. Throws NotFound when ref
  // is not a task.
  deleteTask(ref: Ref): Promise<void>
  // Removes the item with all its tasks, as deleteTask would each, and its own comments and
  // attachments. Throws NotFound when ref is not an item.
  deleteItem(ref: Ref): Promise<void>
  // Adding a label the unit has, or removing one it lacks, changes nothing; neither touches
  // the version. Only that one label is written, so a label someone else set meanwhile stays.
  // Throws NotFound when ref does not exist. Returns the unit after the change.
  addLabel(ref: Ref, label: string): Promise<WorkUnit>
  removeLabel(ref: Ref, label: string): Promise<WorkUnit>
  // Oldest first.
  comments(target: Ref): Promise<Comment[]>
  addComment(comment: NewComment): Promise<Comment>
  // Throws NotFound when the id is not a comment of target. Does not touch the version.
  deleteComment(target: Ref, id: string): Promise<void>
  attachments(target: Ref): Promise<Attachment[]>
  addAttachment(target: Ref, attachment: NewAttachment): Promise<Attachment>
  // Throws NotFound when the id is not an attachment of target.
  readAttachment(target: Ref, id: string): Promise<{ attachment: Attachment; data: Uint8Array }>
  // Throws NotFound when the id is not an attachment of target. Does not touch the version.
  deleteAttachment(target: Ref, id: string): Promise<void>
  // Adds a status, with a transition from anywhere, for each station the tracker lacks, then
  // puts its board's columns in the stations' order (D135). preview changes nothing. Left out
  // by a tracker whose statuses are its stations, as sqlite.
  pushStatuses?(stations: readonly StationToPush[], preview: boolean): Promise<StatusPush>
  // Items in a status no station is keyed to, with the tracker's own key as their status
  // (D134). Left out by a tracker that takes any key, as sqlite does.
  listUnkeyed?(): Promise<WorkUnit[]>
  // When the unit's status last changed, on the tracker's own clock as updatedAt is; undefined
  // when it never did. Left out by a tracker whose units have no updatedAt (D140).
  lastStatusChange?(ref: Ref): Promise<string | undefined>
  // The statuses units of this kind can be in. Left out by a tracker that takes any key,
  // as sqlite does (D91).
  listStatuses?(kind: Kind): Promise<TrackerStatus[]>
  // What only the tracker can check (doctor, check 8): each move the rules make is one its
  // workflow allows, in logical statuses; one keyed to a status it lacks is left to
  // listStatuses. Left out by a tracker that allows any move.
  doctor?(transitions: readonly Transition[]): Promise<DoctorFinding[]>
  // Whose items the engine takes: an assignee id. Unset: everyone's (D133). Whose cards the
  // board shows is the viewer's own filter (D144).
  readonly assignee?: string
  // Left out, with people, by a tracker with no assignees. undefined unassigns. Does not
  // touch the version. Throws NotFound when ref is not an item.
  assign?(ref: Ref, assignee: string | undefined): Promise<WorkUnit>
  // Who items can be assigned to.
  people?(): Promise<Person[]>
  // Every engine's heartbeat on the project, one per whose items it takes (D133). Left out,
  // with writeHeartbeat, by a tracker only one process can have open, as sqlite.
  readHeartbeats?(): Promise<Heartbeat[]>
  // Written where heartbeats of the same assignee go; undefined clears that one, so the next
  // engine need not wait for it to go stale.
  writeHeartbeat?(beat: Heartbeat | undefined): Promise<void>
}
