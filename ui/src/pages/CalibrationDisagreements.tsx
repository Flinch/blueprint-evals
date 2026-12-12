import { useState, type ReactNode } from 'react'
import type { CalibrationAction, CalibrationActionKind, CalibrationActionRequest, CalibrationActionsResponse, CalibrationRecord } from '../../../src/ui/api-types'
import { ApiFailure, api, describeError } from '../api/client'
import { useAsync } from '../api/useAsync'
import { Banner, ErrorState, Loading, StatusBadge, VerdictBadge } from '../components/ui'
import { isStaticDemo } from '../lib/demo'
import { day, fullDate, plural } from '../lib/format'
import { readStored } from '../lib/storage'
import { criterionHref, runHref } from '../lib/router'
import { LABELER_KEY, type HumanVerdict } from './ClassifyPage'
import { TurnView } from './RunDetailPage'

// The disagreements of a calibration report, split into what is still to do and
// what the expert has actioned. Each action is one line in
// .evals/calibration/actions.jsonl (POST /api/calibration/actions), keyed by
// item id, so an item actioned in an earlier run comes back to To do when it
// still disagrees. On the held-out test split nothing is offered.

type Disagreement = CalibrationRecord['report']['disagreements'][number]

/** Said on a test-split report. The server refuses any action there with the same words. */
export const HELD_OUT_MESSAGE =
  'This is the held-out test split. Changing labels or the rubric after seeing test disagreements makes the final measurement optimistic. Read them, and act on the dev split.'

/** How each kind of action reads on an Actioned card and in a history line. */
export const ACTION_LABELS: Record<CalibrationActionKind, string> = {
  'rubric-reworded': 'Reworded the rule',
  'label-changed': 'The judge was right: changed my label',
  'judge-mistake': 'The judge was wrong and the rule is clear',
  accepted: 'Both readings are fair: leave it',
  reopened: 'Reopened',
}

type ActionKind = Exclude<CalibrationActionKind, 'reopened'>

/** The four buttons on a To do card, in order. */
const ACTION_BUTTONS: { kind: ActionKind; label: string }[] = [
  { kind: 'rubric-reworded', label: 'I reworded the rule' },
  { kind: 'label-changed', label: 'The judge is right: change my label' },
  { kind: 'judge-mistake', label: 'Judge mistake, the rule is clear' },
  { kind: 'accepted', label: 'Leave as is' },
]

// ------------------------------------------------------------ placement

export type Placement = { section: 'todo'; previous?: CalibrationAction } | { section: 'actioned'; action: CalibrationAction }

/**
 * Where a disagreement of `record` goes. An item whose latest action was taken
 * on this report is Actioned. One actioned on an earlier report still disagrees
 * here, so it is back in To do with that action as history. Reopened and
 * untouched items are To do.
 */
export function placeDisagreement(itemId: string, record: CalibrationRecord, items: CalibrationActionsResponse['items']): Placement {
  const action = items[itemId]?.action
  if (!action || action.kind === 'reopened') return { section: 'todo' }
  if (action.calibrationId === record.calibrationId) return { section: 'actioned', action }
  return { section: 'todo', previous: action }
}

// ------------------------------------------------------- the conversation

/** The saved run a measured item came from: item ids are `<runId>:<criterion>`. Null when the id has no run part. */
export function runIdOfItem(itemId: string): string | null {
  const i = itemId.lastIndexOf(':')
  return i > 0 ? itemId.slice(0, i) : null
}

