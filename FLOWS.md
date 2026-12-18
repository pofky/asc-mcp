# FLOWS.md

App: asc-mcp
Last amended: 2026-11-16, a brand-new app from bundle id to TestFlight (tasks/0007)

The interface is the agent conversation. The "labels" below are the report's exact text.

Failure contract, every flow (tasks/0005): a tool call that throws returns `isError: true` and text ending in a `Next:` line that says what to do and who does it, the agent (call a named tool) or the person (Apple's website, Xcode, their connection). Built in `src/errors.ts`. A reply that is empty, refused or partial says what was already applied, then the next step. The server instructions tell the agent to follow `Next:` and to tell the person any step only they can do.

## Flow index

| ID | Flow | Entry point | Value delivered | Revenue role | Last amended |
|----|------|-------------|-----------------|--------------|--------------|
| F1 | Preflight loop | "Run a preflight before I submit" | A report that can be trusted, then fixes in the same conversation | Conversion, retention | tasks/0002 |
| F2 | Preflight as first look | A free user asks for an audit | The product shown on the user's own app | Activation | tasks/0002 |
| F3 | A subscriber gets their key | Checkout, `/key`, or `asc_start_trial` | The key, and only in the owner's mailbox | Retention | v1.10.1 |
| F4 | Starting a trial | `asc_start_trial`, or the instructions when a call is refused | 7 days of every tool in the running session | Conversion | tasks/0005, tasks/0010 |
| F5 | A license that is not answered or has ended | Startup, any tool | The truth about the key, and no offer the server would refuse | Retention | v1.10.1 |
| F6 | Creating or changing something on sale | `create_iap`, `create_subscription`, `set_app_price`, `set_app_availability` | A second call before anything customers can see changes | Trust | tasks/0005 |
| F7 | A visitor who does not know the jargon | Landing page `#plain` | What the product does, in plain words | Activation | tasks/0003 |
| F8 | First setup from the page or README | Hero command, README top install block | A connected agent and a running trial, setup finished in the chat | Activation | tasks/0005 |
| F9 | Found through search, an LLM answer or a directory | A search or LLM query, a directory listing, the homepage fastlane link | An honest answer that leads to the install line | Acquisition | tasks/0006 |
| F10 | A brand-new app, bundle id to TestFlight | "Set up my new app com.example.app", `asc_guide topic:first-app` | Bundle id, signing profile, uploaded build and a TestFlight group, with the one website step named when it comes | Activation, conversion (all Pro writes) | tasks/0007 |

---

## F1. Preflight loop

Who: a solo or two-person iOS or macOS developer with a coding agent, just before Submit or just after a rejection.
Goal: "Tell me what will stop this submission, and fix it."
Entry: the agent calls `release_preflight` with `app_id`, and `project_path` if it knows the folder.
Success: `NO BLOCKING ISSUES FOUND: ... This is not a prediction of App Review's decision.`, then the manual steps.

### Steps

| # | Screen | User does | UI element (exact label) | System shows |
|---|--------|-----------|--------------------------|--------------|
| 1 | Chat | Asks for a preflight | `release_preflight` | `## Release Preflight: <app>` |
| 2 | Report | Reads the verdict | `BLOCKED: n failures`, `NOT CONFIRMED: no failures, n could not be checked`, or `NO BLOCKING ISSUES FOUND` | Which version: `Auditing v2.3 (iOS), state PREPARE_FOR_SUBMISSION` |
| 3 | Report | Reads a finding | `FAIL  rule  [scope]`, `Saw:`, `Rule:`, `Fix:` | The tool that fixes it |
| 4 | Chat | Approves the fix | The named write tool, confirm-gated as before | The change |
| 5 | Chat | Re-runs | `release_preflight` | Same shape, fewer findings |
| 6 | Report | Finishes on the website | `### Manual steps Apple keeps on its website` | Deep links |
| 7 | Report | Keeps the record | `Checked <UTC>, v2.3 build 40, rules <date>.` | A line to paste into a Resolution Center reply |

### States on this flow

- No `project_path`: `SKIPPED  project.*  Pass project_path to check privacy manifests and purpose strings.` Does not block, and the clean verdict says `project files not checked`.
- Bad path: `UNKNOWN  manifest.present  [project.*]`, `Saw:  Project rules did not run. Path not found: <path>`. The audit continues, and the verdict is NOT CONFIRMED.
- No built app, or not a Mac: `SKIPPED  built app  <reason>`. Source and plist rules ran. A built app that cannot be read: `UNKNOWN`.
- A read fails: `UNKNOWN  rule`, `Saw:  Apple returned 403. Your key's role may be too low (App Manager or higher).`
- A link blocks robots or times out: `UNKNOWN`, with `Open it in a browser and confirm.`
- Apple rejected the version: selected, with `UNKNOWN  version.rejected` and a link to App Store Connect, because Apple's API does not give the reasons. The verdict stays NOT CONFIRMED until it is resubmitted.
- Folder with no project: `UNKNOWN`, `No Xcode project or source found in <path>`. Folder building other bundle ids: `UNKNOWN`, and no data type checklist from it.
- Several platforms: `## App-wide`, then `## v2.0 (iOS)`, `## v3.0 (macOS)`. Fix lines name the version: `Fix:  update_version_metadata platform MAC_OS, description`. A fix tool called without it refuses, naming both versions, and writes nothing.
- Version already in the review queue with a build Apple marks expired for TestFlight: `WARN  build.attached`, `Saw:  Build <n> shows as expired for TestFlight. This version is already submitted with it, so leave it ...`. Never tells the user to upload a new build, which would mean pulling the submission. On an editable version the same build is `FAIL`, `Upload a new one.`
- Nothing in progress: `No version is being prepared. This audits the live v2.2 (iOS); create_version starts the next one.`
- App Store Connect down, bad app id, no versions: a reply starting `Error:`, with no verdict.
- Rules over 90 days old: `Rule set verified <date>, over 90 days ago. Update asc-mcp.`

## F2. Preflight as first look

Who: a free user with an Apple key and no license.
Goal: see what the paid tool would say about their own app.
Entry: `release_preflight` on the free tier.
Success: the full F1 report, ending with the existing preview footer.

### Steps

| # | Screen | User does | UI element (exact label) | System shows |
|---|--------|-----------|--------------------------|--------------|
| 1 | Chat | Asks for a preflight | `release_preflight` | The full report |
| 2 | Report | Reads the last line | The preview footer from `src/gate.ts` | Calls left, and the price on the first and last |
| 3 | Chat | Re-runs after a fix | `release_preflight` | Spends another of the 5 preview calls |
| 4 | Chat | Runs out, or tries a fix tool | The gate's refusal | Price first, then `asc_start_trial` |

### States on this flow

- A reply starting `Error` gives the preview call back (`safe` in `src/index.ts`).
- An empty reply (no reviews, no beta groups, no builds, one version so nothing to diff) gives it back too and ends `Nothing to show, so this did not use one of your free Pro calls.` (`previewReplyKind` in `src/gate.ts`, 2026-11-04).
- One call costs one preview however long the report is.

## F3. A subscriber gets their key

Who: someone who has paid, on a new machine or having lost the key.
Goal: a working key, with nobody else able to read it.
Entry: the mail sent at purchase, `/success` after checkout, `/key`, or `asc_start_trial` with their address.
Success: the key arrives in the mailbox on the subscription, they paste it in, restart, and `asc_setup_check` says Pro.

### Steps

| # | Screen | User does | UI element (exact label) | System shows |
|---|--------|-----------|--------------------------|--------------|
| 1 | Mail | Reads the mail sent at purchase | `Your asc-mcp Pro license` | The key, and where to put it |
| 2 | `/success` or `/key` | Asks for it again | `Email me my key` | `Check your email` |
| 3 | Chat | Asks the agent | `asc_start_trial` with their address | `This address has a subscription, so its key is sent by email and not returned here. It has been emailed to <address>.` |
| 4 | Client | Pastes it in and restarts | `ASC_LICENSE_KEY`, or the extension's License key field | `asc_setup_check`: License, Pro |

### States on this flow

- Address with no license: the same `Check your email` page, and no mail, so the page says nothing about who subscribes.
- Mail failed: `/key` answers 503, `The email could not be sent`, with an address to write to. `asc_start_trial` says the same in its reply.
- More than 3 requests for one address in 15 minutes: the same page, and no further mail until the window ends.
- A machine that fetched its key before 31 October 2026: `asc_start_trial` still returns the key inline, because its fingerprint is on the row.
- A trial key on a machine whose owner subscribed within 14 days of starting it: nothing to do, `/validate` answers it as the subscription. Later than that, the key ends with the trial, and the gate says `asc_start_trial` emails the paid key.
- Asked for again within a few minutes: `It was already emailed to <address> in the last few minutes.`
- Key saved to `~/.asc-mcp/license.json` while the server is already running, and no key in the client config: the next tool call validates it and Pro applies with no restart. A key in the client config still wins over the file.

Change log: 2026-11-14, found while shipping a new test app. A key saved to `~/.asc-mcp/license.json` mid-session was ignored until a reconnect, so a subscriber stayed free with no reason given; fixed in 94d4fab.

## F4. Starting a trial

Who: a free user with an Apple key.
Goal: every tool for 7 days, with no card, without restarting.
Entry: `asc_start_trial` with their address, usually after a refused call. The refusal leads with the trial, then gives the price ($9/month or $49/year) and one counted link.
Success: `Pro trial started. 7 day(s)`, and the refused call works when retried.

### States on this flow

- During the trial, `review_status` on a version in review or approved (submitted through the tool or on the App Store Connect website): the reply ends, once per session, with `This release is on your free trial, which ends <date>`, what that means for releasing it, and the price with one counted link.

- Again during the trial, on this machine or another one signed in to the same Apple account: the same trial key, `already_started`. Paid rows are checked first, so this never returns a paid key.
- This Apple account has already trialled, or the address once had a paid subscription: `No new trial is available for <address>`, the price, and a checkout link. A second Apple account on the same address may trial: the email is deliberately not an anchor, so nobody can use up a stranger's trial by typing their address.
- A live subscription on the address: F3.
- Daily cap reached: `Trials are temporarily unavailable`, and an address to write to.
- License server unreachable, unreadable or refusing: `no trial was started. Next: retry in a minute`, then the address to write to for a trial set up by hand.

## F5. A license that is not answered or has ended

Who: someone with a key set.
Success: every surface says the same thing, and a paying customer is never sold to.

### States on this flow

- No answer at startup, no earlier verdict here: startup `A license key is set and the license server gave no answer`, instructions say not to offer a price or trial, `asc_setup_check` warns, the gate says `could not be checked`. Startup waits 8 seconds at most.
- The server comes back: the next tool call asks again, at most every 30 seconds, and adopts Pro in the same session.
- No answer, Pro confirmed here within 14 days and not past its expiry plus the 4-day renewal grace: stays Pro. A trial gets no grace.
- Trial ended, or subscription revoked or cancelled and past its period: `Free tier, this license has ended`, instructions say no trial or preview, the gate leads with the price.
- Key not recognized: `This license key was not recognized`, and `/key` to have it emailed again.

## F6. Creating or changing something on sale

Who: anyone whose agent is about to change what customers can buy.
Success: the first call says exactly what would happen and changes nothing, and `confirm: true` does it.

### States on this flow

- `create_iap`, `create_subscription`: `This creates ... at $<price> ... Nothing was changed. Re-run with confirm: true`. Bad arguments are reported first.
- `set_app_price`: a first price needs no confirm, so preflight's fix is one call. Changing an existing price needs it. Negative: `Refusing`. Not a price point: `The nearest is $<price>. Nothing was changed.`
- `set_app_price` when Apple already has a schedule: `Nothing was changed`, the requested price was not applied, and where the person changes it. It no longer shows the requested price as the current one.
- `create_iap`, `create_subscription` after `confirm: true`: `set up (state <Apple's state>)`; `MISSING_METADATA` names `set_iap_review_screenshot`. No price point from Apple: nothing was set, call again or set it on the Pricing page.
- `manage_phased_release` on a version that is not approved or live: refuses, lists the states, points to `review_status`.
- `set_app_availability`: first setup and widening need no confirm. A territory that is on going off needs it. An unknown code: `Nothing was changed: <code> is not a territory`.

## F7. A visitor reads the landing page

Added by `tasks/0003-prd-plain-words-explainer.md`; the toy-store explainer was replaced on 17 Dec 2026 (it talked down to developers who already run Claude Code).

1. Landing page, hero: `Ask your agent to ship your app. It does the App Store part.` with `Start free, no card` and the install command.
2. Next section, eyebrow `Ask it`, heading `Three things to ask on day one`: preflight, build to TestFlight, submit, each with what happens.
3. What it costs: every tool free for 7 days, no card, nothing to cancel.
4. Next section, eyebrow `In your agent`, heading `What it looks like when you ask`: the setup check and trial terminals, then the copyable trial sentence.
5. Pricing: Free and Pro ($49 per year, or $9 per month, both on the Polar checkout), then a comparison with free rivals read 17 Dec 2026, including usage telemetry.
6. Works at 320px with no sideways scroll. With scripts off, the text still reads; only the copy buttons do nothing.


## F8. First setup from the page or README

Who: a developer who has never used an MCP server and has never made an App Store Connect API key.
Goal: a working server in their agent and the trial running, without a command failing on the way.
Entry: the hero button `Start free, no card` (goes to `#setup`), or the README `## Setup (about 5 minutes)`.
Success: `asc_setup_check` says every check is OK, then `Pro trial started`.

### Steps

| # | Screen | User does | UI element (exact label) | System shows |
|---|--------|-----------|--------------------------|--------------|
| 1 | Hero | Reads what is needed, copies the command | `claude mcp add asc-mcp -- npx -y @pofky/asc-mcp`, `Copy` | Line under it: other clients go to step 2 of setup; then paste the Issuer ID in the chat |
| 2 | `#setup` step 1 | Makes the key, downloads the `.p8`, leaves the page open | `Create an App Store Connect API key.` | Where the Issuer ID is on that page |
| 3 | `#setup` step 2 | Adds the server | `claude mcp add ...`, or the JSON line for Cursor, Windsurf, Cline | The agent lists three tools: `asc_setup_check`, `asc_guide`, `asc_connect` |
| 4 | Agent | "connect asc-mcp, my Issuer ID is <uuid>" | `asc_connect` | `Connected to App Store Connect with key <id>. <n> apps in the account.`, `Your key was moved from ~/Downloads/... to ~/.appstoreconnect/private_keys/...`, then 45 tools in the same chat |
| 5 | Agent | Asks for the trial with their email | "start my asc-mcp trial" | `Pro trial started` |

### States on this flow

- Not a UUID (a Key ID, Team ID, empty): `That is not an Issuer ID.` Nothing moved or saved.
- No `.p8` in the standard folder, Downloads or Desktop: where to create one, `Nothing was changed.`
- Several `.p8` files: lists them, asks for `key_path`. Nothing moved.
- A `key_path` not named `AuthKey_<10>.p8`: asks to restore Apple's name (the Key ID is in it).
- Apple 401: `Apple refused this Issuer ID with key <id> (401)`. 403: give the key App Manager. No network or unreadable key: `Could not reach App Store Connect or sign with ...`. All end `Nothing was saved.` and the download stays where it was.
- A key already in `~/.appstoreconnect/private_keys`: that one is used and Downloads is not searched. With `key_path` pointing at a download whose name is already filed, the filed key is used, the download is left in place and the reply says so.
- `key_path` outside Downloads and Desktop: used where it is and its path saved, since other tools may reference it.
- Home not writable: connects for this session, says to run `asc_connect` again after a restart.
- A client that ignores `tools/list_changed`: the reply says to restart once; the restart reads `~/.asc-mcp/credentials.json` and starts connected.
- Terminal path: `npx @pofky/asc-mcp init --write`, `doctor`. A chosen config file that is not valid JSON is left untouched and the block is printed to paste.
- Connected, then a call fails: the failure contract above. A missing or damaged `.p8` names the download page and the restart; a 401 or 403 sends the agent to `asc_setup_check`. `No .p8 found in the standard location.` still prints the `mkdir -p` and `mv` lines.
- A paid user with a key: the refusal says `init --write --license <key>` or `ASC_LICENSE_KEY`, and `/key` if it is lost.
- `/key` after a request: the mail comes from asc-mcp, sender address license@brewist.app, the mail service asc-mcp uses.

Change log: 2026-11-12, tasks/0005. Every reply audited for the next step and who takes it; four replies hid or misstated state and were fixed.
Change log: 2026-11-12, tasks/0004. Installs doubled while trial starts went to zero; every step after setup worked, so the setup itself (terminal, JSON config, restart) moved into the chat.
Change log: 2026-11-04, first-time-user audit. The key folder did not exist on a fresh Mac so the documented `mv` failed; the hero sent "Start free" to pricing and never said an Apple key is needed; the Issuer ID was not located on the site; the role said App Manager in some places and Admin or App Manager in others.

## F9. Found through search, an LLM answer or a directory

Who: a developer, or an agent answering one, looking for a way to automate App Store Connect from an AI agent.
Goal: an accurate answer to their question, then the install line.
Entry: queries like "MCP server for App Store Connect", "fastlane alternative for AI agents", "can an AI agent submit an app to the App Store"; npm, GitHub topics, the MCP registry, Glama, mcpservers.org, PulseMCP; on the homepage, `Coming from fastlane? How asc-mcp covers what deliver and pilot do, for an agent`.
Success: they reach F8 with a correct picture of what still needs a person.

### Steps

| # | Screen | User does | Exact label | System shows |
|---|--------|-----------|-------------|--------------|
| 1 | Search or LLM | Asks | | `/writing/can-ai-submit-app-to-app-store/`, `/writing/fastlane-alternative-for-ai-agents/` or `/writing/upload-app-store-screenshots-from-ai-agent/`, answer in the first paragraph |
| 2 | Page | Reads | `What a person still does` | App record, App Privacy questions, EU trader status, first in-app purchases, Apple's decision |
| 3 | Page | Copies | `claude mcp add asc-mcp -- npx -y @pofky/asc-mcp` | Then F8 |

### States on this flow

- Every page states the four website-only steps the same way as the homepage FAQ and `/writing/app-store-connect-api-limits/`.
- fastlane is described from its own docs (deliver and pilot accept an API key; produce needs an Apple ID). No claim that it shares our limits.
- Directories we cannot edit: Claude plugin directory refuses local servers from unverified organizations (owner); PulseMCP shows the deprecated April entry and has paused changes (email drafted in `launch/pulsemcp-listing-update.txt`).

Change log: 2026-11-12, tasks/0006. asc-mcp did not appear for "MCP server for App Store Connect"; two answer-first pages, search terms in npm, GitHub, registry, README and llms.txt.
Change log: 2026-12-09. Google had indexed only the homepage (sitemap never fetched after 22 Nov); a third entry page for screenshots and metadata, a sitemap.txt, and a Guides section in the README.

## F10. A brand-new app, bundle id to TestFlight

Who: a developer with a new app in Xcode and nothing yet in App Store Connect.
Goal: a build installed through TestFlight, without the Developer portal.
Entry: "set up my new app", or `asc_guide topic:first-app`.
Success: a VALID build assigned to an internal group with the person in it.

### Steps

| # | Screen | User does | UI element (exact label) | System shows |
|---|--------|-----------|--------------------------|--------------|
| 1 | Chat | Names the bundle id | `register_bundle_id` without confirm | `Bundle id <id> is not on this Apple Developer account. ... Confirming registers <id> ...` |
| 2 | Chat | Agrees | `register_bundle_id` with `confirm: true` | `Registered bundle id <id> ... Next: the human creates the app record in App Store Connect (Apps > + > pick this bundle id; the API cannot).` |
| 3 | App Store Connect website | Creates the app record | Apps, +, New App | The app, then `list_apps` returns its id |
| 4 | Chat | Asks for signing | `setup_app_store_signing`, then again with `confirm: true` | A preview naming the distribution certificates, then the profile installed and `ExportOptions.plist` written |
| 5 | Chat | Asks to build and upload | `build_and_archive` (optional `pre_build`: `xcodegen` or `tuist`), `upload_binary` with `confirm: true` | The `.ipa` from this run; the upload reply names the build number to wait for |
| 6 | Chat | Waits | `wait_for_build` with `build_number` | `Build <n> is VALID and ready [<id>]. Attach it with attach_build, build_id <id>.` only for that build |
| 7 | Chat | Sets up TestFlight | `create_beta_group`, `set_beta_test_info`, `invite_beta_tester`, `assign_build_to_group`, each previewed then confirmed | `Created internal beta group "<name>"`, `Added <name> to internal group <id>.`, `Assigned build <n> ... Testers can now install it.` |

### States on this flow

- Bundle id owned by another Apple account: `Another Apple developer account already owns the identifier <id> ... Nothing was registered.` with the account's own prefix suggested.
- Bundle id already on this account: returned as is, `Nothing was changed`, and the next step is the app record.
- No distribution certificate on the account: `no unexpired distribution certificate on the account to put in one`, and the website step to create one.
- Internal tester with a key that cannot read users: `this API key cannot read the account's users ... An Admin key can.` and the website path.
- Called without `build_number`: `Newest listed build <n> is VALID [<id>].`, followed by a warning that it may predate an upload still in progress.

Change log: 2026-12-01, tasks/0008. `pre_build_command` ran any program the model named (a prompt injection could run `sh -c ...`); replaced by `pre_build` with two fixed generator commands.
Change log: 2026-11-16, tasks/0007. A new app's first steps went to the portal or the website, and several replies were wrong on a real app; found and fixed by taking a test app through this flow.

Change log: 2026-12-17, tasks/0010. One trial in fifteen converted: the paywall now leads with the trial, a yearly plan sits beside monthly, and the landing page drops the toy-store explainer. A one-release trial was built and held back by the owner on 18 Dec; the trial stays 7 days.

Change log: 2026-12-18, bug sweep across 16 real apps. F1: an expired build on a version already waiting for or in review is a warning, not a failure (it told two real apps to pull their submissions). review_status names every Apple version state in words, including `Withdrawn from review by you`. Same day, from an adversarial pass on 1.15.0: a misspelled tool argument is refused by name (`Unknown argument "x". This tool takes: ...`) instead of running on defaults; `init` refuses a non-UUID Issuer ID or malformed Key ID and updates the existing asc-mcp entry instead of adding a second; `asc_setup_check` fails a malformed ID or an unreadable .p8 before trying Apple; a nonexistent app_id gets `No app with id <id> in this account.` from every tool; create_version, create_iap and create_subscription check the number, product ID and app before offering confirm; sales_report refuses a date with no report yet.
