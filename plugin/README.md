# asc-mcp

Run an App Store release from a conversation, starting from a brand-new app's bundle id if you need to. asc-mcp connects Claude to your App Store Connect account: read review status, reviews and sales, edit metadata, upload screenshots, attach a build, manage TestFlight, create in-app purchases, submit for review and release.

This plugin bundles two things:

- The `asc-mcp` MCP server, which runs locally on your Mac or PC and talks to Apple's API from there.
- The `asc-review-triage` skill, which tells Claude how to pull and triage customer reviews.

## Install

From Claude Code:

```
/plugin install asc-mcp --marketplace pofky/asc-mcp
```

## Setup

You need Node.js 18 or later, an Apple Developer Program membership, and an App Store Connect API key with the Admin or App Manager role. Create the key at <https://appstoreconnect.apple.com/access/integrations/api> and download the `.p8` file.

When you enable the plugin it asks for three values:

- **Issuer ID** (required): the UUID shown above the key list in App Store Connect.
- **API private key** (optional): the path to your `AuthKey_XXXXXXXXXX.p8`. Leave it empty if the file is in `~/.appstoreconnect/private_keys/`, where it is found automatically.
- **License key** (optional): leave it empty to use the free tier.

Then ask Claude to run `asc_setup_check`. It tests the key, the Issuer ID and a live connection to Apple, and prints the exact fix for anything that is wrong.

## Use it

Ask in plain language: "what is the review status of my app", "show me this week's 1-star reviews", "update the description for the German listing", "attach the newest build and submit for review". `asc_guide` returns the full playbook for each release task, including the steps Apple only allows on its website.

Tools that only read are marked read-only. Every tool that changes something in your account is marked as a write, so a client can ask before running it, and the ones that cannot be undone (submitting, releasing, notifying testers) also require an explicit `confirm: true`.

## Free and Pro

Six tools are free: setup check, guide, list apps, app details, review status and starting a trial. The Pro tools that only read (reviews, sales, builds, TestFlight groups, preflight, briefing, keywords, competitors, metadata diff, release notes) also work 5 times in total on your machine with no license, as a preview. The rest need Pro, which is $9 a month or $49 a year through Polar, plus any tax Polar adds at checkout, billed until you cancel. `asc_start_trial` gives Pro free for one full release (until 7 days after the first submission to App Review, 30 days at most) with no card, once per Apple developer account, and needs an email address. When the trial ends the server goes back to the six free tools and nothing is charged. A tool that needs Pro says so when called and does nothing else.

## What this plugin runs and sends

