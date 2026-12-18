# Bug Queue

- [x] **2026-10-09** `/go` counts a mail-security gateway as human buy clicks. A gateway follows the
  links in the reminder mails two minutes after the 15:00 UTC cron and rewrites the tool name with
  ROT13 (`gevby_faevat_fzbvy` is `trial_ending_email`), so each reminder shows as one or two
  `checkout_click` rows. `classifyGoVisit` (`license-worker/src/logic.ts:579`) does not catch it.
  Fix: treat a tool name that ROT13-decodes to a known one as `checkout_click_bot`. Found by the
  money-path audit of 9 October; 4 of the 6 "email link" clicks since 22 September were this.
- [x] **2026-10-09** `handlePolarWebhook` (`license-worker/src/index.ts:522`) has no test. The 94
  worker tests cover the signature, product filter and status logic it calls, not the D1 upsert,
  the `key_emailed` idempotency or the Brevo send. The audit replayed the real 5 August and
  7 September payloads against `wrangler dev` with a local D1 and all states came out right; that
  replay is the shape the test should take.
- [x] **2026-10-09** (fixed 2026-12-18: rotated, Keychain `autopilot`/`ASC_MCP_ADMIN_TOKEN`, header `x-admin-secret`) `ADMIN_TOKEN` for the worker's `/admin/stats` has no copy in Keychain, so the
  route cannot be read from this machine; counts come from read-only D1 queries instead. Rotate it
  and store it under service `autopilot`.

- [x] **2026-10-31** A trial minted on someone else's address before they buy validates as their subscription (`TRIAL_SUBSCRIPTION_SQL`, `license-worker/src/logic.ts`), because /trial does not verify the email. Needs a stranger to mint on an address that later buys; gains them Pro, exposes no key. Fix needs proof of the mailbox on the trial key, and must keep row 82/84's flow.
- [x] **2026-10-31** `subscription.revoked` arriving before `subscription.created` is lost (`license-worker/src/index.ts`), leaving the row active. And `created` with status `incomplete` mails a key before payment, which is deliberate in `logic.ts`, recheck against Polar's event order.
- [x] **2026-10-31** HEAD on `/go` and `/b` is counted as a human click or view: `fetch` rebuilds HEAD as GET before `classifyGoVisit`, so its HEAD rule is dead code.
- [x] **2026-10-31** Small tool edges: `list_apps limit:0` says no apps; `daily_briefing days:0` becomes 3; `wait_for_build max_wait_seconds:-1` reports a -1s timeout; `competitor_snapshot` shows unrelated apps as matching a nonsense term; `asc_guide` bad topic is a raw MCP error; free-tier instructions may still offer a trial to a lapsed key.

- [x] **2026-12-14** (closed 18 Dec: C-2 disclosure shipped in 1.15.0 and read back live on /privacy, "Brevo records whether each message was delivered and ... when it was opened". The Brevo open/click tracking switch is a dashboard setting with no API, tracked in HANDOFF as an operator step, not a code bug) OPERATOR REVIEW, do not auto-fix: C-2 privacy patch is not applied. Branch autopilot/2026-12-14-1650-privacy-email-tracking-patch, report .autopilot/reports/2026-12-14-1712-privacy-email-tracking-patch.md. Also turn off Brevo open/click tracking.
- [x] **2026-12-18** (fixed 272d08b) False BLOCKED in `release_preflight` (`build.attached`): a version already WAITING_FOR_REVIEW whose build Apple marks `expired: true` (TestFlight expiry, here 11 days after upload) gets "has expired. Upload a new one", which tells the user to pull a queued submission. Seen on 2 of 16 real apps in the 1.15.0 sweep. For post-submission states, report the build as locked into the submission (warn, not fail); keep FAIL for editable states (PREPARE_FOR_SUBMISSION, REJECTED, DEVELOPER_REJECTED). Needs a constructed fixture test.
- [x] **2026-12-18** (fixed 272d08b) `review_status` prints the raw state `DEVELOPER_REJECTED` where every other state is humanized (`src/tools/review-status.ts` state label map near line 250).

- [ ] **C-3 (2026-12-18) Brevo open pixel still reads the device.** Anonymous tracking is on since 18 Dec (operator set Brevo > Transactional emails > Tracking > Yes), privacy page updated to say so. Legal review: ePrivacy Art 5(3) (EDPB 2/2023) covers the pixel itself, anonymous or not, so consent is still missing; severity medium-low. Cheapest fix: send text-only mail (no htmlContent) at license-worker/src/index.ts send sites (~301, ~1322, ~1362, ~1414, ~1829; 1322 and 1829 look HTML-only). First test one send to see whether Brevo rewrites links in text mail. Or ask Brevo support to disable tracking for the account. After the pixel is gone, cut the privacy text to delivery and bounce records only.
