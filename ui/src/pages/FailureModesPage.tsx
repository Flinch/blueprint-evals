import { useMemo, useState } from 'react'
import type { Discovery, FailureModesResponse, FailureModeView, NoteEntry } from '../../../src/ui/api-types'
import { api, describeError } from '../api/client'
import { useAsync } from '../api/useAsync'
import { IntervalBar } from '../components/charts'
import { Banner, ConfirmDialog, EmptyState, ErrorState, Loading, Tile } from '../components/ui'
import { isStaticDemo } from '../lib/demo'
import { percent, plural } from '../lib/format'
import { href, runHref } from '../lib/router'

// Error analysis, step 2: group the notes from the Read page into named
// failure modes, and see which is biggest. See docs/design/0004-error-analysis.md.
//
// A mode's share is the conversations it appears in out of those read at
// random, with a 95 percent interval. Flagged and chosen reads are shown apart
// and never enter a share. Nothing here calls a model: grouping is by hand.

/** Complete batches in a row with no new mode before the page says reading can stop. */
export const QUIET_BATCHES = 3
const EXAMPLES = 3

const SAMPLING_WORD: Record<NoteEntry['sampledBy'], string> = { random: 'Random', flagged: 'Flagged', chosen: 'Chosen' }

export function ModesOffInDemo() {
  return (
    <div className="card">
      <div className="empty-state">
        <h3>Failure modes are off in this demo</h3>
        <p>Failure modes are built from notes written on the Read page, which saves to the evals server. This read-only demo has no server, so it has no notes to group.</p>
        <a className="btn btn-primary" href={href('/findings')}>See the findings</a>
      </div>
    </div>
  )
}

/** What the discovery chart says under it. Null when there is nothing to say yet. */
export function discoveryMessage(d: Discovery, ungrouped: number): string | null {
  if (d.batches.length === 0) return null
  if (!d.batches.some(b => b.complete)) return `Read ${d.batchSize} conversations to finish the first batch.`
  if (d.quietStreak < QUIET_BATCHES) return null
  const tail = ungrouped > 0 ? ` ${plural(ungrouped, 'note is', 'notes are')} still in no mode, so group them first: they may hold a new one.` : ''
  return `The last ${d.quietStreak} batches of ${d.batchSize} conversations found no new failure mode. Reading more is unlikely to find new ones, so you can probably stop.${tail}`
}

/** New modes per batch of conversations read, as bars, oldest batch on the left. */
export function DiscoveryChart({ discovery, ungrouped }: { discovery: Discovery; ungrouped: number }) {
  const { batches, batchSize } = discovery
  const message = discoveryMessage(discovery, ungrouped)
  if (batches.length === 0) return <p className="small muted">No conversations read yet. Notes and clean marks from the Read page fill this in.</p>
  const W = 720
  const H = 180
  const pad = { left: 34, right: 10, top: 12, bottom: 30 }
  const max = Math.max(1, ...batches.map(b => b.newModes))
  const step = (W - pad.left - pad.right) / batches.length
  const barW = Math.min(48, step * 0.7)
  const y = (v: number) => pad.top + (1 - v / max) * (H - pad.top - pad.bottom)
  const summary = `New failure modes per ${batchSize} conversations read: ${batches.map(b => `${b.from} to ${b.to}: ${b.newModes}`).join('; ')}.`
  return (
    <div className="stack-sm">
      <div className="chart-wrap">
        <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} preserveAspectRatio="xMidYMid meet">
          {[0, max].map(v => (
            <g key={v}>
              <line className="grid" x1={pad.left} x2={W - pad.right} y1={y(v)} y2={y(v)} />
              <text x={pad.left - 6} y={y(v) + 3} textAnchor="end">{v}</text>
            </g>
          ))}
          {batches.map((b, i) => {
            const x = pad.left + i * step + (step - barW) / 2
            return (
              <g key={b.from}>
                <rect className={`bar-new${b.complete ? '' : ' partial'}`} x={x} y={y(b.newModes)} width={barW} height={Math.max(0, y(0) - y(b.newModes))} />
                <text x={x + barW / 2} y={H - pad.bottom + 14} textAnchor="middle">{b.from}-{b.to}</text>
              </g>
            )
          })}
        </svg>
      </div>
      <p className="small muted">Each bar is a batch of {batchSize} conversations, in the order they were read. Its height is how many modes were first seen in it. A faded bar is a batch still being read.</p>
      {message ? <Banner kind={discovery.quietStreak >= QUIET_BATCHES ? 'success' : 'info'} role="status">{message}</Banner> : null}
    </div>
  )
}

