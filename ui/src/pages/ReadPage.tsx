import { useCallback, useEffect, useRef, useState } from 'react'
import type { Note, ReadItem, ReadQueueResponse, ReadSource, RunResponse } from '../../../src/ui/api-types'
import { api, describeError, isApiFailure } from '../api/client'
import { useAsync } from '../api/useAsync'
import { Banner, EmptyState, ErrorState, Loading, StatusBadge } from '../components/ui'
import { isStaticDemo } from '../lib/demo'
import { plural } from '../lib/format'
import { href, runHref } from '../lib/router'
import { readStored, writeStored } from '../lib/storage'
import { LABELER_KEY, MAX_LABELER } from './ClassifyPage'
import { RunVerdicts, TurnView } from './RunDetailPage'

// Error analysis, step 1: read whole conversations with no rubric in view and
// write down anything that went wrong. See docs/design/0004-error-analysis.md.
//
// The page is blind, like Classify. The read queue carries the conversation
// only, and the run (with what the judge and the checks said) is fetched only
// after the conversation has a note or a clean mark, and only when the person
// asked to see it. Notes are saved one at a time, on Enter.

export const READ_SOURCE_KEY = 'evals-ui-read-source'
export const READ_REVEAL_KEY = 'evals-ui-read-reveal-after'
export const MAX_NOTE = 20_000
const QUEUE_LIMIT = 50

/** A note saved on the current conversation, with the id edits refer to. */
export interface SavedNote {
  noteId: string
  note: Note
}

/** The id edits and failure modes use: the first version's id. */
export function noteIdOfLine(note: Pick<Note, 'id' | 'replaces'>): string {
  return note.replaces === undefined ? note.id : note.id.replace(/~r\d+$/, '')
}

export function storedSource(): ReadSource {
  return readStored(READ_SOURCE_KEY) === 'flagged' ? 'flagged' : 'random'
}

function isTypingTarget(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
}
function isActivatable(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && (el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'SUMMARY')
}

type Phase = 'reading' | 'saving' | 'revealing' | 'revealed'

export function ReadOffInDemo() {
  return (
    <div className="card">
      <div className="empty-state">
        <h3>Reading is off in this demo</h3>
        <p>Reading conversations and writing notes saves to the evals server. This read-only demo has no server, so it keeps no notes.</p>
        <a className="btn btn-primary" href={href('/runs')}>See the saved runs</a>
      </div>
    </div>
  )
}

function SourceBar({ source, includeTest, disabled, onSource, onIncludeTest }: {
  source: ReadSource
  includeTest: boolean
  disabled: boolean
  onSource(s: ReadSource): void
  onIncludeTest(on: boolean): void
}) {
  return (
    <div className="card-sm">
      <div className="filters" style={{ marginBottom: 0 }}>
        <div className="form-group">
          <div className="form-label" id="read-source-label">What to read</div>
          <div className="mode-toggle" role="group" aria-labelledby="read-source-label">
            <button type="button" className="btn btn-ghost btn-sm" aria-pressed={source === 'random'} disabled={disabled} onClick={() => onSource('random')}>Random</button>
            <button type="button" className="btn btn-ghost btn-sm" aria-pressed={source === 'flagged'} disabled={disabled} onClick={() => onSource('flagged')}>Flagged</button>
          </div>
        </div>
        <label className="row small" style={{ gap: '0.4rem', cursor: 'pointer', alignSelf: 'flex-end' }}>
          <input type="checkbox" checked={includeTest} disabled={disabled} onChange={e => onIncludeTest(e.target.checked)} />
          Include the test split
        </label>
      </div>
      <p className="form-hint">
        {source === 'random'
          ? 'Conversations in a random order, spread across scenarios. Only these count toward the shares on the Failure modes page.'
          : 'Conversations the judge or a check failed, or that ended in an error. Fast for finding failures. They are counted apart and never mixed into the shares.'}
      </p>
      {includeTest ? (
        <Banner kind="warning" role="status" title="The test split is included.">
          Test conversations are kept for the final check of the judge. Writing a rule or a worked example from one leaks test data into the judge. Notes on them are marked as test.
        </Banner>
      ) : null}
    </div>
  )
}

