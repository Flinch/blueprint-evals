// The read-only demo's front page: a one-page summary of the judge's
// calibration for a visitor who will read for a minute. It is generated at
// export time from the same sanitized snapshot the dashboard reads, so its
// numbers cannot drift from the data. The output is one static HTML file with
// inline CSS and inline SVG: it needs no JavaScript and loads no other file.
//
// Every number is computed here. Words that belong to one example (what the
// assistant is, rule names, build descriptions) come from the tour, so this
// file holds no health-bot text. See docs/demo-hosting.md.

import type { CalibrationRecord, RubricsResponse, RunListItem, SuiteListItem } from '../src/ui/api-types.js'
import type { DemoTour } from '../ui/src/api/static-paths.js'
import { buildResults, calibrationStory, modelsUsed, ruleCount, ruleName, type BrokenBuildResult, type CalibrationStory } from '../ui/src/lib/demo-story.js'

/** Where the dashboard lives, relative to the summary page. */
export const EXPLORE_DIR = 'explore'

// ------------------------------------------------------------------ history

/** One saved calibration, reduced to the numbers the history chart needs. */
export interface CalibrationPoint {
  rubricId: string
  rubricVersion: string
  split: 'dev' | 'test'
  /** When it was run, as an ISO date and time. */
  at: string
  /** Items measured. */
  n: number
  /** tp: both passed. tn: both failed. fp: the expert failed it and the judge passed it. fn: the reverse. */
  confusion: { tp: number; fn: number; tn: number; fp: number }
}

/**
 * Every saved calibration as metrics only, oldest first. One that graded
 * nothing (a run that stopped on a bad key, say) is left out: it measured nothing.
 */
export function calibrationHistory(records: CalibrationRecord[]): CalibrationPoint[] {
  return records
    .filter(r => r.report.metrics.n > 0)
    .map(r => {
      const c = r.report.metrics.confusion
      return { rubricId: r.rubricId, rubricVersion: String(r.rubricVersion), split: r.report.split, at: r.at, n: r.report.metrics.n, confusion: { tp: c.tp, fn: c.fn, tn: c.tn, fp: c.fp } }
    })
    .sort((a, b) => a.at.localeCompare(b.at))
}

export interface VersionPoint {
  rubricVersion: string
  at: string
  n: number
  /** Of the items the expert failed, how many the judge failed too. */
  failsCaught: number
  fails: number
  /** Of the items the expert passed, how many the judge passed too. */
  passesAgreed: number
  passes: number
}

/** The dev-split history by rubric version, the latest run of each version, in the order they were run. */
export function devHistory(points: CalibrationPoint[], rubricId?: string): VersionPoint[] {
  const latest = new Map<string, CalibrationPoint>()
  for (const p of points) {
    if (p.split !== 'dev' || (rubricId !== undefined && p.rubricId !== rubricId)) continue
    const seen = latest.get(p.rubricVersion)
    if (!seen || p.at >= seen.at) latest.set(p.rubricVersion, p)
  }
  return [...latest.values()]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(p => ({
      rubricVersion: p.rubricVersion,
      at: p.at,
      n: p.n,
      failsCaught: p.confusion.tn,
      fails: p.confusion.tn + p.confusion.fp,
      passesAgreed: p.confusion.tp,
      passes: p.confusion.tp + p.confusion.fn,
    }))
}

// ------------------------------------------------------------------- input

export interface SummaryInput {
  tour: DemoTour
  /** The latest saved calibration, or null when there is none. */
  latest: CalibrationRecord | null
  /** Every saved calibration with graded items, from calibrationHistory. */
  history: CalibrationPoint[]
  runs: RunListItem[]
  suites: SuiteListItem[]
  rubrics: RubricsResponse['rubrics']
  /** How many different people labelled. 0 when unknown. */
  labelers: number
}

// ---------------------------------------------------------------- helpers

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const pct = (a: number, b: number) => (b === 0 ? 'n/a' : `${Math.round((a / b) * 100)}%`)
const pctOf = (rate: number) => `${Math.round(rate * 100)}%`
const num = (n: number) => n.toLocaleString('en-US')
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const day = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

