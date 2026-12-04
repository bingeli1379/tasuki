import { describe, expect, it, vi } from 'vite-plus/test'
import type { WorkUnit } from '../domain/work-unit'
import { EditConflict } from './edit-conflict'
import { Forbidden } from './forbidden'
import { InvalidInput } from './invalid-input'
import { NotFound } from './not-found'
import { RunConflict } from './run-conflict'
import { SettingsConflict } from './settings-conflict'
import { StatusConflict } from './status-conflict'

const unit: WorkUnit = {
  ref: 'TSK-1',
  kind: 'item',
  title: 't',
  body: '',
  status: 'done',
  labels: [],
  version: '1',
}

// With the module registry emptied, the same files load again as new modules: the copy of core
// a plugin beside the config brings along.
async function otherCopy() {
  vi.resetModules()
  return {
    NotFound: (await import('./not-found')).NotFound,
    StatusConflict: (await import('./status-conflict')).StatusConflict,
    EditConflict: (await import('./edit-conflict')).EditConflict,
    SettingsConflict: (await import('./settings-conflict')).SettingsConflict,
    RunConflict: (await import('./run-conflict')).RunConflict,
    Forbidden: (await import('./forbidden')).Forbidden,
    InvalidInput: (await import('./invalid-input')).InvalidInput,
  }
}

describe('core errors across copies of core (D146)', () => {
  it('are their class to another copy of core', async () => {
    const other = await otherCopy()
    expect(other.NotFound).not.toBe(NotFound)
    expect(new other.NotFound('x')).toBeInstanceOf(NotFound)
    expect(new other.StatusConflict('to-do', unit)).toBeInstanceOf(StatusConflict)
    expect(new other.EditConflict(unit)).toBeInstanceOf(EditConflict)
    expect(new other.SettingsConflict('x')).toBeInstanceOf(SettingsConflict)
    expect(new other.RunConflict('x')).toBeInstanceOf(RunConflict)
    expect(new other.Forbidden('x')).toBeInstanceOf(Forbidden)
    expect(new other.InvalidInput('x')).toBeInstanceOf(InvalidInput)
  })

  it('are not each other, nor a plain error of the same name', async () => {
    const other = await otherCopy()
    expect(new other.NotFound('x')).not.toBeInstanceOf(InvalidInput)
    expect(new NotFound('x')).not.toBeInstanceOf(other.Forbidden)
    expect(Object.assign(new Error('x'), { name: 'NotFound' })).not.toBeInstanceOf(NotFound)
  })

  it('keep the message, the cause and what they carry', () => {
    const cause = new Error('under')
    const e = new NotFound('gone', { cause })
    expect([e.message, e.cause, e.name, e instanceof Error]).toEqual([
      'gone',
      cause,
      'NotFound',
      true,
    ])
    expect(new StatusConflict('to-do', unit).current).toBe(unit)
  })
})
