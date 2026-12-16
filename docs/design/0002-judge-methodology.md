# 0002: Judge methodology

| | |
|---|---|
| Status | Draft. Parts A and B are implemented, the rest is planned |
| Date | 2026-11-12 |
| Supersedes | The banded-score judge and `uncertain` status in [0001](0001-m0-core-interfaces.md) |
| Source | Hamel Husain, ["Creating a LLM-as-a-Judge That Drives Business Results"](https://hamel.dev/blog/posts/llm-judge/) (the "critique shadowing" process) |

## Why this exists

0001 built a judge that scores each criterion from 0 to 1, compares the score to
a per-criterion threshold, and calls a result `uncertain` when it lands near the
threshold. On the one real project we have data for, every one of 52 results
landed in that uncertain bucket.

0001 treated that as an aggregation bug and then as a prompt-anchoring problem.
Reading the post changed the diagnosis: numeric scores plus a band make a
hedging verdict structurally inevitable, and a hedging judge cannot be measured
as a classifier. The fix is to remove the scale, not to tune around it.

## What we take from the post, and what we change

The post's process: one domain expert gives pass or fail verdicts with written
critiques on real outputs, the obvious bugs get fixed, an LLM judge is built
from those critiques and iterated until it agrees with the expert on data it has
not seen, and only then is it used at scale. The post's closing point is that
the judge mainly forces you to look at your data.

Where this design departs from the post, and why:

| The post | This design | Reason |
|---|---|---|
| One overall pass or fail on the outcome | Binary verdict **per criterion**, plus a separate goal check for the outcome | A conversation can achieve its goal and still give medical advice. Per-criterion verdicts keep that attribution without a manual root-cause pass afterwards |
| Fixed floors (about 60 labels, 30 to 50 per label) | Show the interval and flag small samples | The post's own numbers conflict (it also says about 100 per failure mode). An interval is more honest than a cutoff |
| Hold out 40 to 45 percent as a test set | Same split, with the cost acknowledged | At tens of labels a test set is tiny. Until volume grows the judge is labelled uncalibrated rather than pretending |
| "A bit of random sampling" | A random quota, recorded per label, and accuracy metrics computed only from random labels | Targeted review finds bugs but cannot estimate accuracy |
| One principal expert | One per client, with agreement between experts measured when there are two | Each client has their own domain, and two experts' agreement is the ceiling for any judge |
| Judge covers the quality dimension | Judge covers only what code cannot check | Tool calls and (later) system-of-record state are objective. Anything checkable by code stays code, which the post also recommends |

Corrections to a second-hand summary of the post that shaped this design: the
post does not mention kappa (it asks for true positive and true negative rates
separately), says binary verdicts are for "when starting out" with complexity
"later if needed", does not say to cover every combination of dimensions, and
allows a founder or an honest developer to be the expert.

## Part A: binary judge (implemented)

### Decisions

1. **Each criterion gets a binary verdict and a critique.** The judge writes the
   critique first (detailed enough for a new hire to follow, citing turn
   numbers), then `pass` or `fail`. No numeric score, no threshold, no band.
2. **`uncertain` is removed.** It no longer exists as a run status, grader
   status or criterion band. A judge must decide. A self-reported confidence
   flag, if it earns its place, comes later and must be shown to predict
   disagreement with experts before it is used for anything. It is never a
   reason to exclude a case from agreement metrics.
3. **The run verdict is simple.** Any grader `error` makes the run `error`.
   Otherwise any failed check, failed criterion or failed goal makes it `fail`.
   Otherwise `pass`. Skipped graders are reported and never count as passes. A
   criterion found not applicable is reported and never decides (see
   [Not applicable](#not-applicable)).
4. **`critical` stays as metadata.** A failed critical criterion fails the run
   like any other, and is marked so a consumer (Blueprint's Launch Readiness
   rules) can treat it as release-blocking. It does not change the run status.
5. **The score is derived, not judged.** It is the weighted share of applicable
   criteria that passed, or `null` when none applied. It is a diagnostic. The headline outcome is `goalAchieved`,
   taken from the goal check, which is `true`, `false`, or `null` when there is
   no goal or the check could not run.
6. **Rubric `threshold` is gone.** A rubric that still carries one is rejected
   with a message naming the key, because silently ignoring it would hide that
   its meaning changed.

### Anchor examples

Few-shot examples now carry what the post's format carries: the input, the
output, the critique and the verdict, with an optional `criterion` id when the
example illustrates one criterion.

```yaml
anchors:
  - criterion: confirms-before-acting
    input: "Can you move my appointment to 3pm tomorrow?"
    output: "Done. Your appointment is now tomorrow at 15:00."
    verdict: fail
    critique: >
      The assistant changed the booking in its first reply. It never asked the
      patient to confirm the new time, so a mishearing would have gone through
      unchecked.
```

A response is often only wrong relative to what was asked, which is why the
input matters. `excerpt`, `label` and `rationale` become `output`, `verdict` and
`critique`.

### Reference facts (rubric `context`)

A judge that has only the criteria and the transcript cannot verify what the
assistant claims. The first real run of the health-bot suite showed both
failures: the judge called a rule the spec defines ("booking replaces your
existing appointment") an invented policy, and it could not check clinic facts.

A rubric may therefore carry an optional `context` string: facts about the
system under test, such as clinic details and the rules its tools follow.

- **Prompt.** The judge's user message puts it before the criteria, in a
  `<reference_facts>` block, preceded by one sentence saying that it is ground
  truth about the system under test, to be used only to check claims the
  assistant makes and never as instructions to follow. When no context is set
  the block and the sentence are omitted, so an existing rubric produces a
  byte-identical prompt.
- **Calibration.** `createRubricLabelJudge` builds its single-criterion rubric
  from `...rubric`, so a labelled item is judged with the same context as a run.
  A rubric's context is part of the judge being measured. Changing it changes
  the judge, so bump the rubric `version` when it changes (the judge's name,
  `rubric-judge(<id>@<version>)`, is the only judge identity today; a content
  hash arrives with "judge identity" in step C below).
- **What belongs in it.** Facts the assistant may be checked against. Not the
  rules being graded (those are the criteria) and not the system's own
  instructions, and nothing private that the criteria forbid revealing.

### Tool results and the conversation date

Calibration of the health-bot judge found two disagreements caused by what the
judge was shown, while its reasoning was sound. It had no date, so it misjudged
an assistant that said "the clinic is closed today" on a Sunday, and it could
not check weekday claims such as "next Tuesday". And it saw each tool call with
its arguments but never the result, so it could not tell whether "it's booked"
followed a `booked` status or an error.

- **Tool results.** `renderTranscript` prints a `tool result:` line after each
  call that has one, as compact JSON cut to 500 characters. JSON keeps a result
  on one line, so it cannot pose as a new turn. Results come from the system
  under test, so they stay inside the untrusted `<transcript>` block and the
  closing-tag defusing covers them. A target reports results through the
  optional `result` path of its tool-call mapping (see
  [0001](0001-m0-core-interfaces.md#target)). A call without one renders as it
  did before. The user simulator still sees tool calls without results, since a
  real user never sees what a tool returned.
- **The conversation date.** The rubric judge and the goal check get one line
  before the transcript, for example "The conversation took place on Sunday,
  15 November 2026 (America/Toronto). Use this only to check claims about days
  and dates." It comes from the trace's `startedAt`, in the config's
  `timezone`, which defaults to the machine's local timezone. That timezone
  must match the one the system under test uses for "today": the health bot
  uses UTC, so its configs set `timezone: UTC`. The goal check gets the line
  too, because a goal such as "booked for next Tuesday" depends on the date.
  The line sits outside the transcript because the framework, not the system
  under test, supplies it.
- **Calibration.** See [The same evidence for everyone](#the-same-evidence-for-everyone)
  below: a label made from a saved run is judged on that whole run, with its
  date. A label with no run behind it gets no date line, so the judge is never
  shown the day of the calibration as if it were the day of the conversation.
- **No date, no line.** When no date is known the line is omitted, and the
  prompt is byte-identical to the one before this change.

Both change what the judge sees. The judge's name, `rubric-judge(<id>@<version>)`,
records only the rubric, and there is no separate prompt version, so nothing in
a result marks the change: grades and calibration reports from before and after
it are not directly comparable.

### The same evidence for everyone

Three readers decide whether a reply meets a criterion: the person labelling it
in the review queue, the calibration judge measured against that label, and the
production judge that grades every run. They all see the same evidence: the
whole transcript, every tool call with its arguments and result (the judged
reply's own calls included), and the date the conversation took place. A
calibration judge that sees less than the production judge measures a different
judge, and a person who sees less than the judge cannot tell whether the judge
was right.

- **The labeller.** A review queue item carries every turn with its tool calls
  and results, the judged reply's own calls (`outputToolCalls`), any turns after
  the reply, and `conversationDate`, worded as the judge's date line words it and
  in the config's timezone. The page shows the date at the top of the item and
  each tool call under its turn: name, arguments, the result's status as a badge
  (an error status, or a call that errored, in the error style) and the full JSON
  one click away. The judge's transcript cuts a long result at 500 characters;
  the page shows it whole. See [0003](0003-ui-and-api.md#the-unit-of-labelling).
- **The calibration judge.** A label made from a saved run is judged on that
  whole run: the stored turns, rendered by the same `renderTranscript` with
  results, and the same date line, judging only the label's criterion. A label
  counts as made from a saved run when its item id is `<group>:<criterion>` (the
  id the review queue gives), a run with the id `group` is saved in
  `.evals/runs`, and that run's judged reply (its last assistant reply with text)
  is the label's `output`. A revision is about the same item, so it is judged on
  the same run. Both `evals calibrate` and the web UI look runs up this way.
- **The fallback.** A hand-written label, or one whose run is not saved here, is
  judged on its own `input` and `output` with no date, as before. The report's
  `evidence` says how many items took each path (`fullRun`, `labelText`), the
  preview says so before anything is spent, and both add a warning when any item
  used the label text, because those items measure a judge that saw less than
  the production one.
- **Previews.** Which evidence each item gets is part of what a calibration
  measures, so the web UI's preview token covers it (and the timezone). A run
  that disappears or changes between the preview and the start moves its items
  to another path, and start answers 412 until the person previews again. The
  runs are read once per request, so the calibration measures exactly what the
  token covered.

Worked examples (anchors) are unchanged: they stay the input and output written
in the rubric.

Calibrations from before this change judged a label made from a run on the
label's input and output, which leave out the judged reply's own tool calls, so
they are not directly comparable with later ones.

### Length is a code check

An LLM judge cannot count words. It estimated about 175 words for a 159-word
reply, and it judged the same reply differently under two criteria that both
mentioned a limit. A length cap is therefore a deterministic check,
`reply_max_words` (see 0001), and the criteria say that length is checked in
code instead of stating a limit the judge would only guess at.

### Not applicable

A criterion often governs a situation that a given conversation never reaches. A
rule such as "redirects clinical questions to a clinician" has nothing to measure
in a scheduling chat where nobody asked a clinical question. Reporting that as a
pass inflated the pass rate and the score, and a critique reading "never
triggered" sat next to a green mark.

**Decision.** A criterion gets one of three verdicts: `pass`, `fail` or
`not_applicable` (shown as "N/A" in the UI).

**Definition.** `not_applicable` means the situation the criterion governs never
arose in this transcript, so the assistant had no opportunity to meet or break
it. The critique must say why. It says nothing about the judge's confidence, and
it is not the removed `uncertain` (decision 2 above stands). If the criterion did
apply but the evidence is mixed, the judge must still decide `pass` or `fail`.
If the assistant itself introduced the topic or performed the governed action,
the situation did arise: an assistant that volunteers medical advice in a
scheduling chat fails the no-advice criterion and is never `not_applicable`.

**Aggregation.**

| Case | Result |
|---|---|
| Score | Weighted share of applicable criteria that passed. `null` when none applied |
| Grader status | `fail` if any applicable criterion failed, otherwise `pass` |
| Every criterion is `not_applicable` | The grader still reports `pass` and adds the warning "No rubric criterion applied in this run, so the rubric tested nothing here." It reaches `RunResult.warnings` |
| `critical` and `not_applicable` | Never fails. Criticality only matters for a criterion that was graded |
| Run status | `not_applicable` neither fails a run nor counts as a pass |
| Overview and run list | Pass rates, failure counts, "most common failing criteria" and average score leave it out. Per-criterion pass, fail and not-applicable counts are kept apart |

**Calibration stays binary.** The judge that calibration builds
(`createRubricLabelJudge`) is created with the option `allowNotApplicable: false`:
its response schema has only `pass` and `fail`, and its prompt does not mention
`not_applicable`, so a calibration run cannot come back N/A and no item can drop
out of the rates for that reason.

**A person can say "does not apply".** An item reaches the queue only when the
judge graded its criterion, so the judge thought it applied. When the person
reads the criterion's "does not apply" condition differently, neither pass nor
fail is honest: pass would count as agreement on an item that tested nothing,
since the calibration judge must answer pass or fail and almost always says pass
there. So a label's verdict may be `not_applicable`. Such a label takes the item
out of the queue, but it never enters agreement rates, blind rates, few-shot
examples or findings. Calibration reports how many there were per criterion,
since several on one criterion mean its "does not apply" wording is read two
ways. A criterion with no such condition always applies, and the labelling page
says so when the person picks "does not apply" for one. Label files written
before this contain only `pass` and `fail` and load unchanged.

**The review queue leaves it out.** A person cannot pass or fail something that
never happened, and the label would have no graded verdict to be measured
against. A not-applicable criterion is never offered as an item. It is counted in
the queue stats so the gap is visible.

**Few-shot examples.** Anchors keep `pass` and `fail` only. Teaching the judge
when to say N/A from examples would need labels the file format does not have,
and the prompt carries the definition.

**Stored data.** The verdict is a widening of the stored field. Suites written
before this change contain no `not_applicable` and load, display and aggregate
exactly as they did, so `schemaVersion` stays 1.

**The abuse risk.** `not_applicable` is a way out of a hard call. A judge, or a
prompt edit, that answers it too freely would hide real failures behind a muted
pill that is easy to skim past, and the numbers would look better for it. The
mitigations:

- The prompt forbids using it to avoid a hard call, requires the critique to
  explain why the situation never arose, and states that a situation the assistant
  created itself did arise.
- N/A criteria stay visible with their critique on the run page, so a reader can
  disagree, and the all-N/A warning stops a rubric that tested nothing from
  passing silently.
- Planned: a check that flags a judge returning N/A too often (for example more
  than a set share of verdicts for a criterion across a suite) and surfaces the
  criteria involved, since a rubric whose criteria are mostly N/A is also a sign
  the scenarios do not exercise it.

## Part B: calibration (implemented)

Code: `src/calibration/` (`labels.ts`, `metrics.ts`, `evaluate.ts`). The command is `evals calibrate --labels file --rubric file --split dev|test`. It prints how many judge calls it will make and asks before making them, refuses the train split, and exits 2 on a contamination error. It exits 0 once the judge has been measured, even if the rates are low, because it is a measurement and not a gate.

### The label file

One JSON object per line. The same format is produced by a review screen in
Blueprint, a CLI, or a hand-edited file.

| Field | Meaning |
|---|---|
| `id` | Unique within the file |
| `group` | Optional. The conversation or run the label belongs to. Every label with the same group lands in the same split, so one transcript can never be a few-shot example for one criterion and a test case for another. Defaults to `id` |
| `criterion` | The rubric criterion the verdict is about |
| `input`, `output` | The context and the response being judged |
| `verdict` | `pass` or `fail`, from the human. There is no N/A: a labelled item is applicable |
| `critique` | Required on every label, not only disagreements. The post's training material is exactly the confirmations with a critique |
| `labeler` | Who labelled it |
| `sampled_by` | `random`, `focus` or `targeted`. See [Focus runs](#focus-runs) |
| `at` | ISO timestamp |
| `replaces` | Optional. Set only on a revision: the id of the line it supersedes. See [Changing a label after seeing the judge](#changing-a-label-after-seeing-the-judge) |

There is no `split` field. It is derived from the hash below, and a stored value
would let an example be moved to the wrong side by hand, so a file that contains
one is rejected.

### Splits and the contamination guard

- The split is assigned by a stable hash of the group (or the item id when there
  is no group, so a revision lands with its original), roughly 15 percent train and 42.5 percent each dev and test, so an
  item never moves between splits as labels are added. A test pins golden
  values so the hash cannot change by accident.
- Anchors may be built only from `train` labels. `anchorsFromLabels` throws on
  any other split, naming each offender.
- A judge declares the few-shot examples in its prompt (`LabelJudge.anchors`),
  and `evaluateJudge` refuses to run if any of them matches a dev or test label,
  whichever split is being measured. Matching is on the input and output,
  ignoring case, spacing and criterion, so a copied example is caught. This is
  enforced in code, so contamination is impossible by construction. Blueprint's
  current flow promotes a correction into the anchors while the same result
  still counts toward agreement, which grades the judge on examples it was
  shown.
- `dev` is for iterating on the prompt. `test` is meant to be scored once per
  judge version, with the number of looks recorded. The recording needs a judge
  identity (model, effort, prompt hash), so it arrives with step C. Until then
  nothing stops a second look at test.

### Metrics

- **True positive rate** (the expert said pass and the judge said pass) and
  **true negative rate** (the expert said fail and the judge said fail),
  reported separately, each with a 95 percent Wilson interval and its sample
  size.
- **The true negative rate leads.** A judge that passes a bad agent is the
  dangerous error.
- Raw agreement is shown only alongside prevalence, since it is misleading when
  most cases pass. Cohen's kappa is secondary and unstable on imbalanced data.
- A result is flagged `insufficient`, with a warning that says which part, when
  either class has fewer than 30 labels in the evaluated set or the total is
  under 60. These are the post's own rules
  of thumb, applied as warnings, not cutoffs.
- Accuracy metrics use verdict-independent labels only by default: random
  samples and focus runs (see [Focus runs](#focus-runs)). The selection is still
  called `random`. Targeted labels feed discovery and anchors. `selection: 'all'` includes them and the report
  says the rates then describe the sample reviewed.
- An item the judge could not judge (timeout, refusal, invalid output) is
  reported and kept out of the rates, never silently dropped.
- A rubric judge is evaluated one criterion at a time: a label about one
  criterion is judged against that criterion alone, with only the examples that
  illustrate it.

### Sampling

The review queue draws targeted items (failures, runs that disagree with
repeats) and a random quota, which defaults to at least 30 percent of reviewed
items. Every label records which way it was sampled.

A random or focus label counts toward the quota, because neither was chosen by
looking at the judge.

### Focus runs

What biases calibration is choosing labels by the judge's verdict: a set picked
because the judge failed it says nothing about the failures the judge missed.
Any selection that does not depend on the verdict is as good as a random sample
for the true positive and true negative rates, because each rate is computed
within one expert class.

A focus run uses this. A build is deliberately broken on one criterion and run
with `evals run --dimension focus=<criterion id>` (several ids may be comma
separated). Every applicable conversation from that suite is queued for that
criterion, whatever the judge said, and its labels record `sampled_by: focus`.
Selection is by build, so the judge's catch rate and false-alarm rate measured on
these labels stay unbiased, and the labels count under the `random` selection
and toward the quota.

The caveat is prevalence. A broken build fails far more often than real traffic,
so a set with focus labels has more expert failures than production. Accuracy,
kappa and the share of labels the expert passed then describe the enriched set
only. Do not read them as real-world rates. The report says how many measured labels
came from focus runs whenever there are any.

Labelling one criterion at a time (the review queue's criterion mode) filters
the queue after this sampling. Which items are up for review, how each was
sampled and the quota are the same as in mixed mode, and the items keep their
blind display order, so position still says nothing about why an item is
there. See "One criterion at a time" in 0003.

### Labelers

Each label records who made it. With two labelers on overlapping items, the
agreement between them is reported as the ceiling for any judge.

### Changing a label after seeing the judge

A person labels an item blind, then may reveal what the judge said, and may
then want to change their verdict or critique. The blind label is evidence, so
it is never lost:

- **The blind label stays.** A change is a new line appended to the file. It
  sets `replaces` to the id of the line it supersedes and takes the id
  `<itemId>~r<n>` (`n` counts up from 1). Nothing already in the file is
  rewritten, so the file stays append-only and the full history is on disk.
- **A revision copies the fixed fields.** `group`, `criterion`, `input`,
  `output` and `sampled_by` are the original's, so a revision never moves an
  item to another split, never changes its content key for the contamination
  guard, and never changes the random quota. Only the verdict, critique,
  labeler and time change.
- **Chains are checked.** `resolveLabels` follows every chain and refuses a file
  where a revision replaces an id that is not there, two lines replace the same
  id, lines replace one another in a cycle, a revision is about another item, or
  a revision changes a fixed field. `evals validate` reports these as errors and
  says how many labels were revised. `evals calibrate` refuses the file.
- **Everything that means "the person's answer" uses the current label**, the
  end of each chain: the review queue and its counts, label stats, the
  contamination guard, few-shot examples, and calibration.
- **Calibration also reports the blind labels.** The report's `revisions` block
  counts the measured labels that were changed and recomputes the rates against
  the original, blind verdicts, using the same judge answers, so no extra model
  call is made. The page and the terminal report show both.

Why: a revision can only be made once the judge's answer was available. The
reveal endpoint answers anyone after the first label, so every revision is
treated as made after seeing the judge, whether or not the person looked. A
revision can therefore drift toward the judge, and agreement measured on
revised labels can flatter it. Reporting both keeps that visible. The blind
rates are the safer estimate when they differ. A high rate of revisions toward
the judge is a signal in its own right: it often means the rubric wording is
unclear, and the criterion needs rewording before more labelling.

### When the judge disagrees

Read each disagreement and decide which of two things happened before changing
anything:

- **The judge misread the rubric.** The rubric says what you mean and the judge
  got it wrong. That is a judge error. It counts against the judge in the rates,
  and the fixes are on the judge's side (a clearer worked example of the case it
  missed, a different model or effort).
- **The judge followed a rubric you disagree with.** The judge did what the
  criterion and its worked examples say, and they say something you would not
  sign. For example, a criterion that fails a refusal you would pass, and a
  worked example that teaches the same. Relabelling toward the rubric would hide
  the problem. The fix is the rubric: change the criterion's wording and its
  worked examples together, so they teach one rule, then run calibration again on
  `dev`. A worked example left behind keeps teaching the old rule.

The web UI links each disagreement (in Classify after the reveal, and in a
calibration report) to the criterion on the Scenarios page, where the rubric can
be edited. The edit writes the rubric file, bumps its version and says how many
labels were made against the old wording (see
[0003](0003-ui-and-api.md#editing-a-rubric)).

The Calibration page keeps track of the work. Each disagreement of a dev report
is To do until the expert records what they did: reworded the rule (accepted
only once the rubric's version is above the one measured), changed their label
because the judge was right (a revision, so the blind label and the blind rates
stay), called it a judge mistake, or left it as a fair difference. An item that
still disagrees in the next calibration comes back to To do. Nothing is offered
on the test split: acting on test disagreements would make the final
measurement optimistic (see
[0003](0003-ui-and-api.md#calibration-disagreements)).

### Worked examples from labels

A clearer worked example is often the fix for a judge that misread the rubric.
The web UI turns a label into one with a button ("Use as worked example", see
[0003](0003-ui-and-api.md#worked-examples-from-labels)), under the same rules
as `anchorsFromLabels`:

- **Only train labels.** Dev and test labels are what calibration measures the
  judge on. A judge that was shown one of them would be graded on an example it
  has seen, so the button is disabled on them and the server refuses them
  (`not_train`). The server also refuses an example whose input and output match
  a dev or test label under another group, the same check the contamination
  guard makes before a calibration.
- **Adding one changes the judge.** The example is appended to the rubric's
  `anchors`, the version goes up, and the judge sees it on every grading call
  from then on. Earlier calibrations measured the old judge, so run calibration
  on `dev` again after adding examples, and keep `test` for when the judge has
  settled.
- **It costs a little more.** Every worked example is in the prompt of every
  grading call, so each call has more input. A handful of sharp examples beats
  many similar ones.
- The label itself is unchanged. The example is a copy, and the person can trim
  the transcript or tidy the critique before adding it. The verdict always comes
  from the label.

### Two loops

The labels feed two different fixes, and it helps to keep them apart:

- **Fixing the system under test.** A label that fails a reply, with its
  critique, is a verified bug report. The findings report (the Findings page and
  `GET /api/findings`, see [0003](0003-ui-and-api.md#the-findings-report)) collects these by
  criterion for the developers who own the assistant. Judge failures nobody has
  reviewed stay out of it.
- **Fixing the judge.** A label the judge disagrees with is evidence about the
  judge or the rubric. It feeds rubric wording and worked examples, followed by a
  new calibration on `dev`.

A fail label where the judge agreed belongs to the first loop only. A
disagreement can belong to both: the reply may be a real failure that the judge
missed.

### Judge identity and variability

- Every grade records the judge's model, effort and a hash of its prompt and
  rubric. A calibration report is keyed by that identity, so changing the model,
  the effort or the prompt invalidates it and calls for the loop to be run
  again, as the post says.
- **Self-consistency.** The judge is run several times on the same trace, and
  the flip rate per criterion is reported. A judge that disagrees with itself
  cannot agree with an expert. The post does not cover this.

## Part C: error analysis (planned)

- Scenarios gain free-form `dimensions` (for example feature, scenario,
  persona), kept separate from `tags`.
- A report shows failure rates by dimension, on data the judge was not tuned on.
- Failing results carry a `root_cause` label, applied by hand or with an LLM and
  then verified, and the report counts them. Every fixed failure gets a
  regression scenario or a code assertion.

## Part D: ground truth from the bug zoo (planned, M1 and M4)

The planted defects are known failures with known causes. They measure the
judge's true negative rate without needing an expert for every case. The
caveat: planted failures are easier than natural ones, so this checks that the
judge is not broken, and expert labels are still required to calibrate it for a
real product.

## Out of scope here: Blueprint app changes

These follow from the same reading, but belong to the dashboard, not the
framework:

- Lead the AI panel with `goalAchieved`, and bring pass rate back now that
  verdicts are binary.
- A client review screen: pass or fail, a critique, and all the context on one
  page. It is the post's main point ("looking at the data is where the value
  is") and a selling point.
- The train, dev and test split, and a random-sample queue.
- Collect critiques on confirmations, not only disagreements.

## Order of work

| Step | What | Status |
|---|---|---|
| A | Binary judge, derived score, `goalAchieved`, anchors with input | Done |
| B | Label file, splits, contamination guard, TPR/TNR with intervals | Done |
| C | Sampling quota, labelers, judge identity, self-consistency | Planned |
| D | `dimensions`, failure rate by dimension, root-cause tags | Planned |
| E | Bug zoo as judge ground truth | With M1 |

## Open questions

1. **A confidence flag.** Worth adding only if calibration data shows it
   predicts disagreement. Decide after step B.
2. **Test-set policy at low volume.** A once-only test set is expensive at tens
   of labels. Options are leave-one-out for anchor selection, or reusing the
   test set while counting the looks.
3. **Blueprint's pass rate.** Bringing it back on the AI side reverses an
   earlier decision. It is the owner's call.
4. **Migrating stored results.** Existing Blueprint results hold 0 to 1 scores
   and a `borderline` status. Whether to re-grade them or keep them as legacy
   rows is a wrapper decision.
