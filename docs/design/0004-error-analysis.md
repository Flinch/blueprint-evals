# 0004: Error analysis

| | |
|---|---|
| Status | Phases 1 (notes, the read queue, the Read page) and 2 (failure modes and their page) built. Phases 3 to 5 not built yet |
| Date | 2026-11-26 |
| Builds on | [0002](0002-judge-methodology.md) (labels, splits, Part C), [0003](0003-ui-and-api.md) (the local web UI and its API) |

## Summary

Calibration answers "how well does the judge catch failure X?" Error analysis
answers the question that comes first: "which failures happen at all?"

A person reads whole conversations with no rubric in view and writes a short
note about anything that went wrong. Notes are then grouped into named
**failure modes**, and each mode is counted. The biggest modes become tests: a
code check, a judge criterion, or a regression scenario. Reading stops when new
modes stop appearing.

This replaces Part C of 0002, which planned a `root_cause` label on failing
results. A failure mode is that idea, applied to every conversation a person
reads instead of only those the judge already failed.

## Why

- The rubric only finds what someone thought to write down. The health bot's
  rubric has eleven criteria. A conversation can pass all of them and still be
  wrong in a way nobody wrote down (it asks for the patient's name three times).
- When failures are rare, reading for "what went wrong" finds them faster than
  labeling one criterion at a time, and it tells you which criteria are worth
  calibrating at all.
- It gives every fix a regression test, which 0002 Part C already required.

## Goals

1. Read a conversation and write free-text notes about it, or mark it clean,
   in a few seconds per conversation.
2. Group notes into failure modes by hand, with counts and examples.
3. Show when to stop: how many new modes each batch of reading found.
4. Break modes down by scenario, persona and build, and follow them across runs.
5. Turn a mode into a test in one step, and keep the link between them.

Not goals: automatic root-cause diagnosis, clustering without a person's
approval, or changing how calibration works.

## Concepts

| Term | Meaning |
|---|---|
| Note | A person's free text about one conversation (one run). Optionally points at the turn where it went wrong. A conversation can have several notes. |
| Clean mark | A record that a person read a conversation and found nothing wrong. Needed so rates have a denominator. |
| Failure mode | A named group of notes, such as "offers slots outside clinic hours". Has a description and a status. |
| Read queue | The conversations up for reading, chosen so that counts can be trusted (below). |
| Dimension | A key and value attached to a scenario or a suite, such as `persona=minimiser` or `build=leaks-schedule`, used to break counts down. |

## How it works for the person

1. **Read.** A new page, **Read**, shows one whole conversation at a time:
   speech bubbles, tool calls and tool results, the same view Classify uses for
   its earlier conversation. No judge verdicts, scores or check results are
   shown until the person moves on, for the same reason Classify is blind.
   - Type a note and press Enter to add it. Click a turn first to attach the
     note to that turn. Add as many notes as needed.
   - **Nothing wrong (C)** marks it clean. **Next (N)** saves and moves on.
   - After saving, an optional reveal shows what the judge and the checks said,
     so the person can see what the rubric missed.
2. **Group.** A **Failure modes** page lists notes that have no mode yet, next
   to the existing modes. Select notes and either drop them on a mode or create
   a new one. A note can belong to more than one mode. Renaming and merging
   modes keeps every note.
3. **Decide.** Each mode shows:
   - how many conversations it appeared in, as a share of those read at random,
     with an interval
   - a breakdown by scenario, persona and build
   - its trend across suites
   - example notes, each linking to its conversation
4. **Turn into a test.** From a mode, choose one:
   - **Code check:** shows the check types that exist (`tool_called`,
     `must_not_call`, `tool_arg_match`, `reply_max_words`, ...) and the scenario files the mode
     appeared in, with a YAML snippet to paste. The person writes the check;
     the mode records where it went.
   - **Judge criterion:** opens the rubric editor with a new criterion, its
     text drafted by the person. The mode's conversations are queued in
     Classify for that criterion, so its first labels come from real failures.
     Nothing is labeled automatically.
   - **Scenario:** shows a draft scenario YAML built from the conversation
     (first user message as the seed, the note as a starting persona), to save
     under the scenarios folder.
   The mode's status moves from **open** to **tested**, and to **fixed** once a
   later suite shows it gone.
5. **Know when to stop.** The Read page shows a small chart: new modes found
   per 10 conversations read. When several batches in a row add nothing, the
   page says so.

## Choosing what to read

Counts are only trustworthy if the conversations were picked fairly, so the
read queue works like the review queue in 0002:

- **Random** (default): a seeded random sample of conversations, spread across
  scenarios. Only these feed the shares and intervals.
- **Flagged**: conversations where the judge or a check failed, or the run
  errored. Fast for finding failures, and counted separately, never mixed into
  the shares.
- **Chosen**: a person opened a specific conversation from a run page and wrote
  a note. Kept, and also counted separately.

**The test split stays unread by default.** Splits are assigned per
conversation (0002). Reading a test conversation and then writing a criterion
or worked example from it leaks test data into the judge. So the read queue
draws from train and dev conversations only, unless the person turns that off,
in which case the page warns, and notes on test conversations are marked. A
mode built from test notes can still be counted, but cannot supply worked
examples.

## Dimensions

- Scenarios get an optional `dimensions` map (0002 Part C), for example
  `dimensions: { persona: minimiser, feature: booking }`. It is separate from
  `tags`, which select scenarios to run.
- `evals run` gets `--dimension key=value` (repeatable). It is stored on the
  suite and applies to every run in it. `run-defects.sh` passes
  `--dimension build=<defect>`, so failure modes can be broken down by build.
- Scenario id and suite are always available as dimensions.

## Storage

Same style as labels: plain files under `.evals/`, append-only where history
matters, written atomically.

- `.evals/notes.jsonl`, one record per line:
  `{ id, runId, suiteId, scenarioId, kind: "note" | "clean", text, turn?, sampledBy: "random" | "flagged" | "chosen", split, author, at, replaces? }`.
  Editing or deleting a note appends a new record with `replaces`, the same
  chain rule labels use, so nothing is lost.
- `.evals/failure-modes.json`:
  `{ modes: [{ id, name, description, status: "open" | "tested" | "fixed", noteIds: [], testedBy?: { kind: "check" | "criterion" | "scenario", ref }, createdAt, updatedAt }] }`.
  It is small and edited as a whole, so one file written atomically is enough.
- Suite records gain `dimensions?: Record<string, string>`. Older suites have
  none and still load.

## API

Additions to the 0003 contract, with types in `src/ui/api-types.ts` and the
appendix regenerated as usual.

| Method and path | Does |
|---|---|
| `GET /api/read-queue?source=random\|flagged&includeTest=false` | The next conversations to read, blind. |
| `GET /api/notes?runId=` | Notes for a conversation, or all notes. |
| `POST /api/notes` | Add a note or a clean mark. |
| `POST /api/notes/:id/revise` | Edit or delete (appends a revision). |
| `GET /api/failure-modes` | Modes with counts, intervals, breakdowns and trend. |
| `POST /api/failure-modes` | Create a mode, optionally with notes. |
| `PATCH /api/failure-modes/:id` | Rename, describe, change status, add or remove notes, record `testedBy`. |
| `POST /api/failure-modes/:id/merge` | Merge into another mode. |
| `GET /api/failure-modes/:id/draft-scenario` | The draft scenario YAML for a note's conversation. |

No endpoint calls a model, except the optional suggestion in phase 5.

## The findings report

The existing findings report (verified fail labels per criterion) gains a
**Failure modes** section: each open or tested mode with its count, status,
what tests it, and two example notes. A developer fixing the bot sees both what
the rubric caught and what reading found.

## Phases

| Phase | Builds | Done when |
|---|---|---|
| 1. Notes | `notes.jsonl` store, read queue (random and flagged, test split excluded), the Read page with notes, clean marks and the reveal | You can read 20 conversations and every note is saved and revisable |
| 2. Failure modes | `failure-modes.json`, the Failure modes page: group, rename, merge, counts with intervals, example notes, the new-modes chart | You can group phase 1 notes and see which mode is biggest |
| 3. Turn into a test | Code check snippet, criterion via the rubric editor plus Classify queue, draft scenario, mode status | A mode can be turned into each of the three test kinds |
| 4. Dimensions | `dimensions` in scenarios, `--dimension` on `evals run`, `run-defects.sh` passing the build, breakdowns and trend on the modes page, findings report section | Modes break down by build and show a trend across suites |
| 5. Suggested groups (optional) | One button that asks a model to propose groups for ungrouped notes. A dialog first states how many notes and the most it can cost. Suggestions are proposals the person accepts or rejects one by one | Off by default. Nothing changes without a click |

Each phase ships with tests in the existing style: store tests (append,
revision chains, atomic writes, older files still load), API tests (validation,
blindness: no verdicts in the read queue, test-split exclusion), and UI tests
for the Read and Failure modes pages. 0003's appendix check covers the new
types.

Rough size: phases 1 and 2 are the core, about the size of the Classify work so
far. Phase 3 is smaller. Phase 4 touches the run command and scenario schema.
Phase 5 is small but optional.

## Risks

- **Reading feels slow, so nobody does it.** The Read page has to be fast: one
  keystroke to mark clean and move on, notes saved on Enter.
- **Modes sprawl** ("bad booking", "booking issue", "booking wrong"). Merge is
  in phase 2, and the page shows near-duplicate names side by side.
- **Flagged reading biases counts.** Shares use random reads only, and the page
  labels flagged counts as such.
- **Test leakage.** The test split is excluded by default, and modes built from
  test notes cannot give worked examples.

## Decisions for the owner

Decided 2026-12-16: all four as recommended. A separate Read page, the test
split out of the read queue by default, phase 5 later. Calibration finished
first (rubric v8), so reading starts on the good build after phases 1 and 2.

1. **A separate Read page, or a mode inside Classify?** Recommended: a separate
   page. Classify is one criterion at a time, blind, with a verdict. Reading is
   one whole conversation, no rubric, free text. Mixing them muddies both.
2. **Keep the test split out of the read queue by default?** Recommended: yes.
3. **Phase 5 (suggested groups) now or later?** Recommended: later. Grouping by
   hand on the first hundred notes is how you learn what the modes are.
4. **Order against calibration.** Recommended: build phases 1 and 2 while the
   broken-build runs are labeled, then read about 50 random conversations from
   the good build before final calibration, in case reading reveals a criterion
   the rubric is missing.

## As built

### Phase 1: notes

Built as designed, with these differences:

- **Deleting a note** appends a revision with `deleted: true` (its text kept),
  a field the storage sketch above did not name. A revision's id is
  `<noteId>~r<n>`, as for labels, and failure modes refer to the first id
  (`noteId`), so an edit never breaks a mode.
- **Atomic writes on an append-only file.** Each write replaces
  `notes.jsonl` in one atomic rename with its old text plus the new line. Nothing
  already in the file changes, and a reader never sees half a line.
- **One sampling per conversation.** `sampledBy` is decided by the server: a
  conversation that already has a note keeps the sampling of its first note, so
  it is never counted in two groups. A note says it came from the flagged queue
  only if the run really is flagged (judge or check failed, or the run errored).
  The random queue is every saved conversation in a seeded order that takes one
  from each scenario in turn, so early reads cover the scenarios evenly.
- **Clean marks and notes do not mix.** A conversation with notes cannot be
  marked clean, and one marked clean takes no note until the mark is deleted
  (409 `note_conflict`).
- **The reveal** uses the existing `GET /api/runs/:runId`; the page calls it
  only after the conversation has a note or a clean mark, when the person moves
  on, and only when "Show me what the judge and the checks said" is on. There is
  no separate reveal endpoint. The read queue itself is blind (tested).
- **Keys.** Enter saves a note, Shift+Enter is a new line, Ctrl+Enter saves and
  moves on, Esc leaves the note box so C (nothing wrong) and N (next) work. N
  with nothing written skips the conversation, which stays unread.
- **"Chosen" notes** (from a run page) have no button yet. The API records a
  note sent without a `source` as chosen, so a run-page button is a small
  addition later.

### Phase 2: failure modes

Built as designed, with these differences:

- **The "new modes per 10 conversations read" chart is on the Failure modes
  page**, next to the modes it counts, instead of on the Read page. It takes
  every conversation read (random, flagged and chosen) in the order each was
  first read, and a mode counts as new in the batch that holds its first
  conversation. It is worked out from the modes as they are now, so merging two
  modes lowers the earlier count. After three complete batches in a row with
  no new mode the page says reading can probably stop, and asks for the
  ungrouped notes to be grouped first when there are any.
- **Shares** are conversations, not notes: a mode's share is the conversations
  it appears in out of every conversation read at random, with the Wilson
  interval calibration uses. A conversation counts in one group only (the
  sampling of its first note, see phase 1). Flagged and chosen counts are shown
  apart and never enter a share.
- **PATCH** takes a name, a description and notes to add or remove. Status and
  `testedBy` are in the file format but PATCH refuses them until phase 3 turns
  a mode into a test, so they are not half built.
- **Merge** moves every note of one mode into the other and removes the first.
  The target keeps its name and status, and takes the merged mode's
  description when it has none. The removed mode is not kept: its notes are.
- **Deleted notes** stay listed in a mode's `noteIds` (nothing is lost if the
  delete is a mistake) but are left out of every count and list.
- **Near-duplicate names** are shown side by side, with a merge button each
  way. Two names look alike when, after dropping small and generic words
  ("the", "issue", "wrong", "bad") and a plural "s", at least half their words
  are shared. It is a cheap heuristic and calls no model.
- **Breakdowns by scenario, persona and build, and the trend across suites**,
  are phase 4, so the page has neither yet.

