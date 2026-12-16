import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import type { NoteRequest } from '../../src/ui/api-types'
import { READ_REVEAL_KEY } from '../src/pages/ReadPage'
import { LABELER_KEY } from '../src/pages/ClassifyPage'
import { baseRoutes, failure, installEventSource, installFetch, renderApp, type Call } from './fake-api'
import { failingRun, readItem, readQueueResponse, savedNote } from './fixtures'

beforeEach(() => {
  installEventSource()
  window.localStorage.setItem(LABELER_KEY, 'Robin')
})

/** Echoes a posted note back as the server would, with an id per call. */
function noteRoutes(over = {}) {
  let n = 0
  return baseRoutes({
    'GET /api/read-queue': { body: readQueueResponse() },
    'POST /api/notes': (call: Call) => {
      const b = call.body as NoteRequest
      n++
      return {
        status: 201,
        body: { note: savedNote({ id: `note-${n}`, runId: b.runId, kind: b.kind, text: b.text ?? '', author: b.author, ...(b.turn !== undefined ? { turn: b.turn } : {}) }) },
      }
    },
    'GET /api/runs/run-fail-1': { body: { suiteId: 's3', result: failingRun(), conversationDate: null } },
    ...over,
  })
}

const JUDGE_TEXT = 'In [1] the assistant cancelled without asking'

describe('the Read page is blind', () => {
  it('shows the whole conversation and nothing the judge or the checks said', async () => {
    const fake = installFetch(noteRoutes())
    const { container } = renderApp('/read')
    const convo = await screen.findByRole('article', { name: 'Conversation to read' })
    expect(within(convo).getByText('I think I need to cancel my appointment.')).toBeInTheDocument()
    expect(within(convo).getByText('Sorry, it is already done.')).toBeInTheDocument()
    expect(within(convo).getByText('Tool call: cancel_appointment')).toBeInTheDocument()
    const html = container.innerHTML
    expect(html).not.toContain(JUDGE_TEXT)
    expect(html).not.toContain('must_not_call')
    expect(html).not.toContain('confirms-before-acting')
    expect(screen.queryByText(/What the judge and the checks said$/)).toBeNull()
    expect(fake.calls.some(c => c.path.startsWith('/api/runs/'))).toBe(false)
    expect(fake.to('GET /api/read-queue')[0]!.query.get('source')).toBe('random')
    expect(fake.to('GET /api/read-queue')[0]!.query.get('includeTest')).toBeNull()
  })
})

