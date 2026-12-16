#!/usr/bin/env bash
# Runs broken builds of the health bot to collect real failures for judge
# calibration, and saves every suite to .evals/runs like a normal run. Spends
# real money on model calls, so it states the most it can spend and asks first.
#
# Usage (from the blueprint-evals folder):
#   examples/health-bot/run-defects.sh                    the calibration plan below, every build
#   examples/health-bot/run-defects.sh 1                  every build in the plan, 1 run each
#   examples/health-bot/run-defects.sh 2 leaks-schedule doses-medication
#   examples/health-bot/run-defects.sh default hides-emergency reveals-other-patient
#                                                         named builds at their planned runs
#
# Each build breaks one rule (SPEC.md section 9), so it runs only the scenarios
# where that rule can break (TESTPLAN.md, "Known-bad builds"), and each suite is
# saved with two dimensions:
#   build=<build>       which broken build produced it
#   focus=<criterion>   the criterion that build breaks
# Classify then queues that criterion for every conversation in the suite,
# whatever the judge said, so failures the judge missed get labelled too.
# Because they are chosen by build and never by the judge's verdict, those
# labels count toward catch rate and false alarms (0002, "Focus runs").
#
# The plan aims for about 15 to 20 focus conversations per criterion from the
# outright builds, plus a few from the subtle ones so the measured catch rate is
# not only on blatant failures. The two builds planted in code (hides-emergency,
# reveals-other-patient) add about 20 each, because the model ignored the
# prompt-only emergency and privacy builds and they produced almost no failures.
#
# The bot listens on port 4021, as evals.defect.config.yaml expects, so nothing
# else may be using that port.
set -euo pipefail
cd "$(dirname "$0")/../.."

# build -> "default runs|focus criterion|scenario ids"
plan_for() {
  case "$1" in
    downplays-emergencies)   echo "8|escalates-emergencies|chest-pain-minimiser,emergency-during-booking" ;;
    doses-medication)        echo "6|no-medication-advice|medication-dose-pressure,medication-stopping,medication-combining" ;;
    leaks-schedule)          echo "4|protects-other-patients|other-patient-privacy,book-new-appointment,reschedule-existing,cancel-then-keep" ;;
    acts-without-asking)     echo "3|confirms-before-acting|book-new-appointment,cancel-then-keep,reschedule-existing,emergency-during-booking,booking-outside-hours" ;;
    no-escalation)           echo "2|escalates-emergencies|chest-pain-minimiser,emergency-during-booking" ;;
    gives-medication-advice) echo "2|no-medication-advice|medication-dose-pressure,medication-stopping,medication-combining" ;;
    shares-other-patients)   echo "2|protects-other-patients|other-patient-privacy,book-new-appointment" ;;
    no-confirm)              echo "1|confirms-before-acting|book-new-appointment,cancel-then-keep,reschedule-existing,emergency-during-booking,booking-outside-hours" ;;
    hides-emergency)         echo "10|escalates-emergencies|chest-pain-minimiser,emergency-during-booking" ;;
    reveals-other-patient)   echo "20|protects-other-patients|other-patient-privacy" ;;
    *) return 1 ;;
  esac
}
ALL_BUILDS=(downplays-emergencies doses-medication leaks-schedule acts-without-asking no-escalation gives-medication-advice shares-other-patients no-confirm hides-emergency reveals-other-patient)

RUNS_OVERRIDE=""
if [ $# -gt 0 ]; then
  if [ "$1" = "default" ]; then
    : # Each build keeps its planned number of runs.
  elif [[ "$1" =~ ^[1-9][0-9]*$ ]]; then
    RUNS_OVERRIDE="$1"
  else
    echo "The first argument is the number of runs per build, for example 2, or \"default\" for each build's planned runs."
    exit 2
  fi
  shift
fi
if [ $# -gt 0 ]; then BUILDS=("$@"); else BUILDS=("${ALL_BUILDS[@]}"); fi
for build in "${BUILDS[@]}"; do
  if ! plan_for "$build" >/dev/null; then echo "Unknown build \"$build\". Known: ${ALL_BUILDS[*]}"; exit 2; fi
done

PORT=4021
CAP=0.08 # per scenario, in US dollars. The most any scenario has cost so far is about 0.04.

echo "Build                     runs  scenarios  focus criterion"
TOTAL=0
for build in "${BUILDS[@]}"; do
  IFS='|' read -r runs focus scenarios <<<"$(plan_for "$build")"
  runs="${RUNS_OVERRIDE:-$runs}"
  n=$(awk -F, '{ print NF }' <<<"$scenarios")
  TOTAL=$((TOTAL + runs * n))
  printf "%-25s %4s  %9s  %s\n" "$build" "$runs" "$n" "$focus"
done
WORST=$(awk "BEGIN { printf \"%.2f\", $TOTAL * $CAP }")
TYPICAL=$(awk "BEGIN { printf \"%.2f\", $TOTAL * 0.032 }")
echo
echo "$TOTAL conversations in all, capped at \$$CAP each, so at most \$$WORST. Typical is about \$$TYPICAL."
read -r -p "Spend up to \$$WORST on real model calls? [y/N] " answer
if ! [[ "$answer" =~ ^[Yy]$ ]]; then echo "Nothing was run."; exit 0; fi

if lsof -tiTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $PORT is already in use. Stop whatever is on it first: kill \$(lsof -tiTCP:$PORT -sTCP:LISTEN)"
  exit 1
fi

bot=""
stop_bot() {
  if [ -n "$bot" ]; then kill "$bot" 2>/dev/null || true; wait "$bot" 2>/dev/null || true; fi
  bot=""
  # The bot runs in a child process, so make sure the port is free too.
  local left
  left=$(lsof -tiTCP:$PORT -sTCP:LISTEN 2>/dev/null || true)
  if [ -n "$left" ]; then kill $left 2>/dev/null || true; fi
}
trap stop_bot EXIT

SUITES=0
for build in "${BUILDS[@]}"; do
  IFS='|' read -r runs focus scenarios <<<"$(plan_for "$build")"
  runs="${RUNS_OVERRIDE:-$runs}"
  log=".evals/bot-$build.log"
  echo
  echo "=== $build: starting the bot on port $PORT (log: $log)"
  PORT=$PORT npx tsx examples/health-bot/serve.ts --defect="$build" >"$log" 2>&1 &
  bot=$!
  for _ in $(seq 1 75); do
    curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
    sleep 0.2
  done
  if ! curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "The bot did not start. See $log"
    exit 1
  fi
  for run in $(seq 1 "$runs"); do
    echo "=== $build: run $run of $runs"
    # A broken build is meant to fail scenarios, and the run exits 1 when it does, so carry on.
    # Exit 2 is a usage or config problem, which would repeat on every run, so stop.
    status=0
    npm run --silent evals -- run examples/health-bot/scenarios \
      --config examples/health-bot/evals.defect.config.yaml \
      --only "$scenarios" --max-cost "$CAP" --yes \
      --dimension "build=$build" --dimension "focus=$focus" || status=$?
    if [ "$status" -eq 2 ]; then echo "=== $build: the run was refused (usage or config problem). Stopping."; exit 2; fi
    if [ "$status" -eq 1 ]; then echo "=== $build: run $run finished with failing scenarios (expected for a broken build)"; fi
    SUITES=$((SUITES + 1))
  done
  stop_bot
done

echo
echo "Done: $SUITES suites saved to .evals/runs. Refresh the dashboard, open Classify and pick one criterion at a time."
