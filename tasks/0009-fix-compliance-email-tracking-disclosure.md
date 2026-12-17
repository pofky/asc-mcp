# Bug Fix: Privacy policy says "no third-party trackers" while Brevo tracks opens on every mail [COMPLIANCE-CRITICAL]

Source: `.autopilot/queues/compliance-findings.md` C-2 (periodic scan, 2026-12-14). This finding was H-1, marked NEEDS-VERIFICATION, from 2026-09-25 to 2026-12-01.
Type B (mini-PRD). It touches the live privacy policy and outbound mail to real people, so the legal gate must re-run on the diff before deploy.

## Symptom
- The live `/privacy` ("Last updated: November 12, 2026", fetched 2026-12-14) lists under "What we don't collect": "No cookies, no advertising identifiers, no third-party trackers" (`license-worker/src/index.ts:1588-1593`).
- Brevo open tracking is on for our transactional mail. `HANDOFF.md:38` (3 Dec) records Brevo open events read through `GET /v3/smtp/statistics/events`: "the 25 Nov ending mail was opened on 25 and 27 Nov, no click". An open event can only exist if a per-recipient tracking pixel was loaded.
- Every Brevo send goes out with no tracking control:
  - `index.ts:284-305` (reminders)
  - `index.ts:1307-1325` (announce)
  - `index.ts:1351-1365` (license key)
  - `index.ts:1398-1419` (trial key)
  - `index.ts:1816-1839` (deletion link)
- The Email delivery paragraph (`index.ts:1627`) says only that Brevo "keep their own delivery records". It does not mention opens or clicks, and it does not say that we read them. We do read them, to judge the funnel.
- If click tracking is also on, the `/go?...&email=` checkout link in the trial and reminder mails is rewritten through a Brevo redirect, which logs the reader's IP address and user agent.

## Why CRITICAL
- A published statement in the privacy policy is false on every mail sent, including the trial key mail every trialist receives.
- The controller uses the tracking data. That is processing with no disclosed purpose and no disclosed legal basis (GDPR Art 5(1)(a), Art 13(1)(c)).
- The pixel reads from the recipient's device without consent (ePrivacy Directive Art 5(3); CNIL 2026 recommendation on tracking pixels).
- This is the claims-drift pattern recorded in memory `asc-mcp-policy-claims-drift`, now confirmed rather than suspected.

## Root Cause
The "What we don't collect" list was written about the software and the site. The mail path went through a provider whose defaults were never read back. The finding was left as "operator to check a setting" for 11 weeks, while the agent's own funnel work was already reading the open events.

## Fix Approach
Do both halves. The copy change is shippable by the agent today, while the account setting is an operator step.

1. **Policy copy, same deploy (agent).**
   - At `index.ts:1593`, replace the line with: "No cookies, no advertising identifiers and no third-party trackers in the software or on our website. Email is different: see Email delivery."
   - At the end of `index.ts:1627`, append: "Brevo records whether each message was delivered and, where your mail app loads images, when it was opened; if a message contains a link, Brevo may also record that it was clicked. We look at those records only in total, to see whether our mail arrives and is read, and we do not use them to profile you. You can stop open tracking by blocking remote images in your mail app."
   - Add a bullet to "Why we are allowed to hold it" (`index.ts:1640-1649`): "Delivery, open and click records held by our email provider: our legitimate interest in knowing that license and trial mail arrives (Article 6(1)(f))."
   - Bump the visible "Last updated" (`index.ts:1562`) and the JSON-LD `dateModified` (`index.ts:1662`) to the deploy date, both the same, which also closes N-8 for the privacy page.
2. **Account setting (operator, ask item c).** In Brevo, go to Transactional, then Settings, then Tracking, and turn off open and click tracking, or turn on anonymised tracking. Brevo's API has no per-request switch. If tracking can be turned fully off, the step 1 Email delivery addition can shrink to "Brevo records whether each message was delivered."
3. **Record the answer** in HANDOFF Traps: tracking state, date, and who checked.
4. Do not quote open counts in HANDOFF or reports as if they were exact. Image blocking and Apple Mail Privacy Protection make them noisy.

## Affected Files
- `license-worker/src/index.ts` (policy text only, plus dates)
- `license-worker/tests/` (a test that the privacy page has no unqualified "no third-party trackers", and that the visible date equals `dateModified`)

## Test Plan
- Pure test on the rendered `/privacy` HTML:
  - It contains "Email is different".
  - It contains the Brevo opens sentence.
  - The `Last updated` date equals the JSON-LD `dateModified`.
- `tsc --noEmit` is clean and every existing worker test passes.

## Verification
- After deploy, fetch the live `/privacy` and confirm the new text and date.
- Send a synthetic trial to the operator's own inbox and read the raw source:
  - Is there a Brevo pixel `<img>`?
  - Are links rewritten?
  - Are `List-Unsubscribe` and `List-Unsubscribe-Post` present and in the DKIM `h=` list? This also closes I-2.
- The legal-compliance auditor re-runs on the diff.
- Deploy is an operator command file, because deploys are refused in agent sessions (memory `asc-mcp-sandbox-blocks-prod-writes`).

## Risks
- None to customers. The change is copy only, and it makes the policy narrower and true.
- Turning tracking off loses the open signal used in funnel audits. Accept that loss: replies and conversions are the real signal (memory `asc-mcp-trial-has-no-follow-up`).

## Related, not in scope
H-4 (personal trial notes sent outside `/admin/announce` with no footer) touches the same policy paragraph (`index.ts:1646`). If both are fixed together, bump the policy date only once.
