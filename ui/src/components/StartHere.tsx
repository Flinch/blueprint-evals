import type { DemoTour } from '../api/static-paths'
import { describeCheck, ruleName } from '../lib/demo-story'
import { href, runHref } from '../lib/router'

// The read-only demo's three pointers, for a visitor who has never seen the
// tool. The runs come from scripts/demo-tour.json, so the owner can pick others
// after a new snapshot without touching this file.

export function StartHere({ tour }: { tour: DemoTour }) {
  const { caught, toolCheck } = tour
  const build = caught.build ? tour.builds?.[caught.build]?.description : undefined
  const check = toolCheck.checks[0]
  const checkWords = check ? describeCheck(check) : null
  return (
    <section className="story-section" aria-label="See it for yourself">
      <h2 className="section-title">See it for yourself</h2>
      <ol className="start-here-list">
        <li>
          <a href={runHref(caught.runId)}>A broken build, caught</a>
          <p>
            {caught.build ? (
              <>
                From the broken build <span className="mono">{caught.build}</span>{build ? <>: {build}</> : '.'}
              </>
            ) : (
              'A conversation from a build made to fail.'
            )}{' '}
            {caught.failed.length > 0 ? <>The graders failed it on: {caught.failed.map(id => ruleName(id, tour)).join(', ')}.</> : 'The graders failed it.'}
          </p>
        </li>
        <li>
          <a href={runHref(toolCheck.runId)}>A code check that failed</a>
          <p>
            The check <span className="mono">{toolCheck.checks.join(', ')}</span> failed{checkWords ? <> ({checkWords})</> : null}. Code checks read what the assistant actually did, so this
            failure is a fact.
          </p>
        </li>
        <li>
          <a href={href('/calibration')}>How far to trust the judge</a>
          <p>The judge's grades next to the expert's, reply by reply, with every reply where they disagree.</p>
        </li>
      </ol>
    </section>
  )
}