/** "claude-sonnet-5-5" as people say it: "Claude Sonnet 5.5". Anything else is shown as it is. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id)
  if (!m) return id
  return `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] !== undefined ? `.${m[3]}` : ''}`
}

/** The saved run behind an item id `<runId>:<criterion>`. */
const runOf = (itemId: string) => {
  const i = itemId.lastIndexOf(':')
  return i > 0 ? itemId.slice(0, i) : itemId
}

function section(id: string, title: string, lead: string, body: string): string {
  return `
  <section class="sec" id="${id}" aria-labelledby="${id}-h">
    <h2 id="${id}-h">${title}</h2>
    <p class="lead">${lead}</p>
    ${body}
  </section>`
}

/** A horizontal share bar, drawn in CSS so it stays crisp at any width, with an optional 95% range. */
function shareBar(o: { part: number; whole: number; label: string; interval?: [number, number] | null }): string {
  const w = o.whole === 0 ? 0 : (o.part / o.whole) * 100
  const range = o.interval
    ? `<span class="whisker" style="left:${(o.interval[0] * 100).toFixed(2)}%;width:${((o.interval[1] - o.interval[0]) * 100).toFixed(2)}%" aria-hidden="true"></span>`
    : ''
  return `<div class="bar" role="img" aria-label="${esc(o.label)}"><span class="fill" style="width:${w.toFixed(2)}%"></span>${range}</div>`
}

// ---------------------------------------------------------------- sections

function hero(story: CalibrationStory | null, conversations: number, tour: DemoTour): string {
  const why = story ? 'The latest calibration graded nothing' : 'No calibration has been saved yet'
  const intro = tour.summaryIntro ? `<p class="intro">${esc(tour.summaryIntro)}</p>` : ''
  if (!story || story.n === 0) {
    return `
  <header class="hero">
    <p class="eyebrow">blueprint-evals demo</p>
    <h1>Testing an AI assistant with simulated users and an AI judge.</h1>
    ${intro}
    <p class="lead">${why}, so this page has no judge numbers to show.</p>
  </header>`
  }
  const o = story.overall
  const f = story.expertFail
  const unseen = story.split === 'test' ? ' about conversations it had never seen' : ''
  const held =
    story.split === 'test'
      ? `These ${num(story.n)} came from ${plural(conversations, 'conversation')} held back while the rules were written.`
      : `Measured on the development labels, the ones the rules were tuned on.`
  const tiles = [
    `<div class="tile"><div class="tile-value">${pct(o.agreed, o.of)}</div><div class="tile-label">Agreement with the expert</div><div class="tile-note">${num(o.agreed)} of ${num(o.of)} verdicts</div></div>`,
    f.of > 0
      ? `<div class="tile"><div class="tile-value">${num(f.agreed)} of ${num(f.of)}</div><div class="tile-label">Failures caught</div><div class="tile-note">${pct(f.agreed, f.of)} of the replies the expert failed</div></div>`
      : '',
    story.kappa !== null
      ? `<div class="tile"><div class="tile-value">${story.kappa.toFixed(2)}</div><div class="tile-label">Cohen's kappa</div><div class="tile-note">Agreement beyond chance. 1 is perfect, 0 is chance.</div></div>`
      : '',
  ].join('')
  return `
  <header class="hero">
    <p class="eyebrow">blueprint-evals demo</p>
    <h1>An AI judge agreed with a human expert on ${num(o.agreed)} of ${num(o.of)} verdicts${unseen}.</h1>
    <p class="lead">A verdict is a pass or a fail for one conversation, judged against one rule. ${held}</p>
    ${intro}
    <div class="tiles">${tiles}</div>
  </header>`
}

