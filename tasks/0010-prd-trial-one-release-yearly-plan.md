# PRD 0010: the trial covers one release, the paywall leads with it, and a yearly plan

Type C (feature, pricing). Owner decision: operator approved the plan in chat on 2026-12-17 ("go ahead, i agree"), after an independent analysis.

## 1. Problem
Fifteen in-agent trials since 7 Aug 2026 converted one (6.7%). Last new paying customer 18 Oct. Trial mails are delivered and opened, with no replies. An indie developer ships about once a month, so a 7-day trial often ended before the first submission, and a monthly bill between releases is the easiest one to cancel. The paywall led with the price and two links and put the trial last, so an agent relaying the refusal dropped the trial.

## 2. Change
- Trial length: until 7 days after the trial key's first successful `submit_for_review`, and 30 days at most. Trials started before 17 Dec 2026 keep 7 days.
- `POST /trial/submitted` on the license worker: key only; pulls `expires_at` in to min(current, now+7d) once (`trial_submitted_at`, migration 0005). Never extends.
- The client calls it after a successful submission on a trial key (validating first when the status cache is empty) and appends one note: new end date, both prices, one link.
- Paywall (`requirePro`): trial offer first, then `$9/month or $49/year`, one counted `/go` link. Spent trials and lapsed payers are pointed at their emailed key and `/key`, not the trial tool.
- Yearly plan: Polar product at $49/year added to the existing checkout link beside the monthly product (`launch/polar-yearly-plan.sh`); worker accepts it via `POLAR_EXTRA_PRODUCT_IDS`.
- Copy: README opening, site hero, "Three things to ask" section replacing the toy-store explainer, pricing card, comparison re-read 17 Dec 2026 with a telemetry column, llms.txt, writing pages, privacy and terms (auto-renewal, legal basis for the new field, pre-17-Dec trials).

## 3. Flows
FLOWS.md F4 (starting a trial, end condition, same-session and offline states) and F7 (landing page order).

## 4. Success measure
Read on 2027-03-17: trials converted, `trial_submitted` intent count, yearly vs monthly orders in Polar, trials per week. Stop rule: fewer than 2 new paid customers by then puts the product in maintenance mode.

## 5. Ship order
Polar script, D1 migration 0005, worker deploy, npm publish 1.15.0, site deploy. The site and README name the yearly price, so they ship last.

## 6. Tests
Worker `tests/trial-submitted.test.ts`, `tests/privacy.test.ts`; client `tests/trial.test.ts` (gate order, one link, note, same-session report).

## Amendment A1, 2026-12-18: the trial stays 7 days

The owner kept the 7-day trial "for some bit" after reviewing the one-release design. Removed before shipping: the worker's `POST /trial/submitted`, migration 0005, the client's submission report and post-submission note, and every "one release" line in copy, privacy and terms. Kept: trial-first paywall, $49/year plan, landing and README rewrite, privacy C-2. The one-release design and its tests are in commits 24ea2d2 to 4960e3c if it is revisited; the open question then is submissions made on the App Store Connect website, which the client never sees (they would run to the 30-day cap).
