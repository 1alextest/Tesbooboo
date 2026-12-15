#!/usr/bin/env bash
# Isolated Git counterexample; no network, production or product checkout mutations.
# Reproduces the relevant upstream path-selection logic, not its full CLI.
set -eu
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
cd "$D"
git init -q -b main
git config user.email qa@example.invalid
git config user.name 'QA fixture'
mkdir -p ordinary protected
printf 'alpha\nbeta\ngamma\n' > ordinary/input.txt
git add .
git commit -qm base
git switch -qc candidate
git mv ordinary/input.txt protected/input.txt
git commit -qm rename
git diff --name-status main...candidate
node -e 'const cp=require("node:child_process"); const rows=cp.execFileSync("git",["diff","--name-status","main...candidate"],{encoding:"utf8"}).trim().split("\n"); const legacy=rows.some(r=>{const [kind,path]=r.split("\t");return kind.startsWith("D")||path.startsWith("protected/")}); const both=rows.some(r=>r.split("\t").slice(1).some(p=>p.startsWith("protected/"))); if(legacy||!both) process.exit(1); console.log(JSON.stringify({legacyEscalates:legacy,bothPathsEscalate:both}));'
H1=$(git rev-parse candidate)
printf 'extra\n' >> protected/input.txt
git commit -qam 'change after review'
H2=$(git rev-parse candidate)
test "$H1" != "$H2"
printf 'reviewed head changed: true\n'
git switch -q main
git merge --no-ff --no-commit candidate >/dev/null 2>&1
git diff --cached --name-status
git merge --abort
test -z "$(git status --porcelain)"
printf 'fixture clean after merge abort: true\n'