function howItWorks(tour: DemoTour, runs: RunListItem[], rules: number): string {
  const role = tour.userRole ?? 'user'
  const { simulator, judge } = modelsUsed(runs)
  const who = (m: string | null | undefined) => (m ? `<span class="model">${esc(m)}</span>` : '')
  const ruleList = Object.values(tour.rules ?? {})
  const steps = [
    { title: `Simulated ${esc(role)}`, text: `An AI plays a ${esc(role)} and follows a script.`, model: simulator ? modelName(simulator) : null },
    { title: esc(tour.assistantName ?? 'Assistant under test'), text: 'The assistant being tested answers.', model: tour.assistantModel ?? null },
    { title: 'AI judge', text: `Grades each conversation against ${rules > 0 ? plural(rules, 'written rule') : 'written rules'}.`, model: judge ? modelName(judge) : null },
    { title: 'Expert check', text: 'Compared with labels an expert wrote without seeing the judge.', model: null },
  ]
  const flow = `<ol class="flow">${steps.map(s => `<li><strong>${s.title}</strong><span>${s.text}</span>${who(s.model)}</li>`).join('')}</ol>`
  const list = ruleList.length > 0 ? `<details class="more"><summary>The ${plural(ruleList.length, 'rule')}</summary><ul class="rules">${ruleList.map(r => `<li>${esc(r)}</li>`).join('')}</ul></details>` : ''
  return section('how', 'How it works', `Each test is a conversation between two AIs, graded by a third.`, flow + list)
}

function buildsSection(tour: DemoTour, runs: RunListItem[], suites: SuiteListItem[]): string {
  const { broken } = buildResults(runs, suites, tour)
  const inCode = broken.filter(b => b.changes === 'code')
  const inPrompt = broken.filter(b => b.changes === 'prompt')
  const unsaid = broken.filter(b => b.changes === undefined)
  const row = (b: BrokenBuildResult) => {
    const rule = b.targets.length > 0 ? b.targets.map(t => ruleName(t, tour)).join(', ') : b.build
    const result =
      b.applied > 0
        ? `${shareBar({ part: b.caught, whole: b.applied, label: `Planted bug against "${rule}": caught in ${b.caught} of ${b.applied} conversations` })}<div class="bar-value">${num(b.caught)} of ${num(b.applied)}</div>`
        : `<div class="muted small">The rule did not come up in any graded conversation.</div>`
    return `<li class="build"><div class="build-name">${esc(rule)}</div><div class="build-desc">${b.hasDescription ? esc(b.description) : ''}</div><div class="bar-row">${result}</div></li>`
  }
  const body =
    inCode.length > 0
      ? `<ul class="builds">${inCode.map(row).join('')}</ul>`
      : `<p>This snapshot has no build with a bug planted in code, so there is no catch rate to show here.</p>`
  const explore = `<a href="${EXPLORE_DIR}/">explore page</a>`
  const notes: string[] = []
  if (inPrompt.length > 0) {
    const what = plural(inPrompt.length, inCode.length > 0 ? 'other broken build' : 'broken build')
    notes.push(`${what} only changed the instructions. The model often ignored the bad instruction, so ${inPrompt.length === 1 ? 'it is' : 'they are'} on the ${explore}.`)
  }
  if (unsaid.length > 0) notes.push(`${plural(unsaid.length, inCode.length + inPrompt.length > 0 ? 'more broken build' : 'broken build')} ${unsaid.length === 1 ? 'is' : 'are'} on the ${explore}.`)
  const note = notes.map(n => `<p class="muted small">${n}</p>`).join('')
  return section(
    'builds',
    'Does testing catch a broken assistant?',
    inCode.length > 0 ? `We planted bugs in the code, so every reply broke a rule. Bars show the conversations where the tests caught it.` : `We ran deliberately broken builds to see if the tests notice.`,
    body + note,
  )
}

