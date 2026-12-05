import type { OptionChoice, OptionsForm } from '@tasuki/core'
import { createFetch } from './client'

interface JiraType {
  id: string
  name: string
  subtask: boolean
  hierarchyLevel?: number
}

function filled(options: unknown, key: string): string {
  const v = (options as Record<string, unknown> | undefined)?.[key]
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`fill in ${key} first`)
  return v.trim()
}

// Every Jira value the engine needs is an id, looked up here so nobody copies them out of
// Jira by hand (D50).
async function lookUp(options: unknown): Promise<Record<string, OptionChoice[]>> {
  const project = filled(options, 'project').toUpperCase()
  const get = createFetch({
    baseUrl: filled(options, 'baseUrl').replace(/\/+$/, ''),
    email: filled(options, 'email'),
    apiToken: filled(options, 'apiToken'),
  })
  const types = (
    (await (await get(`/project/${encodeURIComponent(project)}`)).json()) as {
      issueTypes: JiraType[]
    }
  ).issueTypes
  const links = (
    (await (await get('/issueLinkType')).json()) as {
      issueLinkTypes: { id: string; name: string }[]
    }
  ).issueLinkTypes
  const choice = (t: { id: string; name: string }): OptionChoice => ({
    value: t.id,
    label: `${t.name} (${t.id})`,
  })
  const people = (
    (await (
      await get(`/user/assignable/search?project=${encodeURIComponent(project)}&maxResults=1000`)
    ).json()) as { accountId: string; displayName: string; accountType: string }[]
  ).filter((u) => u.accountType === 'atlassian')
  // Paragraph fields: rich text, as Description is, so they read back the same way (D153).
  const paragraphs = (
    (await (await get('/field')).json()) as {
      id: string
      name: string
      schema?: { custom?: string }
    }[]
  ).filter((f) => f.schema?.custom === 'com.atlassian.jira.plugin.system.customfieldtypes:textarea')
  // A site that has Blocks means it; only one that renamed it picks among the rest (D129).
  const blocks = links.filter((l) => l.name === 'Blocks')
  return {
    // Epics sit above the standard level and are not where work items go.
    'issueTypes.items': types
      .filter((t) => !t.subtask && (t.hierarchyLevel ?? 0) === 0)
      .map(choice),
    'issueTypes.task': types.filter((t) => t.subtask).map(choice),
    dependencyLinkType: (blocks.length > 0 ? blocks : links).map(choice),
    assignee: people.map((u) => ({ value: u.accountId, label: u.displayName })),
    paragraphFields: paragraphs.map(choice),
  }
}

export const JIRA_FORM: OptionsForm = {
  fields: [
    {
      key: 'baseUrl',
      label: 'Jira URL',
      type: 'text',
      required: true,
      placeholder: 'https://<site>.atlassian.net',
    },
    { key: 'email', label: 'Email', type: 'text', required: true },
    { key: 'apiToken', label: 'API token', type: 'secret', required: true },
    { key: 'project', label: 'Project key', type: 'text', required: true, placeholder: 'KAN' },
    {
      key: 'issueTypes.items',
      label: 'Issue types for items',
      type: 'select',
      multiple: true,
      required: true,
      description: 'New items are made as the first one.',
    },
    {
      key: 'issueTypes.task',
      label: 'Sub-task type for new tasks',
      type: 'select',
      required: true,
      description: 'Every sub-task of an item is one of its tasks, whatever its type.',
    },
    {
      key: 'dependencyLinkType',
      label: 'Link type that means blocks',
      type: 'select',
      required: true,
    },
    {
      key: 'assignee',
      label: 'Only items assigned to',
      type: 'select',
      narrows: true,
      placeholder: "Everyone's items",
      description:
        'The engine takes only their items. Whose cards the board shows is picked on the board.',
    },
    {
      key: 'paragraphFields',
      label: 'More text fields to read',
      type: 'select',
      multiple: true,
      description: 'Shown under the description and handed to agents with it. Edited in Jira only.',
    },
  ],
  choices: lookUp,
}