/** The whole conversation behind a disagreement, loaded only when opened, so the expert can recall why they labelled it. */
function ItemConversation({ runId }: { runId: string }) {
  const run = useAsync(() => api.run(runId), [runId])
  if (run.loading && !run.data) return <Loading label="Loading the conversation" />
  if (run.error && !run.data) {
    return run.error instanceof ApiFailure && run.error.status === 404
      ? <div className="small muted">This label was not made from a saved run, so there is no conversation to show.</div>
      : <ErrorState error={run.error} onRetry={run.reload} title="Could not load the conversation" />
  }
  if (!run.data) return null
  const { trace } = run.data.result
  return (
    <>
      {run.data.conversationDate ? <p className="date-line" style={{ marginBottom: '0.8rem' }}>The conversation took place on {run.data.conversationDate}.</p> : null}
      <div className="transcript" aria-label="Transcript">
        {trace.turns.map(t => <TurnView key={t.index} turn={t} />)}
      </div>
    </>
  )
}

/** Mounts the conversation the first time the disclosure opens, so a long list of disagreements does not load every run up front. */
function ConversationDisclosure({ runId }: { runId: string }) {
  const [opened, setOpened] = useState(false)
  return (
    <details className="disclosure" style={{ marginTop: '0.6rem' }} onToggle={e => { if ((e.currentTarget as HTMLDetailsElement).open) setOpened(true) }}>
      <summary>Show the conversation</summary>
      <div className="disclosure-body">
        {opened ? <ItemConversation runId={runId} /> : null}
        <a className="small" href={runHref(runId)}>Open the full run, with every grader</a>
      </div>
    </details>
  )
}

// ------------------------------------------------------------------ cards

/** Expert against judge, the link to the criterion and the conversation: what every card shows. */
function DisagreementCard({ d, record, children }: { d: Disagreement; record: CalibrationRecord; children?: ReactNode }) {
  const runId = runIdOfItem(d.id)
  return (
    <article className="card-sm" aria-label={d.id}>
      <div className="row" style={{ marginBottom: '0.6rem' }}>
        <span className="verdict-name">{d.id}</span>
        <span className="badge badge-tag">{d.criterion}</span>
        <span className="small">Expert <StatusBadge status={d.expert} /></span>
        <span className="small">Judge <StatusBadge status={d.judge} /></span>
        {d.expert === 'fail' && d.judge === 'pass' ? <span className="badge badge-critical">Judge passed a failure</span> : null}
        <a className="small" href={criterionHref(d.criterion, record.rubricId)} style={{ marginLeft: 'auto' }}>{isStaticDemo() ? 'View this criterion' : 'View or edit this criterion'}</a>
      </div>
      <div className="compare">
        <div className="crit-box"><h4>Expert critique</h4>{d.expertCritique}</div>
        <div className="crit-box"><h4>Judge critique</h4>{d.judgeCritique ?? <span className="muted">The judge gave no critique.</span>}</div>
      </div>
      {runId ? <ConversationDisclosure runId={runId} /> : null}
      {children}
    </article>
  )
}

const rubricV = (v: string | null) => (v === null ? '' : `, rubric v${v}`)

/** An earlier run's action on an item that still disagrees in this one. */
export function historyLine(a: CalibrationAction): string {
  return `Actioned on ${day(a.at)} (${ACTION_LABELS[a.kind]}${rubricV(a.rubricVersion)}). It still disagrees in this run.`
}

function ActionedDetails({ action, labelVerdict, onUndo, readOnly }: { action: CalibrationAction; labelVerdict?: HumanVerdict; onUndo?(): Promise<void>; readOnly: boolean }) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const undo = async () => {
    if (!onUndo || busy) return
    setBusy(true)
    setProblem(null)
    try {
      await onUndo()
    } catch (e) {
      setBusy(false)
      setProblem(describeError(e))
    }
  }
  return (
    <div className="stack-sm" style={{ marginTop: '0.8rem', borderTop: '1px solid var(--border)', paddingTop: '0.8rem' }} data-testid="action-details">
      <div className="row">
        <span className="badge badge-accent">{ACTION_LABELS[action.kind]}</span>
        <span className="small muted">{fullDate(action.at)}</span>
        <span className="small muted">{action.rubricVersion === null ? 'Rubric version unknown' : `Rubric version ${action.rubricVersion}`}</span>
        {readOnly ? null : (
          <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={undo} disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null}
            Undo
          </button>
        )}
      </div>
      {action.kind === 'label-changed' ? (
        <p className="small">
          {labelVerdict ? <>New verdict: <VerdictBadge verdict={labelVerdict} />. </> : null}
          Re-run calibration to see it agree.
        </p>
      ) : null}
      {action.kind === 'rubric-reworded' ? <p className="small">Re-run calibration to see whether the new wording fixes it.</p> : null}
      <div className="crit-box"><h4>{action.kind === 'label-changed' ? 'New critique' : 'Note'}</h4>{action.note}</div>
      {problem ? <Banner kind="danger" role="alert">{problem}</Banner> : null}
    </div>
  )
}