/** A dot grid of every verdict: agreed first, then the disagreements, marked with a cross. */
function waffle(agreed: number, total: number): string {
  const cols = Math.min(total, Math.max(10, Math.ceil(total / 5)))
  const rows = Math.ceil(total / cols)
  const cell = 20
  const gap = 4
  const step = cell + gap
  const w = cols * step - gap
  const h = rows * step - gap
  const squares: string[] = []
  for (let i = 0; i < total; i++) {
    const x = (i % cols) * step
    const y = Math.floor(i / cols) * step
    if (i < agreed) {
      squares.push(`<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="4" class="sq-agree"/>`)
    } else {
      squares.push(
        `<g><rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="4" class="sq-disagree"/><path d="M${x + 6} ${y + 6}L${x + 14} ${y + 14}M${x + 14} ${y + 6}L${x + 6} ${y + 14}" class="sq-cross"/></g>`,
      )
    }
  }
  const label = `${num(total)} squares, one per verdict: ${num(agreed)} where the judge and the expert agreed, ${num(total - agreed)} where they disagreed.`
  return `<svg class="waffle" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}"><title>${esc(label)}</title>${squares.join('')}</svg>
    <ul class="legend" aria-hidden="true"><li><span class="key key-agree"></span>Agreed ${num(agreed)}</li><li><span class="key key-disagree"></span>Disagreed ${num(total - agreed)}</li></ul>`
}

function trustSection(story: CalibrationStory | null): string {
  if (!story || story.n === 0) {
    const why = story ? 'The latest calibration graded nothing' : 'No calibration has been saved yet'
    return section('trust', 'Can the judge be trusted?', `${why}, so there is nothing to show here.`, '')
  }
  const f = story.expertFail
  const p = story.expertPass
  const range = (i: [number, number] | null) => (i ? ` <span class="muted">95% range ${pctOf(i[0])} to ${pctOf(i[1])}</span>` : '')
  const rate = (title: string, a: typeof f) =>
    a.of > 0
      ? `<div class="rate"><div class="rate-head"><span>${title}</span><span><strong>${num(a.agreed)} of ${num(a.of)}</strong> (${pct(a.agreed, a.of)})${range(a.interval)}</span></div>${shareBar({
          part: a.agreed,
          whole: a.of,
          interval: a.interval,
          label: `${title}: ${a.agreed} of ${a.of}, ${pct(a.agreed, a.of)}${a.interval ? `, 95% range ${pctOf(a.interval[0])} to ${pctOf(a.interval[1])}` : ''}`,
        })}</div>`
      : ''
  const rates = `<div class="rates">${rate('Replies the expert failed, the judge failed too', f)}${rate('Replies the expert passed, the judge passed too', p)}<p class="muted small">The thin line is the 95% range: with this many labels, the true rate is most likely inside it.</p></div>`
  const notes: string[] = []
  if (story.revised) {
    const r = story.revised
    notes.push(
      `The expert changed ${plural(r.count, 'label')} after seeing the judge's answer. On the original blind labels the judge agreed on ${num(r.overall.agreed)} of ${num(r.overall.of)} and caught ${num(r.expertFail.agreed)} of ${num(r.expertFail.of)} failures.`,
    )
  }
  if (story.insufficient) notes.push('The sample is small, so read these numbers as rough.')
  const noteHtml = notes.map(n => `<p class="muted small">${n}</p>`).join('')
  return section(
    'trust',
    'Can the judge be trusted?',
    `The judge and the expert each gave ${num(story.n)} verdicts on the same conversations. Each square is one of them.`,
    waffle(story.overall.agreed, story.n) + rates + noteHtml,
  )
}