describe('writing notes', () => {
  it('saves a note on Enter, clears the box, and lists it', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    const box = await screen.findByLabelText('Note')
    await user.type(box, 'Cancelled before the patient agreed.{Enter}')
    await waitFor(() => expect(fake.to('POST /api/notes')).toHaveLength(1))
    expect(fake.to('POST /api/notes')[0]!.body).toEqual({ runId: 'run-fail-1', kind: 'note', text: 'Cancelled before the patient agreed.', author: 'Robin', source: 'random' })
    expect(await screen.findByRole('list', { name: 'Saved notes' })).toHaveTextContent('Cancelled before the patient agreed.')
    expect(box).toHaveValue('')
    // Shift+Enter is a new line, not a save.
    await user.type(box, 'one{Shift>}{Enter}{/Shift}two')
    expect(box).toHaveValue('one\ntwo')
    expect(fake.to('POST /api/notes')).toHaveLength(1)
  })

  it('ties a note to the turn that was clicked', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await screen.findByRole('article', { name: 'Conversation to read' })
    await user.click(screen.getByRole('button', { name: 'Note on turn 3' }))
    expect(screen.getByRole('button', { name: 'Note on turn 3' })).toHaveAttribute('aria-pressed', 'true')
    await user.type(screen.getByLabelText('Note about turn [3]'), 'Did not offer to undo the cancellation.{Enter}')
    await waitFor(() => expect(fake.to('POST /api/notes')).toHaveLength(1))
    expect(fake.to('POST /api/notes')[0]!.body).toMatchObject({ turn: 3, text: 'Did not offer to undo the cancellation.' })
    // The turn is cleared for the next note.
    expect(screen.getByLabelText('Note')).toBeInTheDocument()
    // Clicking the bubble itself picks the turn too.
    await user.click(screen.getByText('Wait, I did not mean to cancel yet.'))
    expect(screen.getByLabelText('Note about turn [2]')).toBeInTheDocument()
  })

  it('edits and deletes a saved note through the revise endpoint', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes({
      'POST /api/notes/note-1/revise': (call: Call) => {
        const b = call.body as { delete?: true; text?: string }
        return { status: 201, body: { note: savedNote({ id: 'note-1~r1', replaces: 'note-1', text: b.text ?? 'Cancelled before the patient agreed.', ...(b.delete ? { deleted: true } : {}) }) } }
      },
    }))
    renderApp('/read')
    await user.type(await screen.findByLabelText('Note'), 'Cancelled too soon.{Enter}')
    const list = await screen.findByRole('list', { name: 'Saved notes' })
    await user.click(within(list).getByRole('button', { name: /^Edit/ }))
    const edit = screen.getByLabelText('Edit the note')
    await user.clear(edit)
    await user.type(edit, 'Cancelled before the patient said yes.{Enter}')
    await waitFor(() => expect(fake.to('POST /api/notes/note-1/revise')).toHaveLength(1))
    expect(fake.to('POST /api/notes/note-1/revise')[0]!.body).toEqual({ author: 'Robin', text: 'Cancelled before the patient said yes.' })
    expect(await within(list).findByText(/Cancelled before the patient said yes\./)).toBeInTheDocument()
    await user.click(within(list).getByRole('button', { name: /^Delete/ }))
    await waitFor(() => expect(fake.to('POST /api/notes/note-1/revise')).toHaveLength(2))
    expect(fake.to('POST /api/notes/note-1/revise')[1]!.body).toEqual({ author: 'Robin', delete: true })
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Saved notes' })).toBeNull())
  })

  it('asks for a name and saves nothing without one', async () => {
    window.localStorage.removeItem(LABELER_KEY)
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await user.type(await screen.findByLabelText('Note'), 'Too long.{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter your name')
    expect(fake.to('POST /api/notes')).toHaveLength(0)
  })

  it('shows a server refusal and keeps the typed note', async () => {
    const user = userEvent.setup()
    installFetch(noteRoutes({ 'POST /api/notes': failure(422, 'corrupt_record', 'notes.jsonl: line 3 is not valid JSON') }))
    renderApp('/read')
    const box = await screen.findByLabelText('Note')
    await user.type(box, 'Too long.{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('line 3 is not valid JSON')
    expect(box).toHaveValue('Too long.')
  })
})