// ------------------------------------------------------------------ forms

/** The rubric's version on disk and the one the report measured. A rewording must have raised it. */
function RubricVersions({ record, onDisk, loading }: { record: CalibrationRecord; onDisk: string | null; loading: boolean }) {
  if (loading) return <p className="small muted">Reading the rubric version on disk.</p>
  return (
    <>
      <p className="small" data-testid="rubric-versions">
        Rubric version on disk: {onDisk ?? 'unknown'}. Version this calibration measured: {record.rubricVersion}.
      </p>
      {onDisk === record.rubricVersion ? (
        <p className="small form-error">The rubric is still at version {onDisk}. Save your rewording and raise the version first.</p>
      ) : null}
    </>
  )
}

function ActionForm({ kind, d, record, onDone, onCancel }: { kind: ActionKind; d: Disagreement; record: CalibrationRecord; onDone(): void; onCancel(): void }) {
  const [text, setText] = useState('')
  const [verdict, setVerdict] = useState<HumanVerdict>(d.judge)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const id = `action-${kind}-${d.id}`
  const fieldLabel =
    kind === 'rubric-reworded' ? 'What did you change?' : kind === 'label-changed' ? 'Critique (required)' : kind === 'judge-mistake' ? 'What did the judge miss?' : 'Why are both readings fair?'
  // Read when the form opens, so an edit saved in another tab is seen. Only a rewording needs it.
  const rubrics = useAsync(() => (kind === 'rubric-reworded' ? api.rubrics() : Promise.resolve(null)), [kind])
  const matching = rubrics.data?.rubrics.filter(r => r.rubric.id === record.rubricId) ?? []
  const versionOnDisk = matching.length === 1 ? matching[0]!.rubric.version : null
  const notRaised = kind === 'rubric-reworded' && versionOnDisk === record.rubricVersion
  const valid = text.trim() !== '' && !notRaised

  const save = async () => {
    if (!valid || saving) return
    setSaving(true)
    setProblem(null)
    const labeler = readStored(LABELER_KEY)?.trim()
    const body: CalibrationActionRequest =
      kind === 'label-changed'
        ? { itemId: d.id, calibrationId: record.calibrationId, kind, verdict, critique: text.trim(), ...(labeler ? { labeler } : {}) }
        : { itemId: d.id, calibrationId: record.calibrationId, kind, note: text.trim() }
    try {
      await api.postCalibrationAction(body)
      onDone()
    } catch (e) {
      setSaving(false)
      setProblem(describeError(e))
    }
  }

  return (
    <form
      className="stack-sm"
      style={{ marginTop: '0.8rem', borderTop: '1px solid var(--border)', paddingTop: '0.8rem' }}
      aria-label={ACTION_BUTTONS.find(b => b.kind === kind)!.label}
      onSubmit={e => {
        e.preventDefault()
        void save()
      }}
      noValidate
    >
      {kind === 'rubric-reworded' ? <RubricVersions record={record} onDisk={versionOnDisk} loading={rubrics.loading && !rubrics.data} /> : null}
      {kind === 'label-changed' ? (
        <>
          <p className="small muted">Your original label is kept, and the report's original-label numbers still count it.</p>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <div className="form-label" id={`${id}-verdict`}>Your new verdict</div>
            <div className="verdict-toggle" role="group" aria-labelledby={`${id}-verdict`}>
              <button type="button" className="btn btn-success" aria-pressed={verdict === 'pass'} onClick={() => setVerdict('pass')}>Pass</button>
              <button type="button" className="btn btn-danger btn-fail" aria-pressed={verdict === 'fail'} onClick={() => setVerdict('fail')}>Fail</button>
              <button type="button" className="btn btn-ghost" aria-pressed={verdict === 'not_applicable'} onClick={() => setVerdict('not_applicable')}>Doesn't apply</button>
            </div>
          </div>
        </>
      ) : null}
      <div className="form-group" style={{ marginBottom: 0 }}>
        <label className="form-label" htmlFor={id}>{fieldLabel}</label>
        <textarea id={id} className="form-textarea" autoFocus value={text} maxLength={20_000} aria-required="true" onChange={e => setText(e.target.value)} />
        {kind === 'label-changed' ? <div className="form-hint">Name the turn or the rule sentence that makes the judge right.</div> : null}
      </div>
      {problem ? <Banner kind="danger" role="alert">{problem}</Banner> : null}
      <div className="row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={!valid || saving}>
          {saving ? <span className="spinner" aria-hidden="true" /> : null}
          {kind === 'label-changed' ? 'Change my label' : 'Save'}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={saving}>Cancel</button>
      </div>
    </form>
  )
}

