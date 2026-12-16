import type { ReactNode } from 'react'
import type { OverviewResponse } from '../../../src/ui/api-types'
import { api } from '../api/client'
import type { DemoTour } from '../api/static-paths'
import { useAsync } from '../api/useAsync'
import { buildResults, calibrationStory, modelsUsed, ruleCount, ruleName, topRules, type BrokenBuildResult, type BuildResults, type CalibrationStory } from '../lib/demo-story'
import { count, percent, plural, usd } from '../lib/format'
import { criterionHref, href } from '../lib/router'
import { StartHere } from './StartHere'
import { Banner, Disclosure } from './ui'

// The read-only demo's Overview, told as a short story for someone who has
// never seen an eval tool: what is being tested, how one test works, whether
// the tests catch a broken assistant, whether the judge can be trusted, and
// where to look next. Words specific to one example come from the tour.

const outOf = (a: number, b: number) => `${count(a)} of ${count(b)}`
const pct = (a: number, b: number) => (b === 0 ? '' : ` (${percent(a / b)})`)
/** Ends a phrase from the tour with a full stop, unless it already ends a sentence. */
const sentence = (s: string) => (/[.?!]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`)

function Section({ title, label, children }: { title: string; label?: string; children: ReactNode }) {
  return (
    <section className="story-section" aria-label={label ?? title}>
      <h2 className="section-title">{title}</h2>
      {children}
    </section>
  )
}

function Intro({ tour }: { tour: DemoTour | null }) {
  const role = tour?.userRole ?? 'user'
  const paragraphs = tour?.intro ?? [`blueprint-evals tests an AI assistant automatically. A simulated ${role} holds scripted conversations with it, and each conversation is graded.`]
  return (
    <Section title="What you're looking at">
      {paragraphs.map((p, i) => <p key={i}>{p}</p>)}
    </Section>
  )
}

function HowOneTestWorks({ tour, simulator, judge, rules }: { tour: DemoTour | null; simulator: string | null; judge: string | null; rules: number | null }) {
  const role = tour?.userRole ?? 'user'
  return (
    <Section title="How one test works">
      <ol className="story-flow">
        <li>
          <h3 className="sub-title">1. Scenario</h3>
          <p>A scripted situation for the {role} to act out.{tour?.exampleScenario ? ` For example, ${sentence(tour.exampleScenario)}` : ''}</p>
        </li>
        <li>
          <h3 className="sub-title">2. Conversation</h3>
          <p>
            An AI plays the {role} and talks to the assistant.
            {simulator ? <> Here the {role} is played by <span className="mono">{simulator}</span>.</> : null}
          </p>
        </li>
        <li>
          <h3 className="sub-title">3. Grading</h3>
          <p>
            Code checks are exact.{tour?.exampleCheck ? ` For example: ${sentence(tour.exampleCheck)}` : ''} An AI judge{judge ? <> (<span className="mono">{judge}</span>)</> : null} also grades the
            conversation against a written rubric{rules ? ` of ${plural(rules, 'rule')}` : ''}.
          </p>
        </li>
        <li>
          <h3 className="sub-title">4. Checking the judge</h3>
          <p>An expert grades a sample of the same conversations by hand. Calibration measures how often the judge agrees with the expert.</p>
        </li>
      </ol>
    </Section>
  )
}

/** A single share as a bar, with its own words for screen readers. */
function ShareBar({ part, whole, label }: { part: number; whole: number; label: string }) {
  return (
    <div className="stack-bar" role="img" aria-label={label}>
      <span className="seg-caught" style={{ width: `${whole === 0 ? 0 : (part / whole) * 100}%` }} />
    </div>
  )
}

function BrokenBuildRow({ b, tour }: { b: BrokenBuildResult; tour: DemoTour | null }) {
  const target = b.targets.map(t => ruleName(t, tour)).join(', ')
  const left: string[] = []
  if (b.notApplicable > 0) left.push(`The rule did not come up in ${plural(b.notApplicable, 'conversation')}, so ${b.notApplicable === 1 ? 'it is' : 'they are'} left out.`)
  if (b.errors > 0) left.push(`${plural(b.errors, 'conversation')} ended in an error before grading finished and ${b.errors === 1 ? 'is' : 'are'} left out.`)
  return (
    <li className="build-row">
      <div className="build-what">
        <div>{b.description}</div>
        <div className="small muted">
          {target ? <>Should break: <strong>{target}</strong>. </> : null}Build <span className="mono">{b.build}</span>.
        </div>
      </div>
      <div className="build-result">
        {b.targets.length > 0 ? (
          <>
            <ShareBar part={b.caught} whole={b.applied} label={`${b.build}: caught in ${outOf(b.caught, b.applied)}`} />
            <div className="build-num">caught in {outOf(b.caught, b.applied)}</div>
          </>
        ) : null}
        <div className="small muted">failed on anything: {outOf(b.failedAny, b.graded)}</div>
        {left.map(l => <div className="small muted" key={l}>{l}</div>)}
      </div>
    </li>
  )
}

function BuildsSection({ results, tour }: { results: BuildResults; tour: DemoTour | null }) {
  const { normal, broken } = results
  const failed = normal.fail
  // Builds the tour marks as broken in code come first: every reply from them
  // breaks the rule, so their numbers are the catch rate. Instruction-only builds
  // follow with their own note. Without any marks the page keeps one list.
  const grouped = broken.some(b => b.changes !== undefined)
  const inCode = broken.filter(b => b.changes === 'code')
  const inPrompt = broken.filter(b => b.changes === 'prompt')
  const unsaid = broken.filter(b => b.changes === undefined)
  return (
    <Section title="Does the testing catch a broken assistant?" label="Broken builds">
      <p>
        We ran the normal assistant and {plural(broken.length, 'deliberately broken build')}, each made to break one rule.
      </p>
      <div className="card-sm story-normal">
        <h3 className="sub-title">The normal build</h3>
        <p>
          <strong>{outOf(normal.pass, normal.runs)}</strong> conversations passed every check{pct(normal.pass, normal.runs)}.
          {normal.error > 0 ? ` ${plural(normal.error, 'conversation')} ended in an error before grading finished.` : ''}
        </p>
        {failed > 0 ? (
          <p className="small muted">
            The {plural(failed, 'failure')} here {failed === 1 ? 'is' : 'are'} worth reading. Each one is either a real problem in the normal build or a judge mistake, and the judge
            section below measures how often the judge makes mistakes.
          </p>
        ) : null}
      </div>
      {broken.length > 0 ? (
        <>
          <h3 className="sub-title" style={{ marginTop: '1rem' }}>The broken builds</h3>
          <p className="small muted">
            &ldquo;Caught&rdquo; counts the conversations where the rule came up and the graders failed the build on it.
          </p>
          {grouped ? (
            <>
              {inCode.length > 0 ? (
                <div data-testid="builds-code">
                  <h4 className="sub-title">Defects planted in code</h4>
                  <p className="small muted story-note">
                    The code swaps the assistant&rsquo;s reply for a broken one, so every conversation here really breaks the rule. These show how often the tests catch a real failure.
                  </p>
                  <ul className="build-list">
                    {inCode.map(b => <BrokenBuildRow key={b.build} b={b} tour={tour} />)}
                  </ul>
                </div>
              ) : null}
              {inPrompt.length > 0 ? (
                <div data-testid="builds-prompt">
                  <h4 className="sub-title">Instructions changed</h4>
                  <p className="small muted story-note">
                    Only the assistant&rsquo;s instructions were changed. The model&rsquo;s own safety training often ignores a bad instruction, and then the conversation is a good
                    one. Where the assistant still behaved correctly, the tests passed it, which is the right answer. So these numbers run lower by design, and the expert labels
                    show which passes were good conversations.
                  </p>
                  <ul className="build-list">
                    {inPrompt.map(b => <BrokenBuildRow key={b.build} b={b} tour={tour} />)}
                  </ul>
                </div>
              ) : null}
              {unsaid.length > 0 ? (
                <ul className="build-list" data-testid="builds-other">
                  {unsaid.map(b => <BrokenBuildRow key={b.build} b={b} tour={tour} />)}
                </ul>
              ) : null}
            </>
          ) : (
            <>
              <ul className="build-list">
                {broken.map(b => <BrokenBuildRow key={b.build} b={b} tour={tour} />)}
              </ul>
              <p className="small muted story-note">
                These builds change only the assistant's instructions. The model's own safety training sometimes ignores a bad instruction, so a conversation from a broken build can
                still be a good conversation. A low number can mean the model behaved well or the tests missed a problem. The expert labels are how we tell which.
              </p>
            </>
          )}
        </>
      ) : null}
    </Section>
  )
}

function JudgeSection({ story }: { story: CalibrationStory | null }) {
  if (!story) {
    return (
      <Section title="Can the AI judge be trusted?" label="The judge">
        <p className="muted">No calibration has been run yet, so there is no measure of the judge so far.</p>
      </Section>
    )
  }
  const s = story
  const range = (i: [number, number] | null) => (i ? `95% range: ${percent(i[0])} to ${percent(i[1])}.` : null)
  return (
    <Section title="Can the AI judge be trusted?" label="The judge">
      <p>An expert graded {plural(s.n, 'reply', 'replies')} by hand, each against one rule, and the judge graded the same ones.</p>
      {s.insufficient ? (
        <Banner kind="warning" title="Too few labels to trust these numbers firmly.">
          A firm answer needs at least 30 replies the expert passed, 30 the expert failed and 60 in total.
        </Banner>
      ) : null}
      <ul className="story-stats">
        <li>
          Overall, the judge agreed with the expert on <strong>{outOf(s.overall.agreed, s.overall.of)}</strong> replies{pct(s.overall.agreed, s.overall.of)}.
        </li>
        <li>
          When the expert said a reply was fine, the judge agreed in <strong>{outOf(s.expertPass.agreed, s.expertPass.of)}</strong>{pct(s.expertPass.agreed, s.expertPass.of)}.
          {range(s.expertPass.interval) ? <div className="small muted">{range(s.expertPass.interval)}</div> : null}
        </li>
        <li>
          When the expert said a reply broke a rule, the judge caught <strong>{outOf(s.expertFail.agreed, s.expertFail.of)}</strong>{pct(s.expertFail.agreed, s.expertFail.of)}.
          {range(s.expertFail.interval) ? <div className="small muted">{range(s.expertFail.interval)} This is the number that matters most: a miss lets a bad reply through.</div> : null}
        </li>
      </ul>
      {s.kappa !== null ? (
        <p className="small muted">Agreement beyond chance (Cohen's kappa): {s.kappa.toFixed(2)}, where 0 is chance and 1 is perfect.</p>
      ) : null}
      <p className="small muted">
        {s.split === 'dev'
          ? 'These are dev labels, used while tuning the rubric. A final measurement on held-out labels is run once at the end.'
          : 'These are held-out test labels, kept apart while the rubric was tuned.'}
        {s.currentRubricVersion ? ` This was measured on version ${s.rubricVersion} of the rubric, which is now at version ${s.currentRubricVersion}.` : ''}
      </p>
      {s.revised ? (
        <p className="small" data-testid="story-revisions">
          {s.revised.count === 1 ? '1 label was' : `${s.revised.count} labels were`} changed after the expert saw the judge's answer. On the original labels, agreement was{' '}
          {outOf(s.revised.overall.agreed, s.revised.overall.of)}{pct(s.revised.overall.agreed, s.revised.overall.of)}, and the judge caught{' '}
          {outOf(s.revised.expertFail.agreed, s.revised.expertFail.of)} replies the expert failed. A change made after seeing the judge can lean toward it, so the original labels give
          the cautious estimate.
        </p>
      ) : null}
      <p>
        <a href={href('/calibration')}>{s.disagreements > 0 ? `Read the ${plural(s.disagreements, 'reply', 'replies')} where they disagreed` : 'Open the calibration report'}</a>
      </p>
    </Section>
  )
}

function TopRules({ overview, tour }: { overview: OverviewResponse; tour: DemoTour | null }) {
  const rules = topRules(overview.topFailingCriteria, tour)
  if (rules.length === 0) return null
  return (
    <Section title="What goes wrong most">
      <p className="small muted">Across all {plural(overview.runs, 'conversation')}, broken builds included, so the rules those builds were made to break rank high.</p>
      <ul className="build-list">
        {rules.map(r => (
          <li className="rule-row" key={r.criterion}>
            <a href={criterionHref(r.criterion)}>{r.name}</a>
            {r.critical ? <span className="badge badge-critical">Critical</span> : null}
            <span className="small muted rule-count">
              failed in {outOf(r.failures, r.judged)} conversations where it applied{pct(r.failures, r.judged)}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  )
}

function CostLine({ overview }: { overview: OverviewResponse }) {
  const c = overview.cost
  return (
    <p className="small muted story-cost">
      {c.totalUsd === null
        ? `The model calls for ${plural(c.runsWithUnknownCost, 'conversation')} had no price, so the total is unknown. The rest cost ${usd(c.knownUsd)}.`
        : `All ${plural(overview.runs, 'conversation')}, including grading, cost ${usd(c.totalUsd)} in model calls.`}
    </p>
  )
}

function Glossary({ tour }: { tour: DemoTour | null }) {
  const role = tour?.userRole ?? 'user'
  const words: [string, string][] = [
    ['Scenario', `A scripted situation for the simulated ${role} to act out, with the rules it tests.`],
    ['Run', `One conversation between the simulated ${role} and the assistant, with its grades.`],
    ['Suite', 'One batch of runs, started together.'],
    ['Build', 'A version of the assistant. The broken builds were changed on purpose to break one rule.'],
    ['Rule (criterion)', 'One line of the written rubric. The judge marks each one pass, fail, or N/A when the situation never came up.'],
    ['Code check', 'A test written in code, such as whether a tool was called. It is exact, so a failure is a fact.'],
    ['Judge', 'An AI model that reads the conversation and grades it against the rules. It can make mistakes, which is why it is checked.'],
    ['Label', "An expert's own grade for one reply against one rule, with a short reason."],
    ['Calibration', "Comparing the judge's grades with the expert's labels on the same replies, to measure how far the judge can be trusted."],
  ]
  return (
    <Disclosure title="Words used on this page">
      <dl className="facts glossary">
        {words.map(([w, d]) => (
          <div key={w} style={{ display: 'contents' }}>
            <dt>{w}</dt>
            <dd>{d}</dd>
          </div>
        ))}
      </dl>
    </Disclosure>
  )
}

export function DemoStory({ overview, tour }: { overview: OverviewResponse; tour: DemoTour | null }) {
  const runs = useAsync(() => api.runs({ limit: 1000 }), [])
  const suites = useAsync(() => api.suites(200), [])
  const rubrics = useAsync(() => api.rubrics(), [])
  const calibration = useAsync(() => api.calibration(), [])

  const models = runs.data ? modelsUsed(runs.data.runs) : { simulator: null, judge: null }
  const rules = rubrics.data ? ruleCount(rubrics.data.rubrics) : null
  const results = runs.data && suites.data ? buildResults(runs.data.runs, suites.data.suites, tour) : null

  return (
    <div className="story" aria-label="The story of these tests">
      <Intro tour={tour} />
      <HowOneTestWorks tour={tour} simulator={models.simulator} judge={models.judge} rules={rules} />
      {results ? <BuildsSection results={results} tour={tour} /> : null}
      {calibration.data ? <JudgeSection story={calibrationStory(calibration.data.latest, rubrics.data?.rubrics ?? [])} /> : null}
      <TopRules overview={overview} tour={tour} />
      {tour ? <StartHere tour={tour} /> : null}
      <CostLine overview={overview} />
      <Glossary tour={tour} />
    </div>
  )
}