The plugin starts one process: `npx -y @pofky/asc-mcp@<version>`, pinned to an exact version of the [npm package](https://www.npmjs.com/package/@pofky/asc-mcp), whose source is this repository. `npx` downloads that package and its dependencies from the npm registry (`registry.npmjs.org`). The plugin has no hooks, commands or agents.

The server process itself makes network requests to these places:

- **Apple's App Store Connect API** (`api.appstoreconnect.apple.com`), authenticated with a token signed on your machine from your `.p8` key. This is where every App Store read and write goes. Screenshot files are sent to the upload addresses Apple returns for them.
- **Apple's iTunes Search API** (`itunes.apple.com`), for the public store data behind `keyword_insights` and `competitor_snapshot`. The request carries the search term or app ID and nothing about your account.
- **The asc-mcp license server** (`asc-mcp-license.remewdy.workers.dev`), only in the two cases described under Privacy Policy below.
- **The web addresses in your own App Store Connect record**, only when you call `release_preflight`: the support, marketing and privacy policy links and any description link that looks like Terms of Use, to see whether they load, following their redirects. Those sites see an ordinary request from your machine, with no key or token. Addresses that resolve to a private network are not requested.

Some tools run other programs on your machine when you call them:

- `build_and_archive` and `upload_binary` run Apple's own `xcodebuild` and `altool`. Both contact Apple: `xcodebuild` to fetch signing assets, `altool` to upload the `.ipa`, signed in with your API key.
- `setup_app_store_signing` downloads your provisioning profiles from Apple into `~/Library/MobileDevice/Provisioning Profiles` and writes an `ExportOptions.plist`.
- `release_notes` runs `git log` in the project folder you point it at.
- `release_preflight`, if you pass `project_path`, reads that folder, and on a Mac runs Apple's `nm` and `plutil` on a built app it finds there. It writes nothing and runs nothing from the project. Its reply names file paths, line numbers and setting names, not file contents, and goes to your client.
- `asc_start_trial` saves the license key on your machine and into existing asc-mcp entries in your MCP client configs, as described below.
- `triage_reviews` and `draft_review_response` pass review text to your own Claude client through MCP sampling, so it goes to the model you are already using and not to us.

## Privacy Policy

Full policy: <https://asc-mcp-license.remewdy.workers.dev/privacy>

**Data collection.** Using the free tier, or using Pro once a key is set, stores nothing with us. Your `.p8` private key is read on your machine to sign a short-lived token and is not sent to us or to anyone else. That token names your Key ID and Issuer ID and goes to Apple, as does the `altool` upload. None of the three is sent to us; the Issuer ID reaches us only as the one-way digest described below. No App Store Connect data passes through our servers. The server has no usage analytics or telemetry. The only tool name it ever sends is the optional one in a trial request, described below.

Two requests go from the server process to the license server, each only when you cause it:

- If a license key is set, the key string is sent on startup to check it, and the result is cached for 24 hours.
- If you call `asc_start_trial`, it sends the email address you give it, a one-way SHA-256 digest of your Issuer ID (hashed on your machine, the Issuer ID itself is not sent to us), and the name of the tool you were trying to use.

One more reaches it from your browser. If you open a subscribe link the server printed, the browser passes through a redirect on the license server that adds one to a daily count for the tool named in the link. The count holds a date, a tool name and a number, and nothing about you. A subscribe link in an email we sent you also carries your address, only to prefill the checkout.

If you subscribe, Polar passes us your email address and subscription ID so a license key can be issued.

**Usage and storage.** The email address is used to send you the key, one reminder shortly before the trial ends, one note after it, and rarely a product notice or a personal note from the developer. Each carries an unsubscribe link or can be stopped by replying stop. A deletion confirmation link is sent only when you ask for one. The digest stops one developer account from taking unlimited trials. Records are stored on Cloudflare D1 in the EU region.

For licensing, the server keeps three small files on your machine. `~/.asc-mcp/preview.json` holds one number, how many of the 5 free preview calls have been used; it is never sent anywhere. `~/.asc-mcp/last-verdict.json` holds the last license check and a hash of the key (not the key), so a paid license keeps working when the license server cannot be reached. `~/.asc-mcp/license.json` holds the license key itself in plain text, with owner-only permissions on macOS and Linux, written when you start a trial from inside your agent, so the key survives a restart without you editing any config; delete the file to remove it. Starting a trial also adds the key to every asc-mcp entry it finds in the Claude Desktop config, `~/.claude.json` (including per-project entries), `./.mcp.json`, and the Cursor, Windsurf and Cline configs. It touches only files that already have an asc-mcp entry, changes nothing else in them, and the first time it edits a file leaves a `.bak` copy of the original beside it, which holds whatever the file held. If it can write neither a config nor `license.json`, it tells you to set the License key option yourself. A key set in the License key option always wins over the saved file.

**Third-party sharing.** Nothing is sold or shared for advertising. Two processors handle data on our behalf: Cloudflare (hosting and database) and Brevo (email delivery, which receives your address and the message). If you subscribe, Polar takes the payment as merchant of record under its own privacy policy; we never see card details.

**Data retention.** The whole record (email, license key, subscription ID, the Issuer ID digest, the tool name, and the dates) is kept for as long as it exists, including after a trial ends or a subscription is cancelled. There is no automatic purge. You can delete everything at any time at <https://asc-mcp-license.remewdy.workers.dev/delete>, which emails a confirmation link and deletes when you click it.

**Contact.** The data controller is Povilas Konopackas, sole trader, Lithuania. povkonop@gmail.com

## Support

Issues: <https://github.com/pofky/asc-mcp/issues>. User guide: <https://github.com/pofky/asc-mcp/blob/master/USER_GUIDE.md>. Terms: <https://asc-mcp-license.remewdy.workers.dev/terms>.

This project is not affiliated with, endorsed by, or sponsored by Apple Inc. Apple, App Store, App Store Connect, TestFlight, Xcode, iOS and macOS are trademarks of Apple Inc. Claude is a trademark of Anthropic, PBC. This project is not affiliated with or endorsed by Anthropic.
