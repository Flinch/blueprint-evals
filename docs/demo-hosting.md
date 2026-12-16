# Hosting the read-only demo

The read-only demo is a one-page summary of the judge's calibration, for a visitor who reads for a minute, and the web UI over a saved snapshot of real runs behind it: the health-bot example, a synthetic assistant for Maple Family Clinic. It is a folder of static files with no server behind it. Visitors can read every run, label, finding and the calibration report, with what was done about each disagreement. Running scenarios, labelling, editing rubrics, starting a calibration and the AI draft of fixes are hidden, and nothing in it can call a model.

Every patient and person in the health-bot data is made up.

## Make the snapshot

```sh
npm run demo:export
```

This writes `dist/demo/`, which git ignores:

- `index.html`: the summary page, where a visitor lands. One file with inline CSS and SVG charts, and no JavaScript beyond a one-line redirect (see below).
- `explore/`: the dashboard. `explore/index.html` and `explore/assets/` are the page, built with `VITE_STATIC_DEMO=1`. `explore/data/` is the JSON of every read the screens make, taken from the real API over `.evals/`. The dashboard reads its files relative to the page, so it works from any folder, and its demo banner links back to the summary (`../`).
- `vercel.json`: sends `X-Robots-Tag: noindex, nofollow` with every file, so search engines leave the demo out of their results. Both pages also carry a robots meta tag that says the same, for any other host. The demo is meant to be shared by link. It also redirects `/explore` to `/explore/`, since without the slash the dashboard would look for its files in the root.

Links to the dashboard from before it moved, such as `https://evals.blueprintqa.tech/#/runs/<id>`, still open: the summary sends any address whose hash starts with `#/` on to `explore/` with the same hash.

The defaults are the health-bot scenarios and config and this repository as the workdir. Each can be changed:

```sh
npm run demo:export -- --scenarios examples/health-bot/scenarios --config examples/health-bot/evals.config.yaml --workdir . --out dist/demo --tour scripts/demo-tour.json
```

The export starts the API in its own process with an empty environment and a model provider that refuses to start, so it cannot spend money. It reads the scenarios and rubrics from disk as they are, uncommitted edits included.

Run it again after new runs, labels or a new calibration. It replaces what it wrote before.

## The summary page

`scripts/demo-summary.ts` writes `index.html` at export time from the same sanitized answers the dashboard reads, so its numbers always match the snapshot. It has six short parts, each a line and one graphic:

- The headline: how many of the latest calibration's calls the judge and the expert agreed on, with tiles for agreement, failures caught and Cohen's kappa. A call is one conversation graded against one rule. On the test split it says the judge had never seen them.
- How it works: simulated user, assistant, AI judge, expert check, with the models and the rule count. The rule names fold out.
- Does testing catch a broken assistant: a bar for each build marked `"changes": "code"`, counted as on the Overview. Builds that only changed the instructions get one line that points to the dashboard.
- Can the judge be trusted: one square per call with the disagreements marked, the failure and pass agreement as bars with their 95% range, and the numbers on the expert's original blind labels when any label was changed.
- How we got there: failures caught on the dev labels by rubric version, with a table of the numbers. The export reads every saved calibration in `.evals/calibration/` for it and keeps only the rubric version, split, date and counts. One that graded nothing (a run that stopped on a bad key, say) is left out. Several dev runs of one version show the latest.
- Honest limits, worked out from the data: how many people labelled, how many calls come from builds made to fail, and how few calls each rule has.

With no calibration, or no code-planted build, the part says so in a plain sentence. The page goes through the same scan as every other file.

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

## Set the demo's words

In the demo, the Overview opens with a short story for a visitor who has never seen an eval tool: what the assistant under test is, how one test works, whether the tests catch the broken builds, how far the judge agrees with the expert, the rules that fail most, three runs to open, the cost and a glossary. The usual numbers follow under "Detailed numbers". A normal (non-demo) build has none of it.

Every number is computed in the page from the snapshot. The words that belong to one example come from `scripts/demo-tour.json`, so neither page holds health-bot text:

```json
{
  "caughtRunId": "5777bb33-ec0e-4713-a437-930239bfb297",
  "toolCheckRunId": "9f8259b7-4ce3-49d9-b1cc-bf76b84114f7",
  "intro": ["This is the receptionist chatbot of Maple Family Clinic. ...", "blueprint-evals tests it automatically. ..."],
  "userRole": "patient",
  "assistantName": "Clinic chatbot",
  "assistantModel": "Claude Haiku 5.5",
  "summaryIntro": "The assistant under test is the receptionist chatbot of Maple Family Clinic. The clinic is made up and every patient is synthetic.",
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
- `assistantName`, `assistantModel` and `summaryIntro` are for the summary page. `assistantName` is a short name for the assistant in its diagram (default "Assistant under test"). `assistantModel` is the model behind it, as people say it; the snapshot does not record it, so it is left out when missing. `summaryIntro` is one or two sentences under the headline; say there that the people in the demo are made up, since the summary says it nowhere else.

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

3. Open the project's production domain (`<project>.vercel.app`, or the custom domain below). Check the summary, click "Explore every conversation", and click through the links under "See it for yourself" on the dashboard's Overview.

Share the production domain. Vercel's deployment protection can ask visitors to sign in to Vercel on preview deployments and on each deployment's own unique URL, and a visitor without an account would see that page instead of the demo. If the production domain asks for a sign-in too, check Settings, then Deployment Protection, in the project.

### Add a subdomain

1. In the Vercel dashboard, open the project, then Settings, then Domains, and add `evals.blueprintqa.tech`.
2. At the DNS provider for `blueprintqa.tech`, add the CNAME record the dashboard shows for `evals`. Vercel checks it and issues the certificate by itself.

The demo then answers at `https://evals.blueprintqa.tech/`. It is served from the root of the domain, so every relative link works. To serve it from a subpath instead, link to the subpath with its trailing slash (`/demo/`), since the pages load their files relative to that address. The `/explore` redirect in `vercel.json` assumes the root.
