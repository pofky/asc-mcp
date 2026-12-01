# Autonomous Run - build-archive-pre-build-allowlist

**When:** 2026-12-01 03:40 local
**Branch:** autopilot/2026-12-01-0255-build-archive-pre-build-allowlist
**Commit:** 4b588d4
**Source:** autonomous-backlog.md item (line 7), tasks/0008

## Problem solved
`build_and_archive` ran any argv the model put in `pre_build_command`, so a prompt injection (review text, repo files, a web page) could run `sh -c ...` on the developer's Mac. Now only `xcodegen generate` or `tuist generate --no-open` can run.

## Approach
- New `pre_build: "xcodegen" | "tuist"` (zod enum from `PRE_BUILD_NAMES`), mapped to fixed argv in `PRE_BUILD_COMMANDS` (src/tools/local-build.ts). One table feeds the schema, descriptions and messages.
- `pre_build_command` stays in the schema only so old agents get a refusal with a Next line. It is accepted when it equals one fixed argv exactly. Non-lists, disagreeing values and anything else are refused before anything runs (not even the xcrun lookup).
- Out-of-list `pre_build` (e.g. `toString`) refused at runtime for clients that skip schema checks.
- Generator runs with PATH stripped of relative/empty entries (architect finding), so a file named xcodegen in the project folder cannot stand in.
- Tool description, guide, README, USER_GUIDE now say a build still runs the project's own scripts and generator hooks: build only projects you trust.
- PRD step 3 (openWorldHint on this tool only) dropped; reason in PRD Amendment A1. Spec default is already true; a deliberate per-tool openWorldHint is a separate change.
- Folded into the unpublished v1.14.1 RELEASE_NOTES entry, so the operator's planned 1.14.1 release carries the fix.

## User journey / flow
An agent building a generated project passes `pre_build: "xcodegen"`; reply says "Ran xcodegen generate before building." An agent sending `pre_build_command: ["sh", ...]` gets "Error: build_and_archive no longer runs a free-form pre_build_command ... Nothing was run or built." with a Next line.

## Files changed
- src/tools/local-build.ts - fixed command table, refusal paths, sanitised PATH
- src/index.ts - `pre_build` enum, old param marked removed, honest description
- src/tools/guide.ts, USER_GUIDE.md (regenerated), README.md, FLOWS.md (step 5 + change log) - new parameter and trust note
- RELEASE_NOTES.md - Security section in v1.14.1
- tasks/0008 - Amendment A1
- tests/new-app-pipeline.test.ts - 17 new cases (8 hostile argv, non-list, empty, disagreeing, 3 bad enum values, PATH, tuist, legacy accept)

## Tests
- 17 new tests; on the old source they fail (red), on the new source they pass.
- Full suite: 774 passing / 0 failing; tsc clean. Run via `autopilot heavy run`.
- Not run: Node 18 engines floor (PRD verification asks for it; do it at release).

## Gates cleared
- completeness: FAIL on first pass (USER_GUIDE stale, step 3 unrecorded); both resolved (docs regenerated, Amendment A1). Report: completeness-2026-12-01-0008.md
- ui_slop: N/A (no UI)
- legal: N/A (no legal docs, privacy or payments touched; release-note claim is factual)
- architect review: pass after fixes. MUST-FIX 1 (USER_GUIDE) done. MUST-FIX 2 (disclosure timing) handled by folding into 1.14.1 and the push rule below. SHOULD-FIX 1-5 all done.

## How to verify
1. `git checkout autopilot/2026-12-01-0255-build-archive-pre-build-allowlist`
2. `autopilot heavy run --name "asc-mcp: tests" -- npx vitest run tests/new-app-pipeline.test.ts`
3. Expected: 32 pass.

## Follow-ups
- Disclosure: tasks/0008 (on local master, commit 1ba3302, not pushed yet) describes a working exploit against published 1.14.0 in a public repo. Merge this branch and push master only in the same sitting as the 1.14.1 npm publish.
- At release: run the suite on Node 18; drive the published build with `pre_build_command: ["sh","-c","touch /tmp/asc-pwned"]` and confirm refusal and no file; re-run security scanner to mark CRITICAL 1 RESOLVED.
- Optional: set openWorldHint deliberately for every tool in tool-meta.ts, with a test.