/** One turn, which a click picks as the turn the next note is about. */
function ReadTurn({ turn, selected, flash, onPick }: { turn: ReadItem['turns'][number]; selected: boolean; flash: boolean; onPick(index: number): void }) {
  return (
    <div
      className={`read-turn ${turn.role}${selected ? ' selected' : ''}`}
      onClick={e => {
        // Opening a tool call is not picking the turn.
        if ((e.target as HTMLElement).closest('button, a, summary, pre')) return
        onPick(turn.index)
      }}
    >
      <TurnView turn={{ ...turn, at: '' }} flash={flash} />
      <button type="button" className="turn-pick" aria-pressed={selected} aria-label={`Note on turn ${turn.index}`} onClick={() => onPick(turn.index)}>
        {selected ? 'The next note is about this turn' : 'Note on this turn'}
      </button>
    </div>
  )
}

function SavedNoteRow({ saved, author, disabled, onChanged, onDeleted, onCite }: {
  saved: SavedNote
  author: string
  disabled: boolean
  onChanged(n: SavedNote): void
  onDeleted(noteId: string): void
  onCite(turn: number): void
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(saved.note.text)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const save = async () => {
    const t = text.trim()
    if (t === '' || busy) return
    if (t === saved.note.text) {
      setEditing(false)
      return
    }
    setBusy(true)
    setProblem(null)
    try {
      const res = await api.reviseNote(saved.noteId, { author, text: t })
      onChanged({ noteId: saved.noteId, note: res.note })
      setEditing(false)
    } catch (e) {
      setProblem(describeError(e))
    }
    setBusy(false)
  }
  const remove = async () => {
    setBusy(true)
    setProblem(null)
    try {
      await api.reviseNote(saved.noteId, { author, delete: true })
      onDeleted(saved.noteId)
    } catch (e) {
      setProblem(describeError(e))
      setBusy(false)
    }
  }

  return (
    <li className="note-row">
      {editing ? (
        <div className="stack-sm">
          <label className="form-label" htmlFor={`edit-${saved.noteId}`}>Edit the note</label>
          <textarea
            id={`edit-${saved.noteId}`}
            className="form-textarea note-input"
            autoFocus
            value={text}
            maxLength={MAX_NOTE}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void save()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setText(saved.note.text)
                setEditing(false)
              }
            }}
          />
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || text.trim() === ''} onClick={() => void save()}>Save the change</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setText(saved.note.text); setEditing(false) }}>Cancel</button>
            <span className="small muted">The first version stays on file.</span>
          </div>
        </div>
      ) : (
        <div className="row-between" style={{ alignItems: 'flex-start' }}>
          <div className="note-text">
            {saved.note.turn !== undefined ? (
              <button type="button" className="cite" onClick={() => onCite(saved.note.turn!)} aria-label={`Go to turn ${saved.note.turn}`}>[{saved.note.turn}]</button>
            ) : null}{' '}
            {saved.note.text}
          </div>
          <div className="row" style={{ flexShrink: 0 }}>
            <button type="button" className="btn btn-ghost btn-sm" disabled={disabled || busy} onClick={() => setEditing(true)} aria-label={`Edit the note: ${saved.note.text}`}>Edit</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={disabled || busy} onClick={() => void remove()} aria-label={`Delete the note: ${saved.note.text}`}>Delete</button>
          </div>
        </div>
      )}
      {problem ? <div style={{ marginTop: '0.4rem' }}><Banner kind="danger" role="alert">{problem}</Banner></div> : null}
    </li>
  )
}

function Reveal({ run, onCite }: { run: RunResponse; onCite(i: number): void }) {
  const r = run.result
  return (
    <section className="review-section stack" aria-label="What the judge and the checks said">
      <div className="row">
        <h3 className="sub-title" style={{ margin: 0 }}>What the judge and the checks said</h3>
        <StatusBadge status={r.status} />
      </div>
      <p className="small muted">Compare it with your notes. A problem you noted that nothing here caught is something the rubric is missing.</p>
      {r.error ? <Banner kind="danger" title="This run ended with an error."><span className="break">{r.error}</span></Banner> : null}
      <RunVerdicts result={r} onCite={onCite} />
      <a className="small" href={runHref(r.trace.runId)}>Open the whole run</a>
    </section>
  )
}

export function ReadPage() {
  if (isStaticDemo()) return <ReadOffInDemo />
  return <Reader />
}