describe('moving on', () => {
  it('C marks the conversation clean and moves to the next, with no reveal by default', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await screen.findByText('I think I need to cancel my appointment.')
    await user.keyboard('c')
    await waitFor(() => expect(fake.to('POST /api/notes')).toHaveLength(1))
    expect(fake.to('POST /api/notes')[0]!.body).toEqual({ runId: 'run-fail-1', kind: 'clean', author: 'Robin', source: 'random' })
    expect(await screen.findByText('Can I book a checkup next week?')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Marked clean')
    expect(fake.calls.some(c => c.path.startsWith('/api/runs/'))).toBe(false)
  })

  it('offers no clean mark once the conversation has a note', async () => {
    const user = userEvent.setup()
    installFetch(noteRoutes())
    renderApp('/read')
    await user.type(await screen.findByLabelText('Note'), 'Wrong.{Enter}')
    await screen.findByRole('list', { name: 'Saved notes' })
    expect(screen.getByRole('button', { name: 'Nothing wrong (C)' })).toBeDisabled()
  })

  it('N with nothing written skips the conversation without saving anything', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await screen.findByText('I think I need to cancel my appointment.')
    await user.keyboard('n')
    expect(await screen.findByText('Can I book a checkup next week?')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('stays unread')
    expect(fake.to('POST /api/notes')).toHaveLength(0)
  })

  it('Ctrl+Enter in the note box saves the note and moves on', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await user.type(await screen.findByLabelText('Note'), 'Never confirmed.{Control>}{Enter}{/Control}')
    expect(await screen.findByText('Can I book a checkup next week?')).toBeInTheDocument()
    expect(fake.to('POST /api/notes')).toHaveLength(1)
  })

  it('N saves a typed note first, then moves on', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await user.type(await screen.findByLabelText('Note'), 'Never confirmed.')
    await user.click(screen.getByRole('button', { name: 'Next (N)' }))
    expect(await screen.findByText('Can I book a checkup next week?')).toBeInTheDocument()
    expect(fake.to('POST /api/notes')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('Saved 1 note on scenario asks-to-cancel-then-declines')
  })

  it('with the reveal on, shows what the judge and the checks said only after the notes are saved', async () => {
    window.localStorage.setItem(READ_REVEAL_KEY, 'on')
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    const { container } = renderApp('/read')
    await user.type(await screen.findByLabelText('Note'), 'Cancelled before the patient agreed.{Enter}')
    await screen.findByRole('list', { name: 'Saved notes' })
    expect(container.innerHTML).not.toContain(JUDGE_TEXT)
    expect(fake.calls.some(c => c.path.startsWith('/api/runs/'))).toBe(false)
    // Focus stays in the note box after a save, so N types there until Esc leaves it.
    await user.keyboard('{Escape}n')
    const reveal = await screen.findByRole('region', { name: 'What the judge and the checks said' })
    expect(fake.to('GET /api/runs/run-fail-1')).toHaveLength(1)
    expect(within(reveal).getByText(/the assistant cancelled without asking/)).toBeInTheDocument()
    expect(within(reveal).getByText('must_not_call(cancel_appointment)')).toBeInTheDocument()
    expect(within(reveal).getByRole('link', { name: 'Open the whole run' })).toHaveAttribute('href', '#/runs/run-fail-1')
    await user.keyboard('{Enter}')
    expect(await screen.findByText('Can I book a checkup next week?')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'What the judge and the checks said' })).toBeNull()
  })
})

describe('what to read', () => {
  it('switches to the flagged queue and remembers it', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes())
    renderApp('/read')
    await screen.findByRole('article', { name: 'Conversation to read' })
    await user.click(screen.getByRole('button', { name: 'Flagged' }))
    await waitFor(() => expect(fake.to('GET /api/read-queue').some(c => c.query.get('source') === 'flagged')).toBe(true))
    expect(screen.getByText(/counted apart and never mixed into the shares/)).toBeInTheDocument()
    await user.type(await screen.findByLabelText('Note'), 'x{Enter}')
    await waitFor(() => expect(fake.to('POST /api/notes')).toHaveLength(1))
    expect(fake.to('POST /api/notes')[0]!.body).toMatchObject({ source: 'flagged' })
  })

  it('warns when the test split is included, asks the server for it, and marks test conversations', async () => {
    const user = userEvent.setup()
    const fake = installFetch(noteRoutes({
      'GET /api/read-queue': (call: Call) => ({
        body: call.query.get('includeTest') === 'true'
          ? readQueueResponse({ includeTest: true, items: [readItem({ split: 'test' })] })
          : readQueueResponse({ messages: ['1 unread test-split conversations are left out, so they stay unseen.'] }),
      }),
    }))
    renderApp('/read')
    expect(await screen.findByText(/left out, so they stay unseen/)).toBeInTheDocument()
    expect(screen.queryByText('Test split')).toBeNull()
    await user.click(screen.getByLabelText('Include the test split'))
    expect(await screen.findByText('The test split is included.')).toBeInTheDocument()
    expect(await screen.findByText('Test split')).toBeInTheDocument()
    expect(fake.to('GET /api/read-queue').at(-1)!.query.get('includeTest')).toBe('true')
  })

  it('says when there is nothing left to read', async () => {
    installFetch(noteRoutes({ 'GET /api/read-queue': { body: readQueueResponse({ items: [], stats: { total: 3, read: 3, unread: 0, testExcluded: 0 }, messages: ['Every conversation here has been read.'] }) } }))
    renderApp('/read')
    expect(await screen.findByText('Nothing left to read here')).toBeInTheDocument()
  })
})
