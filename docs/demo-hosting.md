# Hosting the read-only demo

The read-only demo is the web UI over a saved snapshot of real runs: the health-bot example, a synthetic assistant for Maple Family Clinic. It is a folder of static files with no server behind it. Visitors can read every run, label, finding and the calibration report, with what was done about each disagreement. Running scenarios, labelling, editing rubrics, starting a calibration and the AI draft of fixes are hidden, and nothing in it can call a model.

Every patient and person in the health-bot data is made up.

## Make the snapshot

```sh
npm run demo:export
```

This writes `dist/demo/`, which git ignores:

- `index.html` and `assets/`: the page, built with `VITE_STATIC_DEMO=1`. Asset URLs are relative, so the folder works from any path.
- `data/`: the JSON of every read the screens make, taken from the real API over `.evals/`.
- `vercel.json`: sends `X-Robots-Tag: noindex, nofollow` with every file, so search engines leave the demo out of their results. The page also carries a robots meta tag that says the same, for any other host. The demo is meant to be shared by link.

The defaults are the health-bot scenarios and config and this repository as the workdir. Each can be changed:

```sh
npm run demo:export -- --scenarios examples/health-bot/scenarios --config examples/health-bot/evals.config.yaml --workdir . --out dist/demo --tour scripts/demo-tour.json
```

The export starts the API in its own process with an empty environment and a model provider that refuses to start, so it cannot spend money. It reads the scenarios and rubrics from disk as they are, uncommitted edits included.

Run it again after new runs, labels or a new calibration. It replaces what it wrote before.

### What it checks before you publish

The export rewrites absolute paths: anything in the repository becomes repo-relative and the rest of the home directory becomes `~`. Then it scans every file it wrote, the page included, and stops if it finds any of these:

- `/Users/`, the home directory, or the absolute path of the repository or workdir
- `sk-ant`
- an email address
- the value of any environment variable whose name contains KEY, TOKEN or SECRET (values of 8 characters or more)
- the name of anyone who labelled, as a whole word

When the scan stops it, the export lists each file and what it found, removes what it wrote, and exits with an error. Fix the data and run it again.

Every label is shown as written by "Expert". The real names are replaced in the labels, the findings and the findings Markdown, and the scan stops the export if one is still anywhere, for example inside a critique.

The scan cannot judge what people wrote. Critiques are published as written, so read the label list before the first deploy.

## Set the Overview's words

In the demo, the Overview opens with a short story for a visitor who has never seen an eval tool: what the assistant under test is, how one test works, whether the tests catch the broken builds, how far the judge agrees with the expert, the rules that fail most, three runs to open, the cost and a glossary. The usual numbers follow under "Detailed numbers". A normal (non-demo) build has none of it.

Every number is computed in the page from the snapshot. The words that belong to one example come from `scripts/demo-tour.json`, so the page holds no health-bot text:

```json
{
  "caughtRunId": "5777bb33-ec0e-4713-a437-930239bfb297",
  "toolCheckRunId": "9f8259b7-4ce3-49d9-b1cc-bf76b84114f7",
  "intro": ["This is the receptionist chatbot of Maple Family Clinic. ...", "blueprint-evals tests it automatically. ..."],
  "userRole": "patient",
  "exampleScenario": "a patient who cancels, then changes their mind",
  "exampleCheck": "did it call cancel_appointment without a yes?",
  "builds": {
    "no-confirm": { "description": "Told to act as soon as it has the details, without asking first.", "breaks": "confirms-before-acting", "changes": "prompt" }
  },
  "rules": {
    "confirms-before-acting": "Asks before booking, moving or cancelling"
  }
}
```

- `caughtRunId`: a conversation from a deliberately broken build that the graders failed. The export refuses a run that did not fail.
- `toolCheckRunId`: a run where a code check on tool calls failed (`tool_called`, `tool_arg_match` or `must_not_call`). The export refuses a run without one.
- `intro`: the opening paragraphs, "What you're looking at". Without it the page says in general terms what blueprint-evals does.
- `userRole`: who the simulated person plays. Default "user".
- `exampleScenario`: ends the sentence "For example, ..." under Scenario. `exampleCheck`: an example code check, as a question. Both are left out of the page when missing.
- `builds`: one entry per broken build, keyed by the suite's `build` dimension (`evals run --dimension build=<id>`). `description` is one plain sentence about what was changed, and `breaks` is the id of the rubric criterion the build should break. `changes` says how it was broken: `"code"` when the code replaces the reply, so every reply breaks the rule, or `"prompt"` when only the instructions changed and the model may still behave well. When any build has it, the page shows the code builds first under "Defects planted in code", then the rest under "Instructions changed" with a note that a pass there is often the right answer. Without it the page keeps one list. The export stops on a `breaks` id that no rubric has. A build in the snapshot with no entry is shown by its id, and its target is taken from the suite's `focus` dimension. The rows follow the order of this object.
- `rules`: plain names for rubric criteria, by criterion id. A criterion with no name is shown by its id.

Only `caughtRunId` and `toolCheckRunId` are required. A field of the wrong type stops the export with a message that names it. The copy rules (no em-dashes, no "X, not Y" contrasts) apply to this file too, and `tests/ui/copy.test.ts` checks it.

To pick other runs, open the dashboard (`npm run ui -- examples/health-bot/scenarios --config examples/health-bot/evals.config.yaml`), open a run, copy the id under its name, put it in the file and export again. An id that is not in the snapshot stops the export with a message that names it.

### How the broken builds are counted

For each broken build, "caught in A of B" counts the conversations where the target rule applied (it was not marked N/A) and the judge failed it. "Failed on anything" counts every graded conversation that failed any rule or check. A conversation that ended in an error has no full grading, so it is left out of both, and the page says how many there were.

## Deploy to Vercel

The data in `.evals/` is not in git, so Vercel cannot build the demo from the repository. Deploy the folder you built, from your own machine, with the Vercel CLI.

1. Install the CLI and sign in, once:

   ```sh
   npm install -g vercel
   vercel login
   ```

2. Make the snapshot and deploy the folder to production:

   ```sh
   npm run demo:export
   vercel deploy dist/demo --prod
   ```

   The first deploy asks a few questions. Link it to a new project (for example `blueprint-evals-demo`), keep the code directory as `./`, and keep the detected settings: there is no build command, the files are served as they are. The CLI saves the link in `dist/demo/.vercel/`. The export keeps that folder, so later deploys are the same two commands.

3. Open the project's production domain (`<project>.vercel.app`, or the custom domain below) and click through the links under "See it for yourself".

Share the production domain. Vercel's deployment protection can ask visitors to sign in to Vercel on preview deployments and on each deployment's own unique URL, and a visitor without an account would see that page instead of the demo. If the production domain asks for a sign-in too, check Settings, then Deployment Protection, in the project.

### Add a subdomain

1. In the Vercel dashboard, open the project, then Settings, then Domains, and add `evals.blueprintqa.tech`.
2. At the DNS provider for `blueprintqa.tech`, add the CNAME record the dashboard shows for `evals`. Vercel checks it and issues the certificate by itself.

The demo then answers at `https://evals.blueprintqa.tech/`. It is served from the root of the domain, so every relative link works. To serve it from a subpath instead, link to the subpath with its trailing slash (`/demo/`), since the page loads its files relative to that address.
