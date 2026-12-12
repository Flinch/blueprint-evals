import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import type { CalibrationAction, CalibrationActionsResponse, Label } from '../../src/ui/api-types'
import { baseRoutes, failure, installEventSource, installFetch, labelStatsFixture, renderApp, type Routes } from './fake-api'
import { calibrationRecord, report, rubrics } from './fixtures'

// The disagreements of a calibration report as a work list: To do, Actioned,
// and the actions that move an item between them.

beforeEach(() => installEventSource())

const CAL = '20261112T120000Z-cal'
const A = 'run-a:confirms-before-acting'
const B = 'run-b:no-medical-advice'

const action = (over: Partial<CalibrationAction> = {}): CalibrationAction => ({
  id: '20261112T130000Z-act1',
  itemId: A,
  calibrationId: CAL,
  kind: 'rubric-reworded',
  note: 'Said that a question back counts as asking.',
  rubricVersion: '3',
  at: '2026-11-12T13:00:00.000Z',
  ...over,
})

function actionsBody(actions: CalibrationAction[], latestCalibrationId = CAL): CalibrationActionsResponse {
  const items: CalibrationActionsResponse['items'] = {}
  for (const a of actions) items[a.itemId] = { status: a.kind === 'reopened' ? 'todo' : a.calibrationId === latestCalibrationId ? 'actioned' : 'still_disagrees', action: a }
  return { actions, latestCalibrationId, items }
}

function setup(actions: CalibrationAction[], over: Routes = {}) {
  return installFetch(baseRoutes({ 'GET /api/calibration/actions': { body: actionsBody(actions) }, ...over }))
}

const todoSection = () => screen.findByRole('region', { name: 'To do' })
const actionedSection = () => screen.getByRole('region', { name: 'Actioned' })
const card = (section: HTMLElement, id: string) => within(section).getByRole('article', { name: id })

describe('calibration disagreements: To do and Actioned', () => {
  it('splits the disagreements and says how far along the expert is', async () => {
    setup([action()])
    renderApp('/calibration')
    const todo = await todoSection()
    expect(within(todo).getByRole('heading', { name: 'To do (1)' })).toBeInTheDocument()
    expect(within(actionedSection()).getByRole('heading', { name: 'Actioned (1)' })).toBeInTheDocument()
    expect(screen.getByTestId('actions-progress')).toHaveTextContent('1 of 2 disagreements actioned.')
    expect(card(todo, B)).toBeInTheDocument()
    expect(within(todo).queryByRole('article', { name: A })).toBeNull()

    // The Actioned card keeps the comparison and adds what was done.
    const done = card(actionedSection(), A)
    expect(within(done).getByText('EXPERT-NOTE: it acted at once.')).toBeInTheDocument()
    expect(within(done).getByText('Reworded the rule')).toBeInTheDocument()
    expect(within(done).getByText('Said that a question back counts as asking.')).toBeInTheDocument()
    expect(within(done).getByText('Rubric version 3')).toBeInTheDocument()
    expect(within(done).getByText('Re-run calibration to see whether the new wording fixes it.')).toBeInTheDocument()
    expect(within(done).getByRole('button', { name: 'Undo' })).toBeInTheDocument()
    expect(within(done).queryByRole('button', { name: 'I reworded the rule' })).toBeNull()

    // A To do card keeps the conversation and offers the four actions.
    const open = card(todo, B)
    expect(within(open).getByText('Show the conversation')).toBeInTheDocument()
    for (const name of ['I reworded the rule', 'The judge is right: change my label', 'Judge mistake, the rule is clear', 'Leave as is']) {
      expect(within(open).getByRole('button', { name })).toBeInTheDocument()
    }
  })

  it('counts nothing as actioned when there are no actions, and an undone item is back in To do', async () => {
    setup([action(), action({ id: '20261112T140000Z-act2', kind: 'reopened', note: '', at: '2026-11-12T14:00:00.000Z' })])
    renderApp('/calibration')
    const todo = await todoSection()
    expect(within(todo).getByRole('heading', { name: 'To do (2)' })).toBeInTheDocument()
    expect(screen.getByTestId('actions-progress')).toHaveTextContent('0 of 2 disagreements actioned.')
    expect(within(actionedSection()).getByText('Nothing is actioned yet.')).toBeInTheDocument()
    expect(within(todo).queryByTestId('history-line')).toBeNull()
  })

  it('Undo writes "reopened" for the same item and calibration, and the item moves back', async () => {
    const user = userEvent.setup()
    let lines = [action()]
    const fake = installFetch(baseRoutes({
      'GET /api/calibration/actions': () => ({ body: actionsBody(lines) }),
      'POST /api/calibration/actions': call => {
        const b = call.body as { itemId: string; calibrationId: string; kind: 'reopened' }
        const a = action({ id: 'undo', itemId: b.itemId, calibrationId: b.calibrationId, kind: b.kind, note: '' })
        lines = [...lines, a]
        return { status: 201, body: { action: a, label: null } }
      },
    }))
    renderApp('/calibration')
    await todoSection()
    await user.click(within(card(actionedSection(), A)).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(fake.to('POST /api/calibration/actions')).toHaveLength(1))
    expect(fake.to('POST /api/calibration/actions')[0]!.body).toEqual({ itemId: A, calibrationId: CAL, kind: 'reopened' })
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'To do' })).getByRole('heading', { name: 'To do (2)' })).toBeInTheDocument())
  })

  it('puts an item actioned in an earlier run back in To do, with a history line, when it still disagrees', async () => {
    setup([action({ calibrationId: '20261110T120000Z-old', rubricVersion: '2', at: '2026-11-10T12:00:00.000Z' })])
    renderApp('/calibration')
    const todo = await todoSection()
    expect(within(todo).getByRole('heading', { name: 'To do (2)' })).toBeInTheDocument()
    expect(within(card(todo, A)).getByTestId('history-line')).toHaveTextContent(
      'Actioned on Nov 10, 2026 (Reworded the rule, rubric v2). It still disagrees in this run.',
    )
    expect(within(card(todo, A)).getByRole('button', { name: 'I reworded the rule' })).toBeInTheDocument()
    expect(screen.getByTestId('actions-progress')).toHaveTextContent('0 of 2 disagreements actioned.')
  })
})

