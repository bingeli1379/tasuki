import {
  clearDone,
  addAttachment,
  deleteAttachment,
  deleteComment,
  addComment,
  createItem,
  deleteItem,
  deleteTask,
  getItem,
  getTask,
  holdItem,
  listBoard,
  moveItem,
  rankItem,
  moveTask,
  pauseEngine,
  releaseItem,
  answerItem,
  resumeEngine,
  stopRun,
  updateItem,
  assignItem,
  updateTask,
  type Account,
  type Board,
  type StorePort,
  type TrackerPort,
} from '@tasuki/core'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Approvals } from './approvals'
import type { LiveFlow } from './flow'
import type { LiveTracker } from './tracker-settings'

export interface McpDeps {
  tracker: TrackerPort
  store: StorePort
  // Read once: a server lives for one request.
  flow: LiveFlow
  // What a move to done leaves on the issue of a sourced board (D158).
  closings: Pick<LiveTracker, 'sourced' | 'chooseClosing'>
  approvals: Approvals
  actor: Account
  // The board this address serves, and every board the person sees, for list_boards (D155).
  board: Board
  boards: readonly Board[]
}

const json = (value: unknown): { content: { type: 'text'; text: string }[] } => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
})

// The user's own AI client (Claude Code, Codex) acting as the user: the same use cases as
// the board, so whatever a person can do on the board this can do too (D57).
export function createMcpServer({
  tracker,
  store,
  flow,
  closings,
  approvals,
  actor,
  board,
  boards,
}: McpDeps): McpServer {
  const { workflow, rules, holdLabel } = flow.current()
  const statuses = flow.statuses
  const server = new McpServer({ name: 'tasuki', version: '0.0.0' })
  const { entry } = workflow.roles
  const noAgent = 'while no agent works on its item (stop_run first)'
  server.registerTool(
    'list_boards',
    {
      description:
        `Every board you can see; this address serves ${board.name} (id ${board.id}). Each board ` +
        'has its own tracker, flow and items; reach another one at this address with ' +
        '?board=<id> in place of what it has now.',
      inputSchema: {},
    },
    async () =>
      json({ serving: board.id, boards: boards.map((b) => ({ id: b.id, name: b.name })) }),
  )
  server.registerTool(
    'list_board',
    {
      description:
        'List the board: one column per item status in board order, each with its items ' +
        'and `handledBy`: engine when a rule picks items up from it, person when items wait ' +
        'for a person there, absent otherwise, and `outcomes`: the statuses a person can ' +
        'send the item to from there, the last the main choice (move_item); ' +
        'and `roles`: which status new items start in (entry), where failed runs go ' +
        '(failure) and where finished items are (done); ' +
        'and `running`, the refs an agent is working on right now (`stopping`: of those, the ' +
        'ones told to stop and winding down), and `tasks`, per item ref ' +
        'that has tasks, how many are done out of how many, and `holdLabel`: an item with it ' +
        'among its labels is on hold, and no agent starts on it; and `paused`: while true the ' +
        'engine starts no agent on any item. ' +
        "With `assignee` set, the engine takes only that person's items; it does not narrow " +
        'what is listed. Everyone’s items are listed unless `people` or `unassigned` is given: ' +
        "then only those people's (ids as `assignee` holds them) and, with `unassigned`, the " +
        'ones nobody has. ' +
        'Items created a few seconds ago may not be listed yet when the tracker is Jira.',
      inputSchema: {
        people: z
          .array(z.string())
          .optional()
          .describe("Only these people's items, by the tracker's id for them"),
        unassigned: z.boolean().optional().describe('Also the items nobody is assigned to'),
      },
    },
    async ({ people, unassigned }) =>
      json(
        await listBoard(
          tracker,
          store,
          workflow,
          statuses.mapped('task'),
          rules,
          holdLabel,
          people === undefined && unassigned === undefined
            ? undefined
            : { people: people ?? [], unassigned: unassigned ?? false },
        ),
      ),
  )
  server.registerTool(
    'create_item',
    {
      description: `Create an item. It starts in the ${entry} status. Returns the created item.`,
      inputSchema: {
        title: z.string().describe('One line; must not be blank'),
        body: z.string().optional().describe('Plain text, may span lines'),
      },
    },
    async ({ title, body }) => json(await createItem(tracker, entry, { title, body: body ?? '' })),
  )
  server.registerTool(
    'move_item',
    {
      description:
        'Move an item to another status on the board. `from` is the status you last saw it in; ' +
        'if someone moved it since, the call fails and says where it is now, so read the board ' +
        'and decide again instead of retrying blindly. Moving an item into a status a rule ' +
        'watches starts an agent on it, which reads the notes left since its last run: to send ' +
        'work back, add_comment what to change first. Returns the moved item.',
      inputSchema: {
        ref: z.string().describe('The item ref, e.g. TSK-12'),
        from: z.string().describe(`Logical status the item is in now, e.g. ${entry}`),
        to: z.string().describe('Logical status to move it to; must be a board column'),
        ...(closings.sourced()
          ? {
              closing_comment: z
                .string()
                .optional()
                .describe(
                  `Moving to ${workflow.roles.done ?? 'done'} closes the item's issue: what to ` +
                    'leave on it as it closes, as the person wants it worded. Left out, it closes ' +
                    'without a word.',
                ),
            }
          : {}),
      },
    },
    async ({ closing_comment, ...input }) => {
      await closings.chooseClosing(input.ref, input.to, closing_comment)
      return json(await moveItem(tracker, workflow, input))
    },
  )
  server.registerTool(
    'rank_item',
    {
      description:
        'Put an item just before or just after another one, to order the cards in a column; ' +
        'give exactly one of `before` and `after`. An item moved to another status goes to the ' +
        'bottom of it on its own. Returns ok.',
      inputSchema: {
        ref: z.string().describe('The item ref to place'),
        before: z.string().optional().describe('The item ref it goes just before'),
        after: z.string().optional().describe('The item ref it goes just after'),
      },
    },
    async (input) => {
      await rankItem(tracker, input)
      return json({ ok: true })
    },
  )
  server.registerTool(
    'answer_item',
    {
      description:
        'Answer what a Run stopped on, and let its rule carry on: leaves your answer as a ' +
        'comment, then moves the item to the status the rule of that Run watches, where it ' +
        'picks the item up again. get_item says where as answerTo. Fails unless the last Run ' +
        'ended in needs_input, blocked_manual, failed or max_attempts and moved the item where ' +
        'it is; then add a comment and move it yourself. `from` is as in move_item. Returns the ' +
        'moved item.',
      inputSchema: {
        ref: z.string().describe('The item ref'),
        from: z.string().describe('Logical status the item is in now'),
        answer: z.string().describe('Markdown; must not be blank'),
      },
    },
    async (input) => json(await answerItem(tracker, store, { workflow, rules }, input)),
  )
  server.registerTool(
    'hold_item',
    {
      description:
        `Put an item on hold (the ${holdLabel} label): no agent starts on it until it is ` +
        'released, and an agent working on it now is told to wind down; it is ended if it ' +
        'has not after a grace period. The item stays in its status. Returns the item.',
      inputSchema: { ref: z.string().describe('The item ref') },
    },
    async ({ ref }) => json(await holdItem({ tracker, store }, holdLabel, ref)),
  )
  server.registerTool(
    'release_item',
    {
      description:
        'Take an item off hold. From the next round agents may start on it again: an item ' +
        'whose agent was stopped picks up where its rule starts. Returns the item.',
      inputSchema: { ref: z.string().describe('The item ref') },
    },
    async ({ ref }) => json(await releaseItem(tracker, holdLabel, ref)),
  )
  server.registerTool(
    'stop_run',
    {
      description:
        'Stop the agents working on an item right now, and put the item on hold so none starts ' +
        'again until you release it. Nothing on the item moves: its status and tasks stay as ' +
        'the agents left them. Given a task that a dispatch rule runs on its own, only that ' +
        "task's agent stops and the task becomes manual: you took it over; the item's other " +
        'tasks carry on. Fails when no agent is running on it. Returns the item or the task.',
      inputSchema: { ref: z.string().describe('The item ref, or a task ref') },
    },
    async ({ ref }) => json(await stopRun({ tracker, store }, holdLabel, ref)),
  )
  server.registerTool(
    'clear_done',
    {
      description:
        'Clear the done column: the items in it now are left off the board (list_board counts ' +
        'them as cleared) and stay in the tracker. With show true, every cleared item comes back ' +
        'instead. Returns how many are cleared.',
      inputSchema: {
        show: z.boolean().optional().describe('Bring every cleared item back (default false)'),
      },
    },
    async ({ show }) =>
      json(await clearDone({ tracker, store }, flow.current().workflow, actor, show === true)),
  )
  server.registerTool(
    'pause_engine',
    {
      description:
        'Pause the engine: no agent starts on any item until resume_engine. Agents working ' +
        'now finish on their own, unless kill is true: then each is stopped at once, its item ' +
        'stays where it is and carries on after resuming. Returns the runs it stopped.',
      inputSchema: {
        kill: z.boolean().optional().describe('Also stop every agent working now (default false)'),
      },
    },
    async ({ kill }) => json({ stopped: await pauseEngine(store, kill === true) }),
  )
  server.registerTool(
    'resume_engine',
    {
      description:
        'Resume a paused engine: from the next round agents start on items again, including ' +
        'those whose agent was stopped by pausing.',
    },
    async () => {
      await resumeEngine(store)
      return json({ ok: true })
    },
  )
  server.registerTool(
    'get_item',
    {
      description:
        'Read one item: its fields (body is markdown), its comments oldest first, its ' +
        'attachments, its tasks oldest first (status, origin, and blockedBy: the tasks each ' +
        'waits for), and its runs newest first (each agent run on it: rule, attempt, outcome). ' +
        "What a person can conclude in the item's status is that column's `outcomes` in " +
        'list_board. ' +
        '`version` is what update_item needs. In the body, ![x](attachment:<id>) ' +
        'is an attachment of this item; [[embed:<label>|...]] is tracker content markdown ' +
        'cannot express (a Jira mention, table...): keep the token as is to keep that content.',
      inputSchema: { ref: z.string().describe('The item ref, e.g. TSK-12') },
    },
    async ({ ref }) => json(await getItem(tracker, store, ref, rules)),
  )
  server.registerTool(
    'update_item',
    {
      description:
        "Change an item's title and/or body. Pass the version from get_item; if someone " +
        'changed the item since, the call fails and returns it as it is now, so merge and retry ' +
        'instead of overwriting their change. Returns the updated item.',
      inputSchema: {
        ref: z.string(),
        version: z.string().describe('The version get_item returned'),
        title: z.string().optional(),
        body: z.string().optional().describe('Markdown; a single newline is a line break'),
      },
    },
    async ({ ref, version, title, body }) =>
      json(
        await updateItem(tracker, {
          ref,
          expectedVersion: version,
          ...(title === undefined ? {} : { title }),
          ...(body === undefined ? {} : { body }),
        }),
      ),
  )
  server.registerTool(
    'list_people',
    {
      description:
        'Who items can be assigned to, as { id, name }. Empty when the tracker has no assignees.',
    },
    async () => json((await tracker.people?.()) ?? []),
  )
  server.registerTool(
    'assign_item',
    {
      description:
        'Assign an item to someone from list_people, or leave assignee out to unassign it. ' +
        'Fails when the tracker has no assignees. Returns the item.',
      inputSchema: {
        ref: z.string().describe('The item ref'),
        assignee: z.string().optional().describe('An id from list_people'),
      },
    },
    async ({ ref, assignee }) => json(await assignItem(tracker, ref, assignee)),
  )
  server.registerTool(
    'delete_item',
    {
      description:
        'Delete an item with all its tasks, comments and attachments. Cannot be undone. Fails ' +
        'while an agent works on it: stop_run first.',
      inputSchema: { ref: z.string().describe('The item ref') },
    },
    async ({ ref }) => {
      await deleteItem({ tracker, store }, ref)
      return json({ deleted: ref })
    },
  )
  server.registerTool(
    'get_task',
    {
      description:
        'Read one task: its fields (body is markdown, `parent` is its item), blockedBy (the ' +
        'tasks of the same item it waits for), and its comments oldest first. Comments by the ' +
        'engine say why the engine or an agent moved it. `runs` are the agent runs a dispatch ' +
        'rule started on it, newest first. `version` is what update_task needs.',
      inputSchema: { ref: z.string().describe('The task ref, e.g. TSK-13') },
    },
    async ({ ref }) => json(await getTask(tracker, store, ref)),
  )
  server.registerTool(
    'move_task',
    {
      description:
        'Move a task as a person: take it over (to-do or in-progress to manual), hand it back ' +
        '(manual to to-do), finish it by hand (manual to done), or undo a done (done to to-do ' +
        'or manual, only while no agent works on its item). Nothing else. Each move leaves a ' +
        'line in its comments. Taking over a task an agent is on stops it from being dispatched again, ' +
        'but the agent may still finish it. `from` is the status you last saw it in; if it moved ' +
        'since, the call fails and says where it is now. Returns the moved task.',
      inputSchema: {
        ref: z.string().describe('The task ref'),
        from: z.string().describe('Logical task status it is in now, e.g. manual'),
        to: z.string().describe('manual, to-do or done'),
      },
    },
    async (input) => json(await moveTask({ tracker, store }, input)),
  )
  server.registerTool(
    'update_task',
    {
      description:
        `Change a task's title and/or body, ${noAgent}. Pass the ` +
        'version from get_task; if someone changed the task since, the call fails and returns ' +
        'it as it is now. Returns the updated task.',
      inputSchema: {
        ref: z.string(),
        version: z.string().describe('The version get_task returned'),
        title: z.string().optional(),
        body: z.string().optional().describe('Markdown'),
      },
    },
    async ({ ref, version, title, body }) =>
      json(
        await updateTask(
          { tracker, store },
          {
            ref,
            expectedVersion: version,
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { body }),
          },
        ),
      ),
  )
  server.registerTool(
    'delete_task',
    {
      description:
        `Delete a task, ${noAgent}. Its comments go with it, and ` +
        'tasks that waited for it no longer do. Cannot be undone.',
      inputSchema: { ref: z.string() },
    },
    async ({ ref }) => {
      await deleteTask({ tracker, store }, ref)
      return json({ deleted: ref })
    },
  )
  server.registerTool(
    'add_comment',
    {
      description: 'Comment on an item or a task as the user. Markdown. Returns the comment.',
      inputSchema: { ref: z.string(), body: z.string() },
    },
    async ({ ref, body }) => json(await addComment(tracker, { ref, body })),
  )
  server.registerTool(
    'delete_comment',
    {
      description:
        "Delete a comment on an item or a task. Only the user's own notes can be deleted, never " +
        "an agent's or the engine's. Cannot be undone; leaves a line saying a comment was deleted.",
      inputSchema: { ref: z.string(), id: z.string().describe('The comment id') },
    },
    async ({ ref, id }) => {
      await deleteComment(tracker, { ref, id, by: actor.displayName })
      return json({ deleted: id })
    },
  )
  server.registerTool(
    'add_attachment',
    {
      description:
        'Attach a file to an item (10 MB at most). To show an image in the body, put ' +
        '![name](attachment:<returned id>) in it with update_item. Returns the attachment.',
      inputSchema: {
        ref: z.string(),
        filename: z.string(),
        mimeType: z.string().describe('e.g. image/png'),
        base64: z.string().describe('The file content, base64'),
      },
    },
    async ({ ref, filename, mimeType, base64 }) =>
      json(
        await addAttachment(tracker, ref, {
          filename,
          mimeType,
          data: new Uint8Array(Buffer.from(base64, 'base64')),
        }),
      ),
  )
  server.registerTool(
    'delete_attachment',
    {
      description:
        "Delete an item's attachment. Cannot be undone. Fails while the body still shows it: " +
        'take the ![...](attachment:<id>) out with update_item first.',
      inputSchema: { ref: z.string(), id: z.string().describe('The attachment id') },
    },
    async ({ ref, id }) => {
      await deleteAttachment(tracker, ref, id)
      return json({ deleted: id })
    },
  )
  server.registerTool(
    'get_attachment',
    {
      description: "Read an item's attachment. Images come back as images; other files as base64.",
      inputSchema: { ref: z.string(), id: z.string() },
    },
    async ({ ref, id }) => {
      const { attachment, data } = await tracker.readAttachment(ref, id)
      const base64 = Buffer.from(data).toString('base64')
      return attachment.mimeType.startsWith('image/')
        ? { content: [{ type: 'image', data: base64, mimeType: attachment.mimeType }] }
        : {
            content: [
              { type: 'text', text: JSON.stringify(attachment) },
              {
                type: 'resource',
                resource: {
                  uri: `attachment:${attachment.id}`,
                  mimeType: attachment.mimeType,
                  blob: base64,
                },
              },
            ],
          }
    },
  )
  server.registerTool(
    'list_approvals',
    {
      description:
        'List the calls agents are waiting on a person for: which run and item, the tool and ' +
        'what it would run. Each waits until answered with approve_permission or ' +
        'deny_permission, or until its run ends.',
    },
    async () => json(approvals.pending()),
  )
  server.registerTool(
    'approve_permission',
    {
      description:
        'Let an agent make the call it is waiting on, from list_approvals; it carries on from ' +
        'there. always: also add it to the agent so it is not asked again (admin only). Only ' +
        'approve what the user said to approve.',
      inputSchema: {
        id: z.string().describe('The request id from list_approvals'),
        always: z.boolean().optional(),
      },
    },
    async ({ id, always }) =>
      json(await approvals.answer(actor, id, always === true ? 'allow-always' : 'allow')),
  )
  server.registerTool(
    'deny_permission',
    {
      description:
        'Refuse an agent the call it is waiting on, from list_approvals. It is told not to try ' +
        'another way and to ask on the item instead.',
      inputSchema: { id: z.string().describe('The request id from list_approvals') },
    },
    async ({ id }) => json(await approvals.answer(actor, id, 'deny')),
  )
  return server
}
