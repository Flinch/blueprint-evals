import { join, resolve } from 'node:path'

// Where everything the tool saves lives. One directory per working directory:
//
//   <workdir>/.evals/runs/<suiteId>.json        one record per run of the suite
//   <workdir>/.evals/calibration/<id>.json      one record per calibration
//   <workdir>/.evals/calibration/actions.jsonl  what was done about each disagreement (append-only)
//   <workdir>/.evals/findings/<id>.json         one AI-drafted findings summary each
//   <workdir>/.evals/labels.jsonl               human labels (the default file)
//   <workdir>/.evals/notes.jsonl                error-analysis notes and clean marks (append-only)
//   <workdir>/.evals/failure-modes.json         failure modes, the groups notes are sorted into

export const DATA_DIR = '.evals'

export interface StorePaths {
  root: string
  runs: string
  calibration: string
  calibrationActions: string
  findings: string
  labels: string
  notes: string
  failureModes: string
}

export function storePaths(workdir: string): StorePaths {
  const root = join(resolve(workdir), DATA_DIR)
  return { root, runs: join(root, 'runs'), calibration: join(root, 'calibration'), calibrationActions: join(root, 'calibration', 'actions.jsonl'), findings: join(root, 'findings'), labels: join(root, 'labels.jsonl'), notes: join(root, 'notes.jsonl'), failureModes: join(root, 'failure-modes.json') }
}