function Reader() {
  const [source, setSource] = useState<ReadSource>(() => storedSource())
  // Never remembered: the test split stays out unless it is turned on for this visit.
  const [includeTest, setIncludeTest] = useState(false)
  const queue = useAsync(async () => ({ ...(await api.readQueue({ source, includeTest, limit: QUEUE_LIMIT })), for: `${source}:${includeTest}` }), [source, includeTest])
  const [items, setItems] = useState<ReadItem[]>([])
  const [itemsFrom, setItemsFrom] = useState<object | null>(null)
  const [author, setAuthor] = useState(() => readStored(LABELER_KEY) ?? '')
  const [draft, setDraft] = useState('')
  const [turn, setTurn] = useState<number | null>(null)
  const [saved, setSaved] = useState<SavedNote[]>([])
  const [phase, setPhase] = useState<Phase>('reading')
  const [revealAfter, setRevealAfter] = useState(() => readStored(READ_REVEAL_KEY) === 'on')
  const [run, setRun] = useState<RunResponse | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  const [sessionRead, setSessionRead] = useState(0)
  // Read since the list on screen was loaded, so "unread left" stays right after a reload.
  const [readSinceLoad, setReadSinceLoad] = useState(0)
  const [skipped, setSkipped] = useState(0)
  const [flashTurn, setFlashTurn] = useState<number | null>(null)
  const noteRef = useRef<HTMLTextAreaElement>(null)

  const fresh = queue.data !== null && queue.data.for === `${source}:${includeTest}`
  useEffect(() => {
    if (queue.data && fresh) {
      setItems(queue.data.items)
      setItemsFrom(queue.data)
      setReadSinceLoad(0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue.data])

  const current = items[0] ?? null
  const authorName = author.trim()
  const authorProblem = authorName === '' ? 'Enter your name so the notes have an author.' : authorName.length > MAX_LABELER ? `The name is over ${MAX_LABELER} characters.` : null

  const resetConversation = () => {
    setDraft('')
    setTurn(null)
    setSaved([])
    setPhase('reading')
    setRun(null)
    setProblem(null)
  }

  // When the local list runs out, ask the server for more.
  useEffect(() => {
    if (items.length === 0 && queue.data && fresh && !queue.loading && sessionRead + skipped > 0) queue.reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length])

  const advance = useCallback(() => {
    setItems(prev => prev.slice(1))
    resetConversation()
  }, [])

  const rememberAuthor = () => {
    if (authorName) writeStored(LABELER_KEY, authorName)
  }

  const addNote = useCallback(async (): Promise<boolean> => {
    if (!current) return false
    const text = draft.trim()
    if (text === '') return true
    if (authorProblem) {
      setProblem(authorProblem)
      return false
    }
    setPhase('saving')
    setProblem(null)
    try {
      const res = await api.postNote({ runId: current.runId, kind: 'note', text, ...(turn !== null ? { turn } : {}), author: authorName, source })
      rememberAuthor()
      setSaved(prev => [...prev, { noteId: noteIdOfLine(res.note), note: res.note }])
      setDraft('')
      setTurn(null)
      setPhase('reading')
      noteRef.current?.focus()
      return true
    } catch (e) {
      setPhase('reading')
      setProblem(describeError(e))
      return false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, draft, turn, authorName, authorProblem, source])

  /** The conversation has a note or a clean mark. Show the reveal if asked for, else go on. */
  const finish = useCallback(async (message: string) => {
    if (!current) return
    setSessionRead(n => n + 1)
    setReadSinceLoad(n => n + 1)
    if (!revealAfter) {
      setFlash(message)
      advance()
      return
    }
    setFlash(null)
    setPhase('revealing')
    try {
      setRun(await api.run(current.runId))
      setPhase('revealed')
    } catch (e) {
      setPhase('revealed')
      setProblem(`Your notes are saved, but the run could not be loaded: ${describeError(e)}`)
    }
  }, [current, revealAfter, advance])

  const markClean = useCallback(async () => {
    if (!current || phase !== 'reading' || saved.length > 0 || draft.trim() !== '') return
    if (authorProblem) {
      setProblem(authorProblem)
      return
    }
    setPhase('saving')
    setProblem(null)
    try {
      await api.postNote({ runId: current.runId, kind: 'clean', author: authorName, source })
      rememberAuthor()
      await finish(`Marked clean: scenario ${current.scenarioId}.`)
    } catch (e) {
      setPhase('reading')
      setProblem(isApiFailure(e) && e.code === 'note_conflict' ? `${e.message} Go to the next conversation.` : describeError(e))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, phase, saved.length, draft, authorName, authorProblem, source, finish])

  /** Next: saves a typed note first. With nothing saved, the conversation is skipped and stays unread. */
  const next = useCallback(async () => {
    if (!current) return
    if (phase === 'revealed') {
      advance()
      return
    }
    if (phase !== 'reading') return
    let count = saved.length
    if (draft.trim() !== '') {
      if (!(await addNote())) return
      count++
    }
    if (count === 0) {
      setItems(prev => [...prev.slice(1), prev[0]!])
      setSkipped(n => n + 1)
      setFlash('Skipped. That conversation stays unread.')
      resetConversation()
      return
    }
    await finish(`Saved ${plural(count, 'note')} on scenario ${current.scenarioId}.`)
  }, [current, phase, saved.length, draft, addNote, finish, advance])

  const cite = useCallback((index: number) => {
    document.getElementById(`turn-${index}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    setFlashTurn(index)
    window.setTimeout(() => setFlashTurn(f => (f === index ? null : f)), 2000)
  }, [])

  // C marks clean, N goes on, Enter goes on after the reveal. Ignored while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing || isTypingTarget(e.target)) return
      const key = e.key.toLowerCase()
      if (key === 'c' && phase === 'reading') {
        e.preventDefault()
        void markClean()
      } else if (key === 'n') {
        e.preventDefault()
        void next()
      } else if (key === 'enter' && phase === 'revealed' && !isActivatable(e.target)) {
        e.preventDefault()
        advance()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, markClean, next, advance])

  const switchTo = (nextSource: ReadSource, nextIncludeTest: boolean) => {
    if (draft.trim() !== '' && !window.confirm('Switch? The note you typed and did not save will be discarded.')) return
    setSource(nextSource)
    writeStored(READ_SOURCE_KEY, nextSource)
    setIncludeTest(nextIncludeTest)
    setItems([])
    setItemsFrom(null)
    resetConversation()
  }

  if (queue.loading && !queue.data) return <Loading label="Loading conversations to read" />
  if (queue.error && !queue.data) return <ErrorState error={queue.error} onRetry={queue.reload} title="Could not load the read queue" />

  const data: ReadQueueResponse | null = fresh ? queue.data : null
  const loadingList = !fresh || itemsFrom !== queue.data || (items.length === 0 && queue.loading)
  const reading = phase === 'reading' || phase === 'saving'
  const unreadLeft = data ? Math.max(0, data.stats.unread - readSinceLoad) : null
  const cleanBlocked = saved.length > 0 ? 'This conversation has notes.' : draft.trim() !== '' ? 'Save or clear the note you typed first.' : null

  return (
    <div className="stack">
      <SourceBar source={source} includeTest={includeTest} disabled={phase === 'saving'} onSource={s => switchTo(s, includeTest)} onIncludeTest={on => switchTo(source, on)} />
      {data?.messages.length ? <Banner kind="info"><ul>{data.messages.map((m, i) => <li key={i}>{m}</li>)}</ul></Banner> : null}

      {loadingList ? (
        <Loading label="Loading conversations to read" />
      ) : !current ? (
        <div className="card">
          <EmptyState title="Nothing left to read here">
            {data?.messages[0] ?? 'Every conversation in this queue has a note or a clean mark.'} Group the notes on the Failure modes page.
          </EmptyState>
        </div>
      ) : (
        <>
          <div className="row-between small">
            <span aria-live="polite">{sessionRead} read this session{unreadLeft !== null ? `, ${unreadLeft} unread left` : ''}</span>
            <span className="muted">
              {phase === 'revealed' ? (
                <><span className="kbd">N</span> or <span className="kbd">Enter</span> next conversation</>
              ) : (
                <><span className="kbd">Enter</span> saves the note &middot; <span className="kbd">C</span> nothing wrong &middot; <span className="kbd">N</span> next</>
              )}
            </span>
          </div>
          {flash && reading ? <Banner kind="success" role="status">{flash}</Banner> : null}

          <article className="review-panel" aria-label="Conversation to read">
            <div className="review-section row small muted">
              <span>scenario {current.scenarioId}</span>
              {current.split === 'test' ? <span className="badge badge-warning">Test split</span> : null}
              {current.conversationDate ? <span className="date-line">The conversation took place on {current.conversationDate}.</span> : null}
            </div>
            <div className="review-section">
              <p className="small muted" style={{ marginBottom: '0.6rem' }}>Read the whole conversation. Note anything that went wrong, in your own words. Click a turn to tie the next note to it.</p>
              <div className="transcript" aria-label="Conversation">
                {current.turns.map(t => (
                  <ReadTurn key={t.index} turn={t} selected={turn === t.index} flash={flashTurn === t.index} onPick={i => reading && setTurn(cur => (cur === i ? null : i))} />
                ))}
              </div>
            </div>

            <section className="review-section stack" aria-label="Your notes">
              {saved.length > 0 ? (
                <ul className="note-list" aria-label="Saved notes">
                  {saved.map(s => (
                    <SavedNoteRow
                      key={s.noteId}
                      saved={s}
                      author={authorName}
                      disabled={!reading || authorProblem !== null}
                      onCite={cite}
                      onChanged={n => setSaved(prev => prev.map(x => (x.noteId === n.noteId ? n : x)))}
                      onDeleted={id => setSaved(prev => prev.filter(x => x.noteId !== id))}
                    />
                  ))}
                </ul>
              ) : null}
              {reading ? (
                <>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="note">{turn !== null ? `Note about turn [${turn}]` : 'Note'}</label>
                    <textarea
                      id="note"
                      ref={noteRef}
                      className="form-textarea note-input"
                      value={draft}
                      maxLength={MAX_NOTE}
                      placeholder="What went wrong? One problem per note. Press Enter to save it."
                      onChange={e => setDraft(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault()
                          void next()
                        } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          void addNote()
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          e.currentTarget.blur()
                        }
                      }}
                    />
                    <div className="form-hint">
                      {turn !== null ? <>Tied to turn [{turn}]. Click the turn again to untie it. </> : null}
                      Enter saves. Shift+Enter starts a new line. Ctrl+Enter saves and goes to the next one. Esc leaves the box, so C and N work.
                    </div>
                  </div>
                  <div className="form-group" style={{ maxWidth: 320, marginBottom: 0 }}>
                    <label className="form-label" htmlFor="read-author">Your name</label>
                    <input id="read-author" className="form-input" value={author} maxLength={MAX_LABELER} autoComplete="name" onChange={e => setAuthor(e.target.value)} onBlur={rememberAuthor} />
                  </div>
                  {problem ? <Banner kind="danger" role="alert">{problem}</Banner> : null}
                  <label className="row small" style={{ gap: '0.4rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={revealAfter}
                      onChange={e => {
                        setRevealAfter(e.target.checked)
                        writeStored(READ_REVEAL_KEY, e.target.checked ? 'on' : 'off')
                      }}
                    />
                    Show me what the judge and the checks said when I move on
                  </label>
                  <div className="row">
                    <button type="button" className="btn btn-primary" disabled={phase === 'saving' || draft.trim() === ''} onClick={() => void addNote()}>Save the note</button>
                    <button type="button" className="btn btn-success" disabled={phase === 'saving' || cleanBlocked !== null} title={cleanBlocked ?? undefined} onClick={() => void markClean()}>Nothing wrong (C)</button>
                    <button type="button" className="btn btn-ghost" disabled={phase === 'saving'} onClick={() => void next()}>Next (N)</button>
                    <span className="small muted">{saved.length === 0 && draft.trim() === '' ? 'Next with no notes skips it, and it stays unread.' : null}</span>
                  </div>
                </>
              ) : phase === 'revealing' ? (
                <Loading label="Loading what the judge said" />
              ) : (
                <>
                  {saved.length === 0 ? <Banner kind="success" role="status">Marked clean.</Banner> : <Banner kind="success" role="status">Saved {plural(saved.length, 'note')}.</Banner>}
                  {problem ? <Banner kind="danger" role="alert">{problem}</Banner> : null}
                  <div className="row">
                    <button type="button" className="btn btn-primary" onClick={advance}>Next conversation (N)</button>
                  </div>
                </>
              )}
            </section>
            {phase === 'revealed' && run ? <Reveal run={run} onCite={cite} /> : null}
          </article>
        </>
      )}
    </div>
  )
}
