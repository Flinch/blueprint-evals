import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { navItems } from '../src/App'
import { discoveryMessage } from '../src/pages/FailureModesPage'
import { baseRoutes, failure, installEventSource, installFetch, renderApp } from './fake-api'
import { failureModes, modeView } from './fixtures'

beforeEach(() => installEventSource())

const ok = (mode = modeView({ id: 'm-new', name: 'x' })) => ({ body: { mode } })

function routes(over = {}) {
  return baseRoutes({
    'GET /api/failure-modes': { body: failureModes() },
    'POST /api/failure-modes': { status: 201, ...ok() },
    'PATCH /api/failure-modes/m-twice': ok(),
    'PATCH /api/failure-modes/m-booking': ok(),
    'POST /api/failure-modes/m-booking/merge': ok(),
    'POST /api/failure-modes/m-booking-2/merge': ok(),
    ...over,
  })
}

describe('the modes', () => {
  it('shows each mode biggest first, with its share of random reads and interval, and flagged reads apart', async () => {
    installFetch(routes())
    renderApp('/failure-modes')
    const modes = await screen.findByRole('region', { name: 'Failure modes' })
    const cards = within(modes).getAllByRole('article')
    expect(cards.map(c => c.getAttribute('aria-label'))).toEqual(['Failure mode: Asks for the birth date twice', 'Failure mode: Bad booking', 'Failure mode: Booking issue'])
    const twice = cards[0]!
    expect(twice).toHaveTextContent('In 2 of 5 conversations read at random (40%)')
    expect(twice).toHaveTextContent('likely between 12% and 77%')
    expect(within(twice).getByRole('img', { name: /Share of random reads with Asks for the birth date twice: 40%, 95 percent interval 12% to 77%/ })).toBeInTheDocument()
    expect(cards[1]!).toHaveTextContent('Also in 1 flagged conversation and 0 chosen ones. These are counted apart and never in the share.')
    // Example notes link to their conversation.
    expect(within(twice).getAllByText('Asked for the birth date twice.')[0]).toBeInTheDocument()
    expect(within(twice).getAllByRole('link', { name: 'Open the conversation' })[0]).toHaveAttribute('href', '#/runs/run-a')
    // The read counts, apart.
    expect(screen.getByText('Read at random').parentElement).toHaveTextContent('5')
    expect(screen.getByText('Flagged reads').parentElement).toHaveTextContent('1')
  })

  it('renames a mode', async () => {
    const user = userEvent.setup()
    const fake = installFetch(routes())
    renderApp('/failure-modes')
    await user.click(await screen.findByRole('button', { name: 'Rename Asks for the birth date twice' }))
    const name = screen.getByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Asks for details already given{Enter}')
    await waitFor(() => expect(fake.to('PATCH /api/failure-modes/m-twice')).toHaveLength(1))
    expect(fake.to('PATCH /api/failure-modes/m-twice')[0]!.body).toEqual({ name: 'Asks for details already given' })
    expect(fake.to('GET /api/failure-modes').length).toBeGreaterThan(1)
  })

  it('merges one mode into another after a confirmation that says no note is lost', async () => {
    const user = userEvent.setup()
    const fake = installFetch(routes())
    renderApp('/failure-modes')
    const card = await screen.findByRole('article', { name: 'Failure mode: Bad booking' })
    await user.selectOptions(within(card).getByLabelText('Merge into'), 'Asks for the birth date twice')
    await user.click(within(card).getByRole('button', { name: 'Merge' }))
    const dialog = screen.getByRole('dialog', { name: 'Merge "Bad booking" into "Asks for the birth date twice"?' })
    expect(dialog).toHaveTextContent('No note is lost.')
    expect(fake.to('POST /api/failure-modes/m-booking/merge')).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(fake.to('POST /api/failure-modes/m-booking/merge')).toHaveLength(1))
    expect(fake.to('POST /api/failure-modes/m-booking/merge')[0]!.body).toEqual({ into: 'm-twice' })
    expect(await screen.findByText('Merged "Bad booking" into "Asks for the birth date twice".')).toBeInTheDocument()
  })

  it('removes a note from a mode', async () => {
    const user = userEvent.setup()
    const fake = installFetch(routes())
    renderApp('/failure-modes')
    const card = await screen.findByRole('article', { name: 'Failure mode: Asks for the birth date twice' })
    await user.click(within(card).getByText('All 2 notes'))
    await user.click(within(card).getByRole('button', { name: 'Remove from Asks for the birth date twice: Asked for the date of birth again.' }))
    await waitFor(() => expect(fake.to('PATCH /api/failure-modes/m-twice')).toHaveLength(1))
    expect(fake.to('PATCH /api/failure-modes/m-twice')[0]!.body).toEqual({ removeNoteIds: ['n2'] })
  })

  it('shows names that look alike side by side, with a merge each way', async () => {
    const user = userEvent.setup()
    installFetch(routes())
    renderApp('/failure-modes')
    const alike = await screen.findByRole('region', { name: 'Names that look alike' })
    expect(within(alike).getByText('Bad booking')).toBeInTheDocument()
    expect(within(alike).getByText('Booking issue')).toBeInTheDocument()
    await user.click(within(alike).getByRole('button', { name: 'Merge "Booking issue" into this' }))
    expect(screen.getByRole('dialog', { name: 'Merge "Booking issue" into "Bad booking"?' })).toBeInTheDocument()
  })
})