function NoteLine({ note }: { note: NoteEntry }) {
  return (
    <>
      <span className="note-text">{note.text}</span>
      <span className="row small muted" style={{ gap: '0.5rem', marginTop: '0.2rem' }}>
        <span>{note.scenarioId}</span>
        {note.turn !== undefined ? <span>turn [{note.turn}]</span> : null}
        <span className="badge badge-tag">{SAMPLING_WORD[note.sampledBy]}</span>
        {note.split === 'test' ? <span className="badge badge-warning">Test split</span> : null}
        <a href={runHref(note.runId)}>Open the conversation</a>
      </span>
    </>
  )
}

function ModeCard({ mode, notes, others, busy, onEdit, onRemove, onMerge }: {
  mode: FailureModeView
  notes: Map<string, NoteEntry>
  others: FailureModeView[]
  busy: boolean
  onEdit(patch: { name?: string; description?: string }): Promise<boolean>
  onRemove(noteId: string): void
  onMerge(intoId: string): void
}) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(mode.name)
  const [description, setDescription] = useState(mode.description)
  const [into, setInto] = useState('')
  const live = mode.liveNoteIds.map(id => notes.get(id)).filter((n): n is NoteEntry => n !== undefined)
  const { random, flagged, chosen } = mode.conversations
  const save = async () => {
    const patch = { ...(name.trim() !== mode.name ? { name: name.trim() } : {}), ...(description.trim() !== mode.description ? { description: description.trim() } : {}) }
    if (Object.keys(patch).length === 0) return setEditing(false)
    if (await onEdit(patch)) setEditing(false)
  }

  return (
    <article className="card-sm stack-sm" aria-label={`Failure mode: ${mode.name}`}>
      {editing ? (
        <div className="stack-sm">
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor={`name-${mode.id}`}>Name</label>
            <input
              id={`name-${mode.id}`}
              className="form-input"
              autoFocus
              value={name}
              maxLength={200}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void save()
                } else if (e.key === 'Escape') setEditing(false)
              }}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor={`desc-${mode.id}`}>Description</label>
            <textarea id={`desc-${mode.id}`} className="form-textarea note-input" value={description} maxLength={5000} onChange={e => setDescription(e.target.value)} />
          </div>
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || name.trim() === ''} onClick={() => void save()}>Save</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setName(mode.name); setDescription(mode.description); setEditing(false) }}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          <div className="row-between" style={{ alignItems: 'flex-start' }}>
            <h3 className="sub-title" style={{ margin: 0 }}>{mode.name}</h3>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditing(true)} aria-label={`Rename ${mode.name}`}>Rename</button>
          </div>
          {mode.description ? <p className="small">{mode.description}</p> : null}
        </>
      )}

      <div aria-label="Share of random reads">
        {mode.share.of === 0 ? (
          <p className="small muted">No conversations read at random yet, so there is no share.</p>
        ) : (
          <>
            <p className="small">
              In <strong>{random} of {plural(mode.share.of, 'conversation')}</strong> read at random ({percent(mode.share.rate)}).
              {mode.share.interval ? ` The true share is likely between ${percent(mode.share.interval[0])} and ${percent(mode.share.interval[1])}.` : ''}
            </p>
            <IntervalBar rate={mode.share.rate} interval={mode.share.interval} label={`Share of random reads with ${mode.name}`} />
          </>
        )}
      </div>
      <p className="small muted">
        Also in {plural(flagged, 'flagged conversation')} and {plural(chosen, 'chosen one')}. These are counted apart and never in the share.
      </p>
      {mode.testNotes > 0 ? (
        <p className="small"><span className="badge badge-warning">Test split</span> {plural(mode.testNotes, 'note is', 'notes are')} on test conversations. They count here, and cannot become worked examples.</p>
      ) : null}

      {live.length === 0 ? (
        <p className="small muted">No notes in this mode. Select notes on the left and add them.</p>
      ) : (
        <div className="stack-sm">
          <div className="review-label">Example notes</div>
          <ul className="note-list">
            {live.slice(0, EXAMPLES).map(n => <li key={n.noteId} className="note-row"><NoteLine note={n} /></li>)}
          </ul>
          <details className="disclosure">
            <summary>All {plural(live.length, 'note')}</summary>
            <ul className="note-list disclosure-body">
              {live.map(n => (
                <li key={n.noteId} className="note-row row-between" style={{ alignItems: 'flex-start' }}>
                  <div><NoteLine note={n} /></div>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onRemove(n.noteId)} aria-label={`Remove from ${mode.name}: ${n.text}`}>Remove</button>
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}

      {others.length > 0 ? (
        <div className="row">
          <label className="small muted" htmlFor={`merge-${mode.id}`}>Merge into</label>
          <select id={`merge-${mode.id}`} className="form-select" style={{ width: 'auto', minWidth: 160 }} value={into} disabled={busy} onChange={e => setInto(e.target.value)}>
            <option value="">Choose a mode</option>
            {others.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy || into === ''} onClick={() => onMerge(into)}>Merge</button>
        </div>
      ) : null}
    </article>
  )
}

export function FailureModesPage() {
  if (isStaticDemo()) return <ModesOffInDemo />
  return <Modes />
}

function Modes() {
  const data = useAsync(() => api.failureModes(), [])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [showAll, setShowAll] = useState(false)
  const [target, setTarget] = useState('')
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [merging, setMerging] = useState<{ from: FailureModeView; into: FailureModeView } | null>(null)

  const d: FailureModesResponse | null = data.data
  const notes = useMemo(() => new Map((d?.notes ?? []).map(n => [n.noteId, n])), [d])
  const modesOf = useMemo(() => {
    const out = new Map<string, string[]>()
    for (const m of d?.modes ?? []) for (const id of m.liveNoteIds) out.set(id, [...(out.get(id) ?? []), m.name])
    return out
  }, [d])

  if (data.loading && !d) return <Loading label="Loading failure modes" />
  if (data.error && !d) return <ErrorState error={data.error} onRetry={data.reload} title="Could not load the failure modes" />
  if (!d) return null

  /** Runs one change, then reloads the page's data. True when it worked. */
  const change = async (work: () => Promise<unknown>, success: string): Promise<boolean> => {
    setBusy(true)
    setProblem(null)
    setDone(null)
    try {
      await work()
      setDone(success)
      data.reload()
      return true
    } catch (e) {
      setProblem(describeError(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  const listed = showAll ? d.notes : d.ungrouped.map(id => notes.get(id)).filter((n): n is NoteEntry => n !== undefined)
  const picked = [...selected].filter(id => notes.has(id))
  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const addTo = async () => {
    const mode = d.modes.find(m => m.id === target)
    if (!mode || picked.length === 0) return
    const fresh = picked.filter(id => !mode.noteIds.includes(id))
    if (fresh.length === 0) return setProblem(`Those notes are already in "${mode.name}".`)
    if (await change(() => api.patchMode(mode.id, { addNoteIds: fresh }), `Added ${plural(fresh.length, 'note')} to "${mode.name}".`)) setSelected(new Set())
  }
  const createMode = async () => {
    const name = newName.trim()
    if (name === '') return
    if (await change(() => api.createMode({ name, noteIds: picked }), `Created "${name}"${picked.length ? ` with ${plural(picked.length, 'note')}` : ''}.`)) {
      setSelected(new Set())
      setNewName('')
    }
  }
  const byId = new Map(d.modes.map(m => [m.id, m]))
  const pairs = d.similarNames.map(([a, b]) => [byId.get(a), byId.get(b)] as const).filter((p): p is readonly [FailureModeView, FailureModeView] => p[0] !== undefined && p[1] !== undefined)

  return (
    <div className="stack">
      <div className="stats-row">
        <Tile lead label="Read at random" value={d.reads.bySampling.random} sub="Only these feed the shares." />
        <Tile label="Flagged reads" value={d.reads.bySampling.flagged} sub="Counted apart." />
        <Tile label="Chosen reads" value={d.reads.bySampling.chosen} sub="Counted apart." />
        <Tile label="Notes in no mode" value={d.ungrouped.length} sub={`${plural(d.notes.length, 'note')} in all`} />
      </div>

      <section className="card stack-sm" aria-label="New failure modes found">
        <h2 className="section-title" style={{ margin: 0 }}>New failure modes per {d.discovery.batchSize} conversations read</h2>
        <DiscoveryChart discovery={d.discovery} ungrouped={d.ungrouped.length} />
      </section>

      {pairs.length > 0 ? (
        <section className="card-sm stack-sm" aria-label="Names that look alike">
          <h2 className="sub-title" style={{ margin: 0 }}>These names look alike</h2>
          <p className="small muted">If two of them are the same problem, merge them. Every note is kept.</p>
          {pairs.map(([a, b]) => (
            <div key={`${a.id}-${b.id}`} className="grid-2 similar-pair">
              {[[a, b], [b, a]].map(([x, y]) => (
                <div key={x!.id} className="crit-box">
                  <strong>{x!.name}</strong>
                  <div className="small muted">{plural(x!.liveNoteIds.length, 'note')}</div>
                  <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: '0.4rem' }} disabled={busy} onClick={() => setMerging({ from: y!, into: x! })}>
                    Merge "{y!.name}" into this
                  </button>
                </div>
              ))}
            </div>
          ))}
        </section>
      ) : null}

      {problem ? <Banner kind="danger" role="alert">{problem}</Banner> : null}
      {done ? <Banner kind="success" role="status">{done}</Banner> : null}

      <div className="grid-2 modes-grid">
        <section className="card-sm stack-sm" aria-label="Notes">
          <div className="row-between">
            <h2 className="sub-title" style={{ margin: 0 }}>{showAll ? `All notes (${d.notes.length})` : `Notes in no mode (${d.ungrouped.length})`}</h2>
            <label className="row small" style={{ gap: '0.4rem', cursor: 'pointer' }}>
              <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
              Show notes already in a mode
            </label>
          </div>
          {listed.length === 0 ? (
            <EmptyState title={d.notes.length === 0 ? 'No notes yet' : 'Every note is in a mode'}>
              {d.notes.length === 0 ? 'Read some conversations and write notes on the Read page first.' : 'Tick "Show notes already in a mode" to add a note to another mode too.'}
            </EmptyState>
          ) : (
            <ul className="note-list" aria-label="Notes to group">
              {listed.map(n => (
                <li key={n.noteId} className="note-row">
                  <label className="row" style={{ alignItems: 'flex-start', gap: '0.6rem', cursor: 'pointer' }}>
                    <input type="checkbox" checked={selected.has(n.noteId)} onChange={() => toggle(n.noteId)} aria-label={`Select: ${n.text}`} style={{ marginTop: '0.25rem' }} />
                    <span className="stack-sm" style={{ minWidth: 0 }}>
                      <NoteLine note={n} />
                      {modesOf.get(n.noteId)?.length ? <span className="small muted">In: {modesOf.get(n.noteId)!.join(', ')}</span> : null}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="group-bar stack-sm" aria-label="Group the selected notes">
            <div className="small">{picked.length === 0 ? 'Select notes to group them.' : `${plural(picked.length, 'note')} selected.`}</div>
            {d.modes.length > 0 ? (
              <div className="row">
                <label className="small muted" htmlFor="add-to-mode">Add to</label>
                <select id="add-to-mode" className="form-select" style={{ width: 'auto', minWidth: 160 }} value={target} disabled={busy} onChange={e => setTarget(e.target.value)}>
                  <option value="">Choose a mode</option>
                  {d.modes.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy || picked.length === 0 || target === ''} onClick={() => void addTo()}>Add</button>
              </div>
            ) : null}
            <div className="row">
              <label className="small muted" htmlFor="new-mode">New mode</label>
              <input
                id="new-mode"
                className="form-input"
                style={{ width: 'auto', flex: 1, minWidth: 160 }}
                placeholder="Name the problem, such as Asks for the birth date twice"
                value={newName}
                maxLength={200}
                disabled={busy}
                onChange={e => setNewName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void createMode()
                  }
                }}
              />
              <button type="button" className="btn btn-primary btn-sm" disabled={busy || newName.trim() === ''} onClick={() => void createMode()}>Create</button>
            </div>
          </div>
        </section>

        <section className="stack-sm" aria-label="Failure modes">
          {d.modes.length === 0 ? (
            <div className="card-sm">
              <EmptyState title="No failure modes yet">Select notes that describe the same problem and give them a name.</EmptyState>
            </div>
          ) : (
            d.modes.map(m => (
              <ModeCard
                key={`${m.id}-${m.updatedAt}`}
                mode={m}
                notes={notes}
                others={d.modes.filter(o => o.id !== m.id)}
                busy={busy}
                onEdit={patch => change(() => api.patchMode(m.id, patch), `Saved "${patch.name ?? m.name}".`)}
                onRemove={noteId => void change(() => api.patchMode(m.id, { removeNoteIds: [noteId] }), `Removed a note from "${m.name}".`)}
                onMerge={intoId => {
                  const into = byId.get(intoId)
                  if (into) setMerging({ from: m, into })
                }}
              />
            ))
          )}
        </section>
      </div>

      {merging ? (
        <ConfirmDialog
          title={`Merge "${merging.from.name}" into "${merging.into.name}"?`}
          confirmLabel="Merge"
          busy={busy}
          onCancel={() => setMerging(null)}
          onConfirm={async () => {
            const { from, into } = merging
            await change(() => api.mergeMode(from.id, into.id), `Merged "${from.name}" into "${into.name}".`)
            setMerging(null)
          }}
        >
          <p>Every note of "{merging.from.name}" moves to "{merging.into.name}", and "{merging.from.name}" is removed. No note is lost.</p>
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