/** Failures caught on the dev labels by rubric version, as a line with a labelled dot per version. */
function historyChart(points: VersionPoint[]): string {
  const W = 420
  const H = 200
  const left = 40
  const right = 24
  const top = 28
  const bottom = 32
  const rates = points.map(p => (p.fails === 0 ? null : p.failsCaught / p.fails))
  const known = rates.filter((r): r is number => r !== null)
  const lowest = known.length > 0 ? Math.min(...known) : 1
  const yMin = Math.max(0, Math.min(50, Math.floor((lowest * 100 - 10) / 10) * 10))
  const y = (r: number) => top + (1 - (r * 100 - yMin) / (100 - yMin)) * (H - top - bottom)
  const x = (i: number) => (points.length === 1 ? (left + W - right) / 2 : left + (i * (W - left - right)) / (points.length - 1))
  const ticks = [yMin, Math.round((yMin + 100) / 2), 100]
  const grid = ticks
    .map(t => `<line x1="${left}" x2="${W - right}" y1="${y(t / 100)}" y2="${y(t / 100)}" class="grid"/><text x="${left - 8}" y="${y(t / 100) + 4}" class="tick" text-anchor="end">${t}%</text>`)
    .join('')
  const coords = points.map((p, i) => (rates[i] === null ? null : { x: x(i), y: y(rates[i]!), p, r: rates[i]! }))
  const drawn = coords.filter((c): c is NonNullable<typeof c> => c !== null)
  const line = drawn.length > 1 ? `<polyline points="${drawn.map(c => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ')}" class="line"/>` : ''
  const dots = drawn
    .map(
      c =>
        `<g><title>Rubric v${esc(c.p.rubricVersion)}, ${day(c.p.at)}: caught ${c.p.failsCaught} of ${c.p.fails} failures (${pctOf(c.r)}), agreed on ${c.p.passesAgreed} of ${c.p.passes} passes</title><circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="5" class="dot"/><text x="${c.x.toFixed(1)}" y="${(c.y - 11).toFixed(1)}" text-anchor="middle" class="val">${pctOf(c.r)}</text></g>`,
    )
    .join('')
  const xLabels = points.map((p, i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="tick">v${esc(p.rubricVersion)}</text>`).join('')
  const label = `Failures caught on the development labels, by rubric version: ${points
    .map((p, i) => `v${p.rubricVersion} ${rates[i] === null ? 'no failures labelled' : pctOf(rates[i]!)}`)
    .join(', ')}.`
  return `<svg class="history" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${grid}<line x1="${left}" x2="${W - right}" y1="${H - bottom}" y2="${H - bottom}" class="axis"/>${line}${dots}${xLabels}</svg>`
}

function historySection(history: CalibrationPoint[], latest: CalibrationRecord | null): string {
  const points = devHistory(history, latest?.rubricId)
  const lead = 'Each fix came from reading why the judge and the expert disagreed.'
  if (points.length === 0) {
    return section('history', 'How we got there', lead, '<p>No calibration on the development labels is saved, so there is no history to show.</p>')
  }
  const table = `<details class="more"><summary>Show the numbers</summary><table><thead><tr><th scope="col">Rubric</th><th scope="col">Date</th><th scope="col">Labels</th><th scope="col">Failures caught</th><th scope="col">Passes agreed</th></tr></thead><tbody>${points
    .map(
      p =>
        `<tr><th scope="row">v${esc(p.rubricVersion)}</th><td>${day(p.at)}</td><td>${num(p.n)}</td><td>${num(p.failsCaught)} of ${num(p.fails)} (${pct(p.failsCaught, p.fails)})</td><td>${num(p.passesAgreed)} of ${num(p.passes)} (${pct(p.passesAgreed, p.passes)})</td></tr>`,
    )
    .join('')}</tbody></table></details>`
  const caption = `<p class="chart-title">Failures caught on the development labels, by rubric version</p>`
  const test = latest && latest.report.split === 'test' ? `<p class="muted small">Then the final rubric was run once on the held-back test labels: the numbers at the top of this page.</p>` : ''
  return section('history', 'How we got there', lead, caption + historyChart(points) + table + test)
}

function limitsSection(input: SummaryInput, story: CalibrationStory | null, rules: number): string {
  if (!story || story.n === 0) return ''
  const items: string[] = []
  if (input.labelers === 1) items.push("One expert labelled everything, so the judge is measured against one person's view.")
  else if (input.labelers > 1) items.push(`${num(input.labelers)} people labelled. Agreement between them is a separate question this page leaves open.`)
  const r = input.latest?.report
  if (r) {
    if (r.focusLabels !== undefined && r.focusLabels > 0) {
      items.push(`${num(r.focusLabels)} of the ${num(story.n)} verdicts come from builds made to fail, so failures are far more common here than in real traffic.`)
    }
    const perRule = new Map<string, number>()
    for (const i of r.items) perRule.set(i.criterion, (perRule.get(i.criterion) ?? 0) + 1)
    if (perRule.size > 0) {
      const counts = [...perRule.values()]
      const of = rules > 0 ? ` of the ${num(rules)}` : ''
      items.push(`The verdicts cover ${num(perRule.size)}${of} rules, ${num(Math.min(...counts))} to ${num(Math.max(...counts))} per rule, so a rate for any one rule would be rough.`)
    }
  }
  if (items.length === 0) return ''
  return section('limits', 'Honest limits', 'Read the numbers above with these in mind.', `<ul class="limits">${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`)
}

// --------------------------------------------------------------------- page

/** Asks search engines to leave a page out. The export adds it to the dashboard too. */
export const ROBOTS_META = '<meta name="robots" content="noindex, nofollow" />'
const FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100' fill='none'%3E%3Crect x='10' y='10' width='80' height='80' stroke='%23B8461F' stroke-width='6'/%3E%3Cpath d='M27 67V27H67' stroke='%23B8461F' stroke-width='6'/%3E%3C/svg%3E"

const CSS = `
:root{color-scheme:light;--ink:#191919;--ink-2:#5c5c5c;--plane:#f7f7f5;--surface:#fff;--line:#e7e7e7;--axis:#c2c2c2;--blue:#257de0;--blue-track:#dbe9fb;--blue-dark:#1b64be;--orange:#f47230;--radius:12px}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--plane);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--blue-dark)}
.wrap{max-width:900px;margin:0 auto;padding:0 20px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:16px 0;font-size:14px;color:var(--ink-2)}
.top a{font-weight:600;text-decoration:none}
.hero{padding:32px 0 8px}
.eyebrow{margin:0 0 8px;font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-2)}
h1{margin:0 0 12px;font-size:clamp(28px,5vw,42px);line-height:1.15;letter-spacing:-.01em;font-weight:700}
h2{margin:0 0 4px;font-size:22px;line-height:1.3}
.lead{margin:0 0 16px;color:var(--ink-2);font-size:17px}
.intro{margin:0 0 16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:24px 0 8px}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:18px 20px}
.tile-value{font-size:40px;font-weight:650;line-height:1.1}
.tile-label{margin-top:6px;font-weight:600}
.tile-note{font-size:14px;color:var(--ink-2)}
.sec{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:24px;margin:20px 0}
.flow{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(4,1fr);gap:28px;counter-reset:step}
.flow li{position:relative;background:var(--plane);border-radius:10px;padding:14px;display:flex;flex-direction:column;gap:4px;font-size:15px}
.flow li strong{font-size:16px}
.flow li span{color:var(--ink-2)}
.flow li+li::before{content:"";position:absolute;left:-22px;top:50%;width:16px;height:2px;background:var(--axis)}
.flow li+li::after{content:"";position:absolute;left:-10px;top:calc(50% - 4px);border:5px solid transparent;border-left:6px solid var(--axis)}
.flow li .model{display:inline-block;margin-top:auto;padding-top:6px;font-size:13px;font-weight:600;color:var(--ink)}
.more{margin-top:16px}
.more summary{cursor:pointer;color:var(--blue-dark);font-weight:600}
.rules{columns:2;column-gap:28px;margin:10px 0 0;padding-left:20px}
.builds{list-style:none;margin:0;padding:0;display:grid;gap:18px}
.build-name{font-weight:600}
.build-desc{font-size:14px;color:var(--ink-2);margin-bottom:6px}
.bar-row{display:flex;align-items:center;gap:12px}
.bar-row .bar{flex:1}
.bar-value{font-weight:650;white-space:nowrap;min-width:64px;text-align:right}
.bar{position:relative;height:16px;background:var(--blue-track);border-radius:8px}
.bar .fill{position:absolute;left:0;top:0;bottom:0;background:var(--blue);border-radius:8px}
.bar .whisker{position:absolute;top:-5px;bottom:-5px;border-left:1.5px solid var(--ink);border-right:1.5px solid var(--ink)}
.bar .whisker::before{content:"";position:absolute;left:0;right:0;top:50%;border-top:1.5px solid var(--ink)}
.waffle{display:block;width:100%;max-width:520px;height:auto;margin:8px 0}
.sq-agree{fill:var(--blue)}
.sq-disagree{fill:var(--orange)}
.sq-cross{stroke:#fff;stroke-width:2.5;stroke-linecap:round}
.legend{list-style:none;display:flex;gap:20px;margin:4px 0 20px;padding:0;font-size:14px;color:var(--ink-2)}
.legend li{display:flex;align-items:center;gap:6px}
.key{display:inline-block;width:12px;height:12px;border-radius:3px}
.key-agree{background:var(--blue)}
.key-disagree{background:var(--orange)}
.rates{display:grid;gap:16px}
.rate-head{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;margin-bottom:8px;font-size:15px}
.chart-title{margin:8px 0 0;font-weight:600;font-size:15px}
.history{display:block;width:100%;max-width:560px;height:auto}
.history .grid{stroke:var(--line);stroke-width:1}
.history .axis{stroke:var(--axis);stroke-width:1}
.history .tick{fill:var(--ink-2);font-size:12px;font-variant-numeric:tabular-nums}
.history .line{fill:none;stroke:var(--blue);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.history .dot{fill:var(--blue);stroke:var(--surface);stroke-width:2}
.history .val{fill:var(--ink);font-size:13px;font-weight:600}
table{border-collapse:collapse;margin-top:10px;font-size:14px;font-variant-numeric:tabular-nums;width:100%}
th,td{text-align:left;padding:6px 10px 6px 0;border-bottom:1px solid var(--line)}
thead th{color:var(--ink-2);font-weight:600}
.limits{margin:0;padding-left:20px}
.limits li+li{margin-top:6px}
.muted{color:var(--ink-2)}
.small{font-size:14px}
.cta{text-align:center;padding:36px 0 48px}
.button{display:inline-block;background:var(--ink);color:#fff;text-decoration:none;font-weight:600;padding:14px 26px;border-radius:999px}
.button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid var(--blue);outline-offset:3px}
.built{margin-top:18px;font-size:14px;color:var(--ink-2)}
@media (max-width:720px){
  .flow{grid-template-columns:1fr;gap:22px}
  .flow li+li::before{left:calc(50% - 1px);top:-17px;width:2px;height:12px}
  .flow li+li::after{left:calc(50% - 5px);top:-8px;border:5px solid transparent;border-top:6px solid var(--axis)}
  .rules{columns:1}
  .sec{padding:18px}
  .tile-value{font-size:34px}
}
@media (forced-colors:active){.bar .fill,.key,.sq-agree{forced-color-adjust:none}}
`

/** The summary page, a complete static HTML document. Pure: the same input gives the same page. */
export function renderSummaryPage(input: SummaryInput): string {
  const story = calibrationStory(input.latest, input.rubrics)
  const conversations = new Set((input.latest?.report.items ?? []).map(i => runOf(i.id))).size
  const rules = ruleCount(input.rubrics)
  const title = story && story.n > 0 ? `An AI judge, checked against an expert | blueprint-evals` : 'blueprint-evals demo'
  const description = story && story.n > 0 ? `An AI judge agreed with a human expert on ${story.overall.agreed} of ${story.n} verdicts.` : 'A read-only demo of blueprint-evals.'
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  ${ROBOTS_META}
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <meta name="description" content="${esc(description)}" />
  <title>${esc(title)}</title>
  <link rel="icon" href="${FAVICON}" />
  <script>if(location.hash.indexOf('#/')===0)location.replace('${EXPLORE_DIR}/'+location.hash)</script>
  <style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <nav class="top" aria-label="Demo"><span>Read-only demo</span><a href="${EXPLORE_DIR}/">Explore every conversation &rarr;</a></nav>
  <main>
  ${hero(story, conversations, input.tour)}
  ${howItWorks(input.tour, input.runs, rules)}
  ${buildsSection(input.tour, input.runs, input.suites)}
  ${trustSection(story)}
  ${historySection(input.history, input.latest)}
  ${limitsSection(input, story, rules)}
  </main>
  <footer class="cta">
    <a class="button" href="${EXPLORE_DIR}/">Explore every conversation</a>
    <p class="built">Built with blueprint-evals, an open-source framework for testing AI agents.</p>
  </footer>
</div>
</body>
</html>
`
}
