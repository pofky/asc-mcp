# asc-mcp

> **Ask your agent to ship your iOS app, from a new bundle id to App Store review.** asc-mcp is an App Store Connect MCP server with 45 tools. Your agent registers the bundle id, creates the signing profile, archives and uploads the build, sets up TestFlight, writes the metadata, age rating and screenshots, creates in-app purchases, then submits and releases. Before you submit, it audits the version and summarizes your reviews. When Apple's API cannot do a step, you hear about it before you reach it. It also comes with 6 slash-command workflows and a bundled Claude Skill. If you have been looking for a fastlane alternative for AI agents, this is it.

A brand-new app's first steps happen in the chat too: bundle id, App Store signing profile, TestFlight groups and internal testers. We built this by taking a real new iOS app from bundle id to TestFlight through asc-mcp itself, so every Apple trap we hit is either fixed or named in the reply. Creating the app record stays on Apple's website, and `asc_guide` tells you when you get there.

[asc-mcp.pages.dev](https://asc-mcp.pages.dev) &middot; [npm](https://www.npmjs.com/package/@pofky/asc-mcp) &middot; [Pricing: 7-day free trial, then $9/month, VAT included (sales tax added in the US, Canada and India)](https://asc-mcp.pages.dev/#pricing)

**Claude Desktop, one click:** download the latest [`asc-mcp.mcpb`](https://github.com/pofky/asc-mcp/releases/latest) and open it. Claude asks for your Issuer ID and lets you pick your `.p8` in a file picker. No JSON to edit, no restart.

**Everything else** (Claude Code, Cursor, Windsurf, Cline): add the server, then finish setup in the chat.

```bash
claude mcp add asc-mcp -- npx -y @pofky/asc-mcp   # Claude Code. Other clients: the JSON block under "Manual config"
```

Create an API key at [App Store Connect > Integrations](https://appstoreconnect.apple.com/access/integrations/api) and download it, then tell your agent: **"connect asc-mcp, my Issuer ID is <the UUID on that page>"**. It calls `asc_connect`, which finds the downloaded `.p8`, files it in Apple's standard folder, tests it against Apple and unlocks every tool in the same chat. You do not need a terminal, a config file or a restart. (`npx @pofky/asc-mcp init --write` does the same from a terminal.)

Then ask your agent: **"start my asc-mcp trial, my email is you@example.com"**. All 45 tools unlock for 7 days. There is no card and nothing to cancel. The trial starts in the chat you are already in, so whatever you were blocked on works on your very next call. If you keep it, Pro is $9 a month (VAT included; in the US, Canada and India sales tax is added at checkout). Six tools stay free for good, and two of those (the setup check and the playbook) need nothing but Node. The Pro tools that only read (reviews, sales, builds, TestFlight groups, preflight, briefing, keywords, competitors, metadata diff, release notes) also work 5 times in total on your machine with no license, so you can see them on your own app first.

### In plain words

Say you made a toy and you want it on the shelves of a giant toy store, the App Store. The store has a strict office. Before your toy gets a place on the shelf, you fill out a lot of forms, add pictures, set a price and wait while someone checks it all. Forget one thing and they say "no, try again", and a few days are gone.

asc-mcp is a helper robot for that office. It works through your AI assistant, so you just say what you want:

- **"How is my toy doing?"** It tells you whether the store said yes or no, and with Pro, what people wrote about your toy.
- **"Is my toy ready?"** It checks your forms first, like a teacher reading your homework before you hand it in: "You forgot a picture, and this link is broken."
- **"Fix it for me."** It fills in forms, adds pictures and sets prices. Before a big move, like changing a price or handing your toy to the store, it stops and asks: are you sure?

Checking whether the store said yes or no is free, with no time limit. Everything else is free for 7 days with no card, then $9 a month, VAT included (sales tax is added in the US, Canada and India). The robot checks your homework. The store still makes the call.

For the grown-ups: the toy is your app, the office is App Store Connect, and the robot is an MCP server running on your own computer.

| You say | What happens |
|---------|-------------|
| "Run a preflight check on my app" | Audits metadata, character limits, screenshots and build status, and says plainly when a check could not run. |
| "Give me a morning briefing" | Summarizes all your apps: who's in review, who got rejected, new low-rating reviews, action items. |
| "Generate release notes from my git history" | Reads commits since last tag, categorizes them, and gives you structured data to write "What's New" text. |
| "Is my app in review?" | Exact review state with context ("typical time: 24-48 hours") |
| "Show me 1-star reviews" | Customer reviews filtered by rating, territory, sorted by date |
| "What were my downloads this week?" | Sales and revenue summary by territory |

Ask in the chat you are already in. You do not have to open the portal.

## What Makes This Different

We maintain the successor to [JoshuaRileyDev/app-store-connect-mcp-server](https://github.com/JoshuaRileyDev/app-store-connect-mcp-server) (archived Feb 2026). Same API surface, plus more, from a different angle.

A server that wraps Apple's API one endpoint per tool hands your agent hundreds of tools to sort out. This one gives it 45 tools that each finish a job, plus 6 slash-command Prompts and a Claude Skill. The read tools summarize and audit; the Pro control tools actually drive App Store Connect, from editing metadata to submitting and releasing, with the same API key. Two tools use MCP Sampling: your own client's model does the LLM work, so this server adds no cost of its own.

**Why full control is possible without fastlane:** per [fastlane's docs](https://docs.fastlane.tools/app-store-connect-api/), `deliver` and `pilot` can authenticate with an App Store Connect API key, the same kind of key this server uses with your `.p8`. The release steps you would script with them are tools here, no Ruby toolchain required. The only step that needs your Mac is building and signing the binary, which `build_and_archive` and `upload_binary` drive via Xcode.

## Setup (about 5 minutes)

**You need:** an Apple Developer account, Node 18 or newer, and an AI coding app that supports MCP (Claude Code, Claude Desktop, Cursor, Windsurf, Cline or any other MCP client). MCP is the standard way these apps plug in extra tools; asc-mcp is one of those tools, and it runs on your own computer.

**Step 1. Create an App Store Connect API key.** Open [App Store Connect > Integrations > App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api) and generate a key with the Admin or App Manager role. From that same page you need two things:

- **The `.p8` file.** Click **Download**. Apple lets you download it only once, so keep it safe. Its name, `AuthKey_XXXXXXXXXX.p8`, contains the Key ID.
- **The Issuer ID.** The UUID shown at the top of the page, with a copy button next to it.

**Step 2. Add the server to your agent.** In Claude Code:

```bash
claude mcp add asc-mcp -- npx -y @pofky/asc-mcp
```

In Cursor, Windsurf, Cline or Claude Desktop, add the block under "Manual config" below; the `env` part can stay out. Start a new chat. asc-mcp shows three setup tools until it is connected.

**Step 3. Connect in the chat.** Tell your agent: "connect asc-mcp, my Issuer ID is <the UUID>". It calls `asc_connect`, which looks for `AuthKey_*.p8` in `~/.appstoreconnect/private_keys`, `~/Downloads` and `~/Desktop`, moves it into `~/.appstoreconnect/private_keys` (Apple's standard folder), tests the pair against App Store Connect, saves the Issuer ID in `~/.asc-mcp/credentials.json` and unlocks every tool in the same chat. A wrong Issuer ID is refused before any file moves. If your client keeps showing only the setup tools, restart it once; it starts connected. Then ask: "List my App Store Connect apps".

Prefer a terminal? `npx @pofky/asc-mcp init --write` finds the key, asks for the Issuer ID and writes your Claude Desktop / Claude Code config (with a backup). `npx @pofky/asc-mcp doctor` checks the key, the Issuer ID, a live connection and your license; in the chat the same check is `asc_setup_check`.

**Step 4. Start the trial.** Ask your agent: "start my asc-mcp trial" and give it your email. It calls `asc_start_trial`, which unlocks all 45 tools for 7 days with no card and nothing to cancel. The key works in the running session, so whatever you were blocked on works on the very next call, and it is saved on your machine, in `~/.asc-mcp/license.json` and in any MCP client config that already has an asc-mcp entry, so it survives a restart. One trial per Apple developer account. Without a trial, six tools stay free with no time limit, and most Pro tools that only read work 5 times in total as a preview.

### Other ways to install

**Claude Desktop, no terminal.** Download the `.mcpb` bundle from the [latest release](https://github.com/pofky/asc-mcp/releases/latest) and open it. Claude asks for your Issuer ID and lets you pick the `.p8` with a file picker.

**As a Claude Code plugin.** One line installs the server and the review-triage skill together, and Claude Code asks for your Issuer ID when it enables the plugin:

```
/plugin install asc-mcp --marketplace pofky/asc-mcp
```

The plugin lives in [`plugin/`](plugin/), and its README says what it runs and sends. In your agent, the `/asc-start` command walks a first-time user through setup.

**Running init from an agent, or any pipe.** There is no terminal to answer questions in, so pass what would have been asked:

```bash
npx @pofky/asc-mcp init --write --issuer <your-issuer-uuid>   # add --config <path> if you keep several client configs
```

It never invents a value: if the Issuer ID is missing it says so instead of writing a config that fails at Apple's auth. `--key-path`, `--key-id` and `--license` are there for the same reason, and every one of them also reads from the matching `ASC_*` environment variable. Already paid? `--license <key>` adds your Pro key to the config.

**Global install.** `npm install -g @pofky/asc-mcp`, then use `asc-mcp` where the examples say `npx -y @pofky/asc-mcp`.

**Manual config.** Add to your agent's MCP config (Claude Desktop config, or `~/.claude.json` for Claude Code):

```json
{
  "mcpServers": {
    "appstore-connect": {
      "command": "npx",
      "args": ["-y", "@pofky/asc-mcp"],
      "env": {
        "ASC_ISSUER_ID": "YOUR_ISSUER_ID"
      }
    }
  }
}
```

With the `.p8` in `~/.appstoreconnect/private_keys/`, `ASC_ISSUER_ID` is the only required env var (Key ID and key path are auto-detected). Add `ASC_LICENSE_KEY` to unlock Pro. A key kept elsewhere: set `ASC_PRIVATE_KEY_PATH` to the file and `ASC_KEY_ID` to its 10-character ID.

Works with **Claude Code**, **Cursor**, **Windsurf**, **Cline**, and any MCP-compatible client.

## Tools

### Free (no signup, no license key)

| Tool | What it does |
|------|-------------|
| `asc_start_trial` | **7 days of everything, no card.** Ask your agent to run it with your email. Unlocks all 45 tools in the running session, no restart, nothing to cancel. |
| `asc_connect` | **Setup from the chat.** Only present until you are connected. Takes your Issuer ID, finds the downloaded `.p8`, files it, tests it against Apple and unlocks every tool in the running session. |
| `asc_setup_check` | **Run first if anything's off.** Checks your key, Issuer ID, a live App Store Connect connection, and license tier, and prints the exact fix for each failure. |
| `asc_guide` | **Start here.** The in-agent playbook for every flow (first release, update, IAP, subscriptions, reviews, TestFlight, binary), with each manual App Store Connect website step flagged inline. See also [USER_GUIDE.md](USER_GUIDE.md) and [LIMITATIONS.md](LIMITATIONS.md). |
| `list_apps` | List all your apps with name, bundle ID, SKU and App ID |
| `app_details` | Version history, build status, release state, dates |
| `review_status` | Current review state with human-readable context |

### Pro (free 7-day trial, then $9/month)

$9 per month, VAT included; in the US, Canada and India sales tax is added at checkout, before you pay. Cancel any time.

| Tool | What it does | Why it matters |
|------|-------------|----------------|
| `list_reviews` | Customer reviews filtered by rating, territory, sort order | See what users say without opening the portal |
| `sales_report` | Daily/weekly/monthly downloads and revenue by territory | Know your numbers instantly |
| `release_preflight` | Pre-submission audit: metadata, char limits, screenshots, builds | Finds submission blockers before you press Submit, and names any check it could not run |
| `daily_briefing` | Morning summary across all apps: status, reviews, rejections | One call replaces 10 minutes of portal clicking |
| `release_notes` | Git commits since last tag, categorized for writing "What's New" | Your AI agent writes release notes from your actual changes |
| `keyword_insights` | Analyze keywords against iTunes search competition, difficulty ratings | See which keywords are worth targeting at a glance |
| `competitor_snapshot` | Look up any app: ratings, reviews, version, price, release notes | Competitive intelligence without leaving your editor |
| `metadata_diff` | Compare live vs pending version metadata across all locales | Verify exactly what changed before submitting |
| `triage_reviews` | Pulls recent reviews and clusters them into 3 to 5 themes with counts, action buckets, and quotes, using MCP Sampling | Zero extra cost: your client's model does the clustering |
| `draft_review_response` | Drafts a public reply to a single review in the review's locale, via Sampling. Elicits tone if your client supports it. Never auto-posts. | Apple guideline 1.2 respected; you paste into ASC yourself |

### Control & Ship (Pro)

These tools write to App Store Connect. Every write that is hard to take back (register a bundle id, create a signing profile or beta group, invite a tester, replace screenshots, upload a binary, submit, release) previews what it would do and acts only with an explicit `confirm: true`, so nothing leaves your machine by accident.

| Tool | What it does |
|------|-------------|
| `create_version` | Create a new editable App Store version for your next release |
| `update_version_metadata` | Edit description, keywords, what's-new, promo text, URLs, app name, subtitle. Validates Apple's character limits and refuses over-limit writes |
| `upload_screenshots` | Upload screenshots for a device display type. Refuses pixel sizes Apple rejects before reserving anything, `replace: true` swaps the whole set, and the reply reports Apple's processing state |
| `list_builds` | List recent builds and their processing state (VALID = ready) |
| `wait_for_build` | Poll until the build you just uploaded (by build number) finishes processing, so the chain never attaches an older build |
| `attach_build` | Attach a build to the editable version (defaults to newest processed build) |
| `submit_for_review` | Submit the version to App Review (modern reviewSubmissions flow). `confirm: true` required |
| `release_version` | Release an approved version to the public App Store. `confirm: true` required |
| `manage_phased_release` | Start, pause, resume, or complete the 7-day phased rollout |
| `list_beta_groups` | List your TestFlight beta groups |
| `create_beta_group` | Create an internal or external TestFlight group (idempotent by name) |
| `set_beta_test_info` | Set TestFlight feedback email, description, URLs, What to Test and the Beta App Review contact |
| `assign_build_to_group` | Push a build to a beta group so testers can install it |
| `invite_beta_tester` | Add a tester to a group: any email for an external group, an App Store Connect user on your account for an internal one |
| `set_app_metadata` | Set primary/secondary category, copyright, content-rights, and export-compliance (encryption) in one call |
| `set_app_price` | Set the base price by creating the price schedule (`price_usd: 0` for free), auto-equalized to all territories |
| `set_app_availability` | Make the app available in all App Store territories (or a subset), with auto-include for future ones |
| `set_review_contact` | Set the App Review contact and optional demo account on the version |
| `set_age_rating` | Set the age-rating declaration, including Apple's newest required questions. Lists every value written, defaults included, and reads back the rating Apple computed on the 4+/9+/13+/16+/18+ scale |
| `set_privacy_nutrition` | Guidance + deep link for the App Privacy nutrition labels (not API-addressable) |
| `set_eu_trader_status` | Guidance + deep link for the EU DSA trader status (not API-addressable) |
| `create_iap` | Create a non-consumable/consumable IAP with localization, availability, and an auto-equalized price |
| `create_subscription` | Create a subscription group, sub, localization, availability, price, and free trial |
| `set_iap_review_screenshot` | Attach the App Review screenshot to a subscription or IAP |
| `register_bundle_id` | Register a new app's bundle id in your developer account, the first step of a brand-new app. Says so plainly when another Apple account already owns the id |
| `setup_app_store_signing` | Create the App Store provisioning profile if the app has none, install it and write a manual-signing `ExportOptions.plist` (works with a least-privilege API key) |
| `build_and_archive` | Build, archive, and export a signed `.ipa` via xcodebuild (needs Xcode on your Mac). Regenerates an xcodegen or tuist project first with `pre_build` (no other command runs; building still runs the project's own build scripts, so build only projects you trust), and always returns the `.ipa` this run produced |
| `upload_binary` | Upload the `.ipa` to App Store Connect via altool, using your API key. `confirm: true` required |

The whole flow chains, from a brand-new app: `register_bundle_id` to `setup_app_store_signing` to `build_and_archive` to `upload_binary` to `wait_for_build` (blocks until VALID) to `create_beta_group`/`invite_beta_tester` for TestFlight to `attach_build` to `update_version_metadata` to `upload_screenshots` to `set_app_metadata`/`set_app_price`/`set_app_availability`/`set_age_rating`/`set_review_contact` to `release_preflight` to `submit_for_review` to `release_version`. The `/asc-ship-release` slash command drives it for you.

`release_preflight` is the check to run before you submit: it reads every API-addressable field, loads the support, privacy and terms links in the record, and with `project_path` checks privacy manifests, required-reason APIs, listed SDKs and purpose strings on your machine. Every rule ends in PASS, WARN, FAIL or UNKNOWN, and any UNKNOWN withholds the clean verdict. Project files are checked only with `project_path`, and the verdict says when they were not. It ends with the manual steps for the few things Apple only allows in the website (first-IAP bundling, App Privacy nutrition labels, EU trader status). It is not a prediction of App Review's decision.

[Get Pro](https://buy.polar.sh/polar_cl_y86PS4ruc848PXevVvSYS49S8gZY8JYWF192v1UEgjj) | [Retrieve your license key](https://asc-mcp-license.remewdy.workers.dev/key)

## What stays manual (and why)

A handful of things Apple does not expose to API keys. The MCP never pretends otherwise: it either returns the exact website steps plus a deep link, or detects the case and aborts so nothing is half-done. Full detail in [LIMITATIONS.md](LIMITATIONS.md) (and `asc_guide topic:limitations`):

- **Create an app record / App Group.** `POST /v1/apps` is forbidden for API keys; do it once in the website.
- **App Privacy nutrition label.** Not in the API (`/v1/appDataUsages` still 404s, re-probed 2026-10-31). `set_privacy_nutrition` returns the checklist plus a deep link, and `release_preflight` with `project_path` lists the data types your manifests declare to check it against.
- **EU DSA trader status.** Not in the API. `set_eu_trader_status` returns the steps. Legal decision.
- **An app's first IAPs/subscriptions.** Must be submitted with the version in the website; `submit_for_review` aborts rather than orphan the version. Later products submit via the API.
- **Certificate creation / cloud signing.** Least-privilege keys can't; `setup_app_store_signing` uses manual-signing profiles instead.
- **Compiling the binary.** Needs Xcode on your Mac (`build_and_archive` runs it locally).
- **Posting a public review reply.** `draft_review_response` writes it; you paste it in the website.

## Guides

- [Can an AI agent submit an app to the App Store?](https://asc-mcp.pages.dev/writing/can-ai-submit-app-to-app-store/)
- [Upload App Store screenshots and metadata from an AI agent](https://asc-mcp.pages.dev/writing/upload-app-store-screenshots-from-ai-agent/) (accepted pixel sizes, character limits)
- [What the App Store Connect API cannot do](https://asc-mcp.pages.dev/writing/app-store-connect-api-limits/)
- [A fastlane alternative for AI agents](https://asc-mcp.pages.dev/writing/fastlane-alternative-for-ai-agents/)
- [ITMS-91053 Missing API declaration, explained](https://asc-mcp.pages.dev/writing/itms-91053/)

## How Sampling works (zero extra cost)

`triage_reviews` and `draft_review_response` use the MCP Sampling primitive. When you call one of these tools, this server sends a `sampling/createMessage` request back to your own MCP client. Your client runs the LLM locally (Claude Desktop uses your account; Claude Code uses its session). We never call Anthropic from our side.

Outcome: review clustering and reply drafting cost you exactly what you would pay for any other Claude request, not a penny more from this server.

If your MCP client does not support Sampling yet, both tools return a structured `degraded: true` result with a clear explanation. Upgrade Claude Desktop or Claude Code to a recent version for full functionality.

## Slash Commands (Prompts)

Type these in Claude Desktop or Claude Code and the agent runs a pre-built multi-tool workflow:

| Slash command | What it does |
|---------------|--------------|
| `/asc-start` | New here? Verifies the connection, lists your apps, explains free vs Pro in plain language, and recommends your next step. No App Store Connect knowledge assumed. |
| `/asc-weekly-review` | Calls `daily_briefing` then `list_reviews` (low-rating, last 7 days) for every app, clusters themes, returns a single digest with 3-bullet action list. |
| `/asc-rejection-audit` | Given an `app_id`, calls `release_preflight` + `metadata_diff` + `review_status`, reads the result against the top 2026 rejection drivers (guideline 2.3 metadata, 4.0 design, privacy-AI 5.1.2). Produces Blocking / Likely-flagged / Safe sections. |
| `/asc-release-go-no-go` | Given an `app_id`, combines preflight + review queue + metadata diff + top competitors in the same category. Returns a direct GO or NO-GO with three supporting reasons. |
| `/asc-ship-release` | Given an `app_id`, drives the full release: locate or create the editable version, push metadata, attach the newest build, upload screenshots, run preflight, then submit. Stops to confirm before every outward-facing step. |
| `/asc-first-app` | Given an `app_id`, drives a brand-new app's first 1.0 from existing app record to submitted, handling every first-time-only constraint and stopping at each manual website step (privacy label, trader status, first-IAP bundling). |

These are MCP Prompts per the [spec](https://modelcontextprotocol.io/docs/concepts/prompts/).

## Claude Skill (one-line install)

After installing the MCP, run:

```bash
npx @pofky/asc-mcp install-skill
```

This copies a small `asc-review-triage` Skill to `~/.claude/skills/` so Claude automatically picks up review-related questions ("any bad reviews lately?", "what do my users say?", "ratings this week?") and calls the right ASC tools without you having to explain the workflow each time.

Works on macOS, Linux, and Windows. To remove: `npx @pofky/asc-mcp uninstall-skill`.

## Real Output Examples

**"Run a preflight check before I submit"** (real output, on one of our own unfinished apps, shortened)
```
## Release Preflight: Adaptale

BLOCKED: 13 failures

Auditing v1.0 (iOS), state PREPARE_FOR_SUBMISSION

### Failures

FAIL  shots.required  [en-US]
Saw:  This app runs on iPad, going by the build's iPad icon, and there is no APP_IPAD_PRO_3GEN_129 set with images.
Rule: required device sizes (Screenshot specifications, verified 2026-10-31)
Fix:  upload_screenshots

FAIL  build.attached
Saw:  Build 1 has expired. Upload a new one.
Rule: Guideline 2.1(a), final versions (App Review Guidelines, verified 2026-10-31)
Fix:  attach_build

FAIL  app.price
Saw:  No price has been set, not even free.
Rule: price schedule (App information reference, verified 2026-10-31)
Fix:  set_app_price price_usd (0 for free)
```
Fix what it names, re-run, and the clean line reads: `NO BLOCKING ISSUES FOUND: 32 rules checked. This is not a prediction of App Review's decision.`

**"Morning briefing"**
```
Daily Briefing - 2026-04-13

2 apps in your account

Tempo: Habit Builder
- Latest: v2.3 (IOS) - Waiting for Review
- Action needed: v2.3 is Waiting for Review
- Reviews (last 3d): 5 new, avg 4.2 stars

NightOwl Weather
- Latest: v1.1 (IOS) - Live
- No new reviews in the last 3 days
```

**"Generate release notes from git"**
```
Git History for Release Notes

Since: v2.2.0
Commits: 8
Character limit: 4000 chars for "What's New"

New Features (3)
- feat: add habit streak calendar view
- feat: dark mode support
- add widget for home screen

Bug Fixes (2)
- fix: notification timing off by 1 hour
- fix: crash on iPad when rotating

Instructions: Write user-facing "What's New" text.
Lead with the most impactful change. Keep under 4000 chars.
```

## Why pay when free servers exist?

Free App Store Connect servers exist. Some are good.

Need raw access to every endpoint? Use one.

asc-mcp does the part they leave to you. It knows what Apple will refuse before you are half done.

**It knows where the API stops.**
Apple's API cannot create an app record. It cannot write the privacy label. `asc_guide` names each such step before your agent reaches it. We found them by shipping our own apps this way. The full list is in [LIMITATIONS.md](LIMITATIONS.md).

**It checks before you submit.**
`release_preflight` reads the version and loads your links. Every finding names the rule and the fix. It says what it could not check.

**Each tool finishes a job.**
One call prices a subscription in every territory. One call sets the whole age rating. Your agent does not guess the order of ten raw endpoints.

**Writes ask first.**
Submit and release preview what they would do. So do uploads and price changes. Nothing runs without `confirm: true`.

**Try all of it free.**
Six tools are free for good. The Pro read tools work 5 times with no license. The trial runs 7 days with no card.

## Security

Your `.p8` private key never leaves your machine:

- The `.p8` private key is read locally. JWT tokens are generated on your computer, and name your Key ID and Issuer ID to Apple, as Apple's API requires.
- API calls go directly from your machine to `api.appstoreconnect.apple.com`.
- The license server is sent your license key string when one is set and, if you start a trial, your email address, a one-way hash of your Issuer ID and the name of the tool you started from. No Apple data and no credentials.
- `release_preflight` requests the support, marketing and privacy policy addresses in your own App Store Connect record and any link in your description that looks like Terms of Use, following their redirects, from your machine with no key or token, and never one that resolves to a private network. If you pass `project_path` it reads that folder (on a Mac, `nm` and `plutil` on a built app there), writes nothing and runs nothing from the project; its reply carries paths, line numbers and setting names, not file contents.
- `~/.asc-mcp/preview.json` holds one number, how many of the 5 free preview calls have been used on this machine. It is never sent anywhere.
- Starting a trial saves the license key in plain text in `~/.asc-mcp/license.json` (owner-only permissions on macOS and Linux) and adds it as `ASC_LICENSE_KEY` to every asc-mcp entry found in your Claude Desktop, Claude Code (`~/.claude.json`, including per-project entries), `./.mcp.json`, Cursor, Windsurf and Cline configs. Nothing else in those files is changed, and each edited file gets a one-time `.bak` copy beside it, which holds whatever the file held. `~/.asc-mcp/last-verdict.json` holds the last license check and a hash of the key. Delete the file and the `ASC_LICENSE_KEY` lines to remove the key.
- Fully open source. [Read the code.](https://github.com/pofky/asc-mcp)

## Works With

- [Claude Code](https://claude.ai/code) (Anthropic)
- [Cursor](https://cursor.com)
- [Windsurf](https://codeium.com/windsurf)
- [Cline](https://github.com/cline/cline)
- Any client supporting the [Model Context Protocol](https://modelcontextprotocol.io)

## Requirements

- Node.js 18+
- Apple Developer Program membership
- App Store Connect API key (Admin or App Manager role)

## Legal

- [Privacy Policy](https://asc-mcp-license.remewdy.workers.dev/privacy)
- [What the server sends, and to whom](plugin/README.md#privacy-policy): the short version
- [Terms of Service](https://asc-mcp-license.remewdy.workers.dev/terms)

This project is not affiliated with, endorsed by, or sponsored by Apple Inc. Apple, App Store, App Store Connect, TestFlight, Xcode, iOS, and macOS are trademarks of Apple Inc.

## License

MIT