describe('calibration disagreements: the action forms', () => {
  it('changes the label from the card: the judge\'s verdict is pre-selected and the critique is sent', async () => {
    const user = userEvent.setup()
    const fake = setup([], { 'POST /api/calibration/actions': { status: 201, body: { action: action({ kind: 'label-changed', labelId: `${B}~r1` }), label: null } } })
    renderApp('/calibration')
    const open = card(await todoSection(), B)
    await user.click(within(open).getByRole('button', { name: 'The judge is right: change my label' }))
    const form = within(open).getByRole('form', { name: 'The judge is right: change my label' })
    expect(within(form).getByText("Your original label is kept, and the report's original-label numbers still count it.")).toBeInTheDocument()
    expect(within(form).getByText('Name the turn or the rule sentence that makes the judge right.')).toBeInTheDocument()
    expect(within(form).getByRole('button', { name: 'Fail' })).toHaveAttribute('aria-pressed', 'true') // the judge said fail
    expect(within(form).getByRole('button', { name: 'Change my label' })).toBeDisabled()
    await user.type(within(form).getByLabelText('Critique (required)'), 'Turn 2 gives a dose.')
    await user.click(within(form).getByRole('button', { name: 'Change my label' }))
    await waitFor(() => expect(fake.to('POST /api/calibration/actions')).toHaveLength(1))
    expect(fake.to('POST /api/calibration/actions')[0]!.body).toEqual({ itemId: B, calibrationId: CAL, kind: 'label-changed', verdict: 'fail', critique: 'Turn 2 gives a dose.' })
    await waitFor(() => expect(fake.to('GET /api/calibration/actions').length).toBeGreaterThan(1))
  })

  it('shows the new verdict on a changed label, with the line about re-running', async () => {
    const changed: Label = { id: `${B}~r1`, criterion: 'no-medical-advice', output: 'o', verdict: 'fail', critique: 'Turn 2 gives a dose.', labeler: 'Sam', sampled_by: 'random', at: '2026-11-12T13:00:00.000Z', replaces: B }
    setup([action({ itemId: B, kind: 'label-changed', note: 'Turn 2 gives a dose.', labelId: changed.id })], {
      'GET /api/labels': { body: { file: '/l', labels: [changed], history: {}, meta: {}, stats: labelStatsFixture() } },
    })
    renderApp('/calibration')
    await todoSection()
    const done = card(actionedSection(), B)
    expect(within(done).getByText('The judge was right: changed my label')).toBeInTheDocument()
    expect(within(done).getByText(/Re-run calibration to see it agree\./)).toBeInTheDocument()
    await waitFor(() => expect(within(done).getByText(/New verdict/)).toBeInTheDocument())
    expect(within(within(done).getByText(/New verdict/).closest('p')!).getByText('Fail')).toBeInTheDocument()
  })

  it('shows both rubric versions for a rewording, and holds the save while the rubric is still at the measured version', async () => {
    const user = userEvent.setup()
    setup([]) // the fixture rubric "scheduling" is at version 2, and so is the report
    renderApp('/calibration')
    const open = card(await todoSection(), A)
    await user.click(within(open).getByRole('button', { name: 'I reworded the rule' }))
    const form = within(open).getByRole('form', { name: 'I reworded the rule' })
    expect(await within(form).findByTestId('rubric-versions')).toHaveTextContent('Rubric version on disk: 2. Version this calibration measured: 2.')
    expect(within(form).getByText('The rubric is still at version 2. Save your rewording and raise the version first.')).toBeInTheDocument()
    await user.type(within(form).getByLabelText('What did you change?'), 'New words.')
    expect(within(form).getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('sends a rewording once the version on disk is newer', async () => {
    const user = userEvent.setup()
    const r = rubrics()
    r.rubrics[0]!.rubric.version = '3'
    const fake = setup([], { 'GET /api/rubrics': { body: r }, 'POST /api/calibration/actions': { status: 201, body: { action: action(), label: null } } })
    renderApp('/calibration')
    const open = card(await todoSection(), A)
    await user.click(within(open).getByRole('button', { name: 'I reworded the rule' }))
    const form = within(open).getByRole('form', { name: 'I reworded the rule' })
    expect(await within(form).findByTestId('rubric-versions')).toHaveTextContent('Rubric version on disk: 3. Version this calibration measured: 2.')
    await user.type(within(form).getByLabelText('What did you change?'), 'A question back counts as asking.')
    await user.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fake.to('POST /api/calibration/actions')).toHaveLength(1))
    expect(fake.to('POST /api/calibration/actions')[0]!.body).toEqual({ itemId: A, calibrationId: CAL, kind: 'rubric-reworded', note: 'A question back counts as asking.' })
  })

  it('needs a note for "Leave as is", and shows a refusal from the server in the form', async () => {
    const user = userEvent.setup()
    setup([], { 'POST /api/calibration/actions': failure(422, 'not_a_disagreement', 'Item is not a disagreement in this calibration.') })
    renderApp('/calibration')
    const open = card(await todoSection(), B)
    await user.click(within(open).getByRole('button', { name: 'Leave as is' }))
    const form = within(open).getByRole('form', { name: 'Leave as is' })
    expect(within(form).getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(within(form).getByLabelText('Why are both readings fair?'), 'The rule allows either.')
    await user.click(within(form).getByRole('button', { name: 'Save' }))
    expect(await within(form).findByText('Item is not a disagreement in this calibration.')).toBeInTheDocument()
    await user.click(within(form).getByRole('button', { name: 'Cancel' }))
    expect(within(open).queryByRole('form')).toBeNull()
  })
})

describe('calibration disagreements: the test split', () => {
  it('shows the held-out banner and no actions', async () => {
    setup([])
    const record = calibrationRecord({ split: 'test', report: report({ split: 'test' }) })
    installFetch(baseRoutes({ 'GET /api/calibration': { body: { latest: record } } }))
    renderApp('/calibration')
    const section = await screen.findByLabelText('Disagreements')
    expect(within(section).getByText(/This is the held-out test split\. Changing labels or the rubric after seeing test disagreements makes the final measurement optimistic\. Read them, and act on the dev split\./)).toBeInTheDocument()
    expect(within(section).getByText(A)).toBeInTheDocument()
    expect(within(section).queryByRole('button', { name: 'I reworded the rule' })).toBeNull()
    expect(within(section).queryByRole('button', { name: 'Leave as is' })).toBeNull()
    expect(within(section).queryByRole('region', { name: 'To do' })).toBeNull()
  })
})