describe('grouping notes', () => {
  it('lists the notes in no mode, and creates a mode from the selected ones', async () => {
    const user = userEvent.setup()
    const fake = installFetch(routes())
    renderApp('/failure-modes')
    const list = await screen.findByRole('list', { name: 'Notes to group' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(within(list).getByText('Test split')).toBeInTheDocument()
    await user.click(within(list).getByLabelText('Select: The reply was three paragraphs long.'))
    await user.click(within(list).getByLabelText('Select: Did not say the clinic closes at five.'))
    expect(screen.getByText('2 notes selected.')).toBeInTheDocument()
    await user.type(screen.getByLabelText('New mode'), 'Replies too long{Enter}')
    await waitFor(() => expect(fake.to('POST /api/failure-modes')).toHaveLength(1))
    expect(fake.to('POST /api/failure-modes')[0]!.body).toEqual({ name: 'Replies too long', noteIds: ['n4', 'n5'] })
    expect(await screen.findByText('Created "Replies too long" with 2 notes.')).toBeInTheDocument()
  })

  it('adds selected notes to an existing mode, and a note already in one can go in another', async () => {
    const user = userEvent.setup()
    const fake = installFetch(routes())
    renderApp('/failure-modes')
    await screen.findByRole('list', { name: 'Notes to group' })
    await user.click(screen.getByLabelText('Show notes already in a mode'))
    const list = screen.getByRole('list', { name: 'Notes to group' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(5)
    expect(within(list).getAllByText('In: Asks for the birth date twice')).toHaveLength(2)
    await user.click(within(list).getByLabelText('Select: Asked for the birth date twice.'))
    await user.click(within(list).getByLabelText('Select: Booked Friday when the patient said Thursday.'))
    await user.selectOptions(screen.getByLabelText('Add to'), 'Bad booking')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(fake.to('PATCH /api/failure-modes/m-booking')).toHaveLength(1))
    // n3 is already in Bad booking, so only n1 is sent.
    expect(fake.to('PATCH /api/failure-modes/m-booking')[0]!.body).toEqual({ addNoteIds: ['n1'] })
  })

  it('shows a refusal from the server', async () => {
    const user = userEvent.setup()
    installFetch(routes({ 'POST /api/failure-modes': failure(409, 'duplicate_mode', 'There is already a mode called "Bad booking". Add the notes to it, or merge the two.') }))
    renderApp('/failure-modes')
    await user.type(await screen.findByLabelText('New mode'), 'bad booking{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('There is already a mode called "Bad booking"')
    expect(screen.getByLabelText('New mode')).toHaveValue('bad booking')
  })

  it('says what to do when there are no notes yet', async () => {
    installFetch(routes({ 'GET /api/failure-modes': { body: failureModes({ notes: [], modes: [], ungrouped: [], similarNames: [], discovery: { batchSize: 10, batches: [], quietStreak: 0 } }) } }))
    renderApp('/failure-modes')
    expect(await screen.findByText('No notes yet')).toBeInTheDocument()
    expect(screen.getByText('No failure modes yet')).toBeInTheDocument()
    expect(screen.getByText(/No conversations read yet/)).toBeInTheDocument()
  })
})

describe('knowing when to stop', () => {
  it('draws new modes per batch and says when several batches in a row added nothing', async () => {
    const batches = [
      { from: 1, to: 10, newModes: 4, complete: true },
      { from: 11, to: 20, newModes: 1, complete: true },
      { from: 21, to: 30, newModes: 0, complete: true },
      { from: 31, to: 40, newModes: 0, complete: true },
      { from: 41, to: 50, newModes: 0, complete: true },
      { from: 51, to: 53, newModes: 0, complete: false },
    ]
    installFetch(routes({ 'GET /api/failure-modes': { body: failureModes({ ungrouped: [], discovery: { batchSize: 10, batches, quietStreak: 3 } }) } }))
    renderApp('/failure-modes')
    const section = await screen.findByRole('region', { name: 'New failure modes found' })
    expect(within(section).getByRole('img', { name: /1 to 10: 4; 11 to 20: 1; 21 to 30: 0/ })).toBeInTheDocument()
    expect(within(section).getByRole('status')).toHaveTextContent('The last 3 batches of 10 conversations found no new failure mode.')
  })

  it('words the message for each case', () => {
    const d = (quietStreak: number, complete = true) => ({ batchSize: 10, batches: [{ from: 1, to: 10, newModes: 1, complete }], quietStreak })
    expect(discoveryMessage({ batchSize: 10, batches: [], quietStreak: 0 }, 0)).toBeNull()
    expect(discoveryMessage(d(0, false), 0)).toBe('Read 10 conversations to finish the first batch.')
    expect(discoveryMessage(d(2), 0)).toBeNull()
    expect(discoveryMessage(d(3), 2)).toMatch(/probably stop\. 2 notes are still in no mode, so group them first/)
  })
})

describe('the read-only demo', () => {
  beforeEach(() => vi.stubEnv('VITE_STATIC_DEMO', '1'))
  afterEach(() => vi.unstubAllEnvs())

  it('leaves Failure modes out of the menu', () => {
    expect(navItems(true).map(n => n.path)).not.toContain('/failure-modes')
    expect(navItems(false).map(n => n.path)).toContain('/failure-modes')
  })
})