function TodoActions({ d, record, onDone }: { d: Disagreement; record: CalibrationRecord; onDone(): void }) {
  const [open, setOpen] = useState<ActionKind | null>(null)
  return (
    <>
      <div className="row" style={{ marginTop: '0.8rem' }} role="group" aria-label="Actions">
        {ACTION_BUTTONS.map(b => (
          <button key={b.kind} type="button" className="btn btn-ghost btn-sm" aria-pressed={open === b.kind} onClick={() => setOpen(o => (o === b.kind ? null : b.kind))}>
            {b.label}
          </button>
        ))}
      </div>
      {open ? <ActionForm key={open} kind={open} d={d} record={record} onDone={onDone} onCancel={() => setOpen(null)} /> : null}
    </>
  )
}

// ---------------------------------------------------------------- section

function List({ items, empty }: { items: ReactNode[]; empty: string }) {
  return items.length === 0 ? <div className="card-sm muted">{empty}</div> : <div className="stack">{items}</div>
}

export function DisagreementsSection({ record }: { record: CalibrationRecord }) {
  const r = record.report
  const readOnly = isStaticDemo()
  const heldOut = record.split === 'test' || r.split === 'test'
  const actions = useAsync(async () => {
    try {
      return await api.calibrationActions()
    } catch (e) {
      // A demo snapshot made before actions existed has no file for them: nothing was actioned.
      if (readOnly && e instanceof ApiFailure && e.status === 404) return { actions: [], latestCalibrationId: null, items: {} } satisfies CalibrationActionsResponse
      throw e
    }
  }, [record.calibrationId])
  // The new labels' verdicts, for "New verdict" on a changed label. Only read when a label was changed.
  const labels = useAsync(
    () => (actions.data && Object.values(actions.data.items).some(s => s.action.kind === 'label-changed') ? api.labels() : Promise.resolve(null)),
    [actions.data],
  )

  const header = (title: string, note?: string) => (
    <div className="section-header" style={{ marginTop: '0.5rem' }}>
      <h3 className="section-title">{title}</h3>
      {note ? <span className="section-note">{note}</span> : null}
    </div>
  )

  if (r.disagreements.length === 0) {
    return (
      <section aria-label="Disagreements">
        {header('Disagreements (0)')}
        <div className="card-sm muted">The judge agreed with the expert on every measured label.</div>
      </section>
    )
  }

  if (heldOut) {
    return (
      <section aria-label="Disagreements">
        {header(`Disagreements (${r.disagreements.length})`, 'Expert critique on the left, judge critique on the right.')}
        <div style={{ marginBottom: '1rem' }}><Banner kind="warning" role="status">{HELD_OUT_MESSAGE}</Banner></div>
        <div className="stack">{r.disagreements.map(d => <DisagreementCard key={d.id} d={d} record={record} />)}</div>
      </section>
    )
  }

  if (actions.loading && !actions.data) {
    // Labelled only once loaded, so nothing reads a half-built list.
    return (
      <section aria-busy="true">
        {header(`Disagreements (${r.disagreements.length})`)}
        <Loading label="Loading what was done about each disagreement" />
      </section>
    )
  }
  if (actions.error && !actions.data) {
    return (
      <section aria-label="Disagreements">
        {header(`Disagreements (${r.disagreements.length})`)}
        <ErrorState error={actions.error} onRetry={actions.reload} title="Could not load what was done about each disagreement" />
      </section>
    )
  }

  const items = actions.data?.items ?? {}
  const placed = r.disagreements.map(d => ({ d, place: placeDisagreement(d.id, record, items) }))
  const todo = placed.filter(p => p.place.section === 'todo')
  const done = placed.filter(p => p.place.section === 'actioned')
  const verdictOf = (labelId: string | undefined): HumanVerdict | undefined => {
    if (!labels.data || labelId === undefined) return undefined
    // The change may have been changed again since, so the superseded versions are searched too.
    return [...labels.data.labels, ...Object.values(labels.data.history).flat()].find(l => l.id === labelId)?.verdict
  }
  const refresh = () => actions.reload()
  const undo = async (a: CalibrationAction) => {
    await api.postCalibrationAction({ itemId: a.itemId, calibrationId: a.calibrationId, kind: 'reopened' })
    refresh()
  }
  const share = done.length / r.disagreements.length

  return (
    <section aria-label="Disagreements">
      {header(`Disagreements (${r.disagreements.length})`, 'Expert critique on the left, judge critique on the right.')}
      <div className="card-sm stack-sm">
        <p className="small" data-testid="actions-progress">{done.length} of {plural(r.disagreements.length, 'disagreement')} actioned.</p>
        <div className="progress-track" aria-hidden="true"><div className="progress-fill" style={{ width: `${Math.round(share * 100)}%` }} /></div>
        {readOnly ? null : (
          <p className="small muted">Record what you did about each one. Actioned items move to their own list, so you can see what is left.</p>
        )}
      </div>

      <section aria-label="To do" style={{ marginTop: '1rem' }}>
        {header(`To do (${todo.length})`)}
        <List
          empty="Every disagreement in this report is actioned."
          items={todo.map(({ d, place }) => (
            <DisagreementCard key={d.id} d={d} record={record}>
              {place.section === 'todo' && place.previous ? <p className="small" style={{ marginTop: '0.8rem' }} data-testid="history-line">{historyLine(place.previous)}</p> : null}
              {readOnly ? null : <TodoActions d={d} record={record} onDone={refresh} />}
            </DisagreementCard>
          ))}
        />
      </section>

      <section aria-label="Actioned" style={{ marginTop: '1rem' }}>
        {header(`Actioned (${done.length})`)}
        <List
          empty="Nothing is actioned yet."
          items={done.map(({ d, place }) => {
            const action = (place as Extract<Placement, { section: 'actioned' }>).action
            return (
              <DisagreementCard key={d.id} d={d} record={record}>
                <ActionedDetails action={action} labelVerdict={verdictOf(action.labelId)} readOnly={readOnly} onUndo={() => undo(action)} />
              </DisagreementCard>
            )
          })}
        />
      </section>
    </section>
  )
}
