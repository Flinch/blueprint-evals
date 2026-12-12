import type { DemoTour } from '../api/static-paths'
import { href, runHref } from '../lib/router'

// The read-only demo's three pointers, for a visitor who has never seen the
// tool. The runs come from scripts/demo-tour.json, so the owner can pick others
// after a new snapshot without touching this file.

export function StartHere({ tour }: { tour: DemoTour }) {
  const { caught, toolCheck } = tour
  return (
    <section className="card start-here" aria-label="Start here">
      <h2 className="section-title">Start here</h2>
      <ol className="start-here-list">
        <li>
          <a href={runHref(caught.runId)}>A broken build, caught</a>
          <p>
            A conversation from a build made to fail{caught.build ? <> (<span className="mono">{caught.build}</span>)</> : null}, in the{' '}
            <span className="mono">{caught.scenarioId}</span> scenario.
            {caught.failed.length > 0 ? <> The graders failed it on <span className="mono">{caught.failed.join(', ')}</span>.</> : ' The graders failed it.'}
          </p>
        </li>
        <li>
          <a href={runHref(toolCheck.runId)}>A failed check on tool calls</a>
          <p>
            In <span className="mono">{toolCheck.scenarioId}</span>, the code check <span className="mono">{toolCheck.checks.join(', ')}</span> failed. Code checks are exact, so
            this failure is a fact about what the assistant did.
          </p>
        </li>
        <li>
          <a href={href('/calibration')}>How far to trust the judge</a>
          <p>Calibration measures how far to trust the judge by comparing its verdicts with an expert's labels on the same replies.</p>
        </li>
      </ol>
    </section>
  )
}
