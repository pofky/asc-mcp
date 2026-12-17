/**
 * Pure decision logic for the license worker.
 *
 * Separate from index.ts for two reasons. The Workers runtime only accepts a
 * default handler export from the entry module, so exporting these constants and
 * helpers from there stopped `wrangler dev` from starting at all, which meant
 * the worker could never be exercised locally before a deploy. And every rule in
 * here has cost a paying customer their access at least once, so it belongs
 * where it can be unit-tested directly rather than through HTTP.
 */

/**
 * The Polar checkout link. Lives in one place because moving the product to a
 * different Polar organization changes it, and the old link keeps working, so a
 * missed copy silently sells into the wrong org. `src/gate.ts` in the npm
 * package holds the same value; `scripts/set-checkout-url.mjs` rewrites both.
 */
export const CHECKOUT_URL =
  "https://buy.polar.sh/polar_cl_y86PS4ruc848PXevVvSYS49S8gZY8JYWF192v1UEgjj";

/**
 * The price as every page and mail states it. The asc-mcp Polar org uses
 * location-based tax (`default_tax_behavior: location`, no price override): VAT
 * is inside the $9 everywhere except the US, Canada and India, where sales tax
 * is added at checkout. The client holds the same words as `PRO_PRICE` in
 * src/gate.ts.
 */
export const PRO_PRICE = "$9 a month or $49 a year (VAT included; in the US, Canada and India sales tax is added at checkout)";

/**
 * The longest a self-served in-agent trial can last.
 *
 * Until 1.15 a trial was 7 days. Fifteen trials converted one (Aug to Dec
 * 2026): an indie developer ships about once a month, so a week often ended
 * before the first submission, and the trial ran out with nothing shipped. Since
 * 1.15 the trial covers one release: it lasts until `TRIAL_AFTER_SUBMIT_DAYS`
 * after the first successful `submit_for_review`, and never longer than this.
 * Thirty days fits one monthly release cycle, which is the cadence above.
 */
export const TRIAL_DAYS = 30;

/**
 * Once a trial has submitted a version, the days it keeps for that release:
 * Apple's review (usually one to two days), one rejection and resubmit, then
 * `release_version`. A judgement from App Review's published turnaround.
 */
export const TRIAL_AFTER_SUBMIT_DAYS = 7;

/**
 * The new expiry for a trial that has just submitted a release: the earlier of
 * its current expiry and `TRIAL_AFTER_SUBMIT_DAYS` from now. Never extends.
 */
export function trialExpiryAfterSubmit(current: string | null, now: Date): string {
  const after = now.getTime() + TRIAL_AFTER_SUBMIT_DAYS * 24 * 60 * 60 * 1000;
  // SQLite's datetime() shape has no zone and means UTC; without the Z, Date
  // reads it as local time and the trial ends hours off.
  const iso = current ? current.replace(" ", "T") : "";
  const end = iso ? new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`).getTime() : NaN;
  return new Date(Number.isNaN(end) ? after : Math.min(end, after)).toISOString();
}

/**
 * A tool name is echoed into an analytics row and into the checkout URL's
 * `utm_content`, both of which are attacker-influenced strings otherwise.
 * Restrictive on purpose: every real tool name in this product matches.
 */
export function isValidToolName(s: unknown): s is string {
  return typeof s === "string" && /^[a-z0-9_]{1,64}$/.test(s);
}

/** The fingerprint is a SHA-256 hex digest computed on the user's machine. */
export function isValidFingerprint(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
}

/**
 * Deliberately loose. This is a deliverability check, not an identity check:
 * the address is where the key gets emailed, and rejecting a valid-but-unusual
 * address costs a lead.
 */
export function isValidEmail(s: unknown): s is string {
  return typeof s === "string" && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/** Trial expiry, as the ISO string stored in expires_at. */
export function trialExpiry(now: Date, days = TRIAL_DAYS): string {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

/** Whole days left before an expiry, floored at 0. */
export function daysRemaining(expiresAt: string | null, now: Date): number {
  if (!expiresAt) return 0;
  const end = new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return 0;
  return Math.max(0, Math.ceil((end.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));
}

/**
 * The checkout URL with attribution attached. The redirect target is this
 * constant, never anything derived from the request, so /go cannot be turned
 * into an open redirect.
 */
export function buildCheckoutUrl(tool?: string, email?: string): string {
  const url = new URL(CHECKOUT_URL);
  url.searchParams.set("utm_source", "agent");
  url.searchParams.set("utm_medium", "mcp");
  if (isValidToolName(tool)) url.searchParams.set("utm_content", tool);
  if (isValidEmail(email)) url.searchParams.set("customer_email", email);
  return url.toString();
}

/**
 * Renewals reach us as a `subscription.updated` webhook that pushes
 * `expires_at` to the new period end. If that delivery is late or dropped, the
 * old expiry is already in the past and a customer who paid gets demoted to the
 * free tier mid-session. Polar's own dunning runs for days, so a few days of
 * grace costs nothing and prevents a support ticket, or a cancellation, over
 * our own webhook plumbing.
 *
 * Matches the asc-mcp Polar org's `benefit_revocation_grace_period` (21 days,
 * set 2026-11-17; read it at GET /v1/organizations/{id} subscription_settings).
 * Polar retries a failed renewal for that long and sends `subscription.revoked`
 * when it gives up, which ends access at once through `revoked_at`. A shorter
 * window here cut a customer in card retry off on day 5 while Polar was still
 * collecting. Change both together.
 *
 * Exported for regression tests.
 */
export const GRACE_DAYS = 21;

/**
 * Whether an inactive row is a paid subscription whose period has only just
 * lapsed, rather than one that was revoked, cancelled, or never paid.
 *
 * Kept separate from `isLicenseUsable` because the two questions are different:
 * this one is "is this the late-renewal case", and it must stay conservative.
 * A trial, a cancellation, a revocation and a row with no expiry at all are all
 * excluded, so the only thing this can rescue is a subscription that was active
 * within the last `GRACE_DAYS`.
 */
function isWithinRenewalGrace(
  row: {
    expires_at: string | null;
    source?: string | null;
    canceled_at?: string | null;
    revoked_at?: string | null;
  },
  now: Date,
): boolean {
  if (row.source === "trial") return false;
  if (row.canceled_at || row.revoked_at) return false;
  if (!row.expires_at) return false;
  const expiry = new Date(row.expires_at);
  if (Number.isNaN(expiry.getTime())) return false;

  // Only the lapsed-period case, and only inside the window. An inactive row
  // whose period has NOT ended was switched off for some other reason (a dead
  // status such as `unpaid` or `incomplete_expired`), and that is not what
  // grace is for. The row does not record why it was deactivated, so this stays
  // deliberately narrow: it can only ever extend access by GRACE_DAYS past an
  // expiry the customer had already paid to reach.
  if (expiry >= now) return false;
  return now.getTime() - expiry.getTime() <= GRACE_DAYS * 24 * 60 * 60 * 1000;
}

export function isLicenseUsable(
  row: {
    expires_at: string | null;
    active: number;
    source?: string | null;
    canceled_at?: string | null;
    revoked_at?: string | null;
  },
  now: Date,
): { usable: boolean; reason?: string; grace?: boolean } {
  // A row that is inactive because its paid period lapsed is exactly the case
  // the grace window was written for, and until 2026-08-31 it could never reach
  // it: `shouldBeActive` writes active = 0 the moment `current_period_end` is in
  // the past, and this function returned "inactive" before the grace branch. So
  // the grace days only ever applied when NO webhook arrived at all, which is
  // the one situation where the customer is least likely to be mid-renewal.
  // The customer this hurts is the one in card retry, whose access
  // `DEAD_STATUSES` deliberately preserves by leaving `past_due` off the list.
  //
  // Revocation stays terminal: `revoked_at` is stamped by the revoke path and no
  // amount of grace brings that row back.
  if (!row.active && !isWithinRenewalGrace(row, now)) {
    // Say which kind of dead this is. "inactive" is true but useless to the
    // person reading it: a customer whose renewal card was declined and whose
    // subscription Polar then revoked was told a license key "did not validate",
    // which sends them to check a key that is perfectly correct instead of
    // telling them a payment failed and offering the one link that fixes it.
    // Gating is unchanged, only the label.
    if (row.revoked_at) return { usable: false, reason: "revoked" };
    if (row.canceled_at) return { usable: false, reason: "canceled" };
    return { usable: false, reason: "inactive" };
  }
  if (!row.expires_at) return { usable: true };

  const expiry = new Date(row.expires_at);
  if (Number.isNaN(expiry.getTime())) return { usable: true };
  if (expiry >= now) return { usable: true };

  // The grace window exists for one reason: a renewal webhook that is late or
  // dropped must never demote someone who has paid. A trial has no renewal and
  // nothing to be late, so granting it grace would just silently turn every
  // 7-day trial into a 28-day one. Anything that is not explicitly a trial
  // keeps the paid behaviour, including the rows that predate this column.
  if (row.source === "trial") return { usable: false, reason: "trial_expired" };

  // Nor does a subscription the customer has already cancelled. Grace covers a
  // renewal webhook that is late; when renewal is switched off there is no
  // webhook coming, and the customer keeps exactly the time they paid for.
  // Applied to every cancellation it was quietly giving away extra days.
  if (row.canceled_at) return { usable: false, reason: "canceled" };

  // Terminal, and checked here too: a revoked row can carry active = 1 only
  // through a stale write, and it must never be handed grace.
  if (row.revoked_at) return { usable: false, reason: "revoked" };

  const graceEnds = new Date(expiry.getTime() + GRACE_DAYS * 24 * 60 * 60 * 1000);
  if (now <= graceEnds) return { usable: true, grace: true };

  return { usable: false, reason: "expired" };
}

/**
 * Decide whether a subscription should be active given the status on an
 * active-type Polar event. Exported for regression tests: this is the exact
 * logic that three times now left paying customers at active=0. Anything that
 * is not a known-dead status (including an absent status, "active",
 * "trialing", "past_due", "incomplete", "canceled") activates the license.
 */
export function computeActiveFlag(status?: string): 0 | 1 {
  return status && DEAD_STATUSES.has(status) ? 0 : 1;
}

/**
 * The activation decision actually written to the row: the status verdict, and
 * additionally never active once the paid period is over.
 *
 * Two orderings make the status alone insufficient. Polar's own cancellation
 * emits `canceled` and `revoked` back to back, and any late or retried
 * `subscription.updated` carrying the still-live status would otherwise
 * resurrect a license that `revoked` had just switched off. And a `cycled` or
 * `updated` replayed long after a subscription lapsed would reactivate it.
 * A period end in the past means no entitlement, whatever the status says.
 */
export function shouldBeActive(
  status: string | undefined,
  currentPeriodEnd: string | null | undefined,
  now: Date,
): 0 | 1 {
  if (!computeActiveFlag(status)) return 0;
  if (!currentPeriodEnd) return 1;
  const end = new Date(currentPeriodEnd);
  if (Number.isNaN(end.getTime())) return 1;
  return end > now ? 1 : 0;
}

export function classifyPolarEvent(
  type: string,
): "activate" | "cancel" | "ignore" {
  if (ACTIVE_EVENTS.has(type)) return "activate";
  if (CANCEL_EVENTS.has(type)) return "cancel";
  return "ignore";
}

/**
 * Every webhook signing secret this worker will accept, newest first. Exported
 * for tests.
 */
export function webhookSecrets(env: {
  POLAR_WEBHOOK_SECRET?: string;
  POLAR_WEBHOOK_SECRET_2?: string;
  POLAR_WEBHOOK_SECRET_SANDBOX?: string;
}): string[] {
  return [
    env.POLAR_WEBHOOK_SECRET_2,
    env.POLAR_WEBHOOK_SECRET,
    env.POLAR_WEBHOOK_SECRET_SANDBOX,
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
}

/**
 * Polar has emitted the product id under several shapes over time, and a guard
 * that reads only one of them silently falls through to "provision it", which
 * is exactly how the stray-license incident happened.
 */
export function resolveProductId(data: Record<string, unknown>): string | null {
  const direct = data.product_id ?? data.productId;
  if (typeof direct === "string" && direct) return direct;
  const nested = (data.product as { id?: unknown } | undefined)?.id;
  return typeof nested === "string" && nested ? nested : null;
}

/**
 * Whether this event is for one of our products. An event with NO product id is
 * ours by default: dropping those would break the legacy payload shape that the
 * existing subscriptions still arrive in, and a false negative here costs a
 * paying customer their key.
 */
export function isOwnProduct(
  data: Record<string, unknown>,
  extraIds: string[] = [],
): boolean {
  const id = resolveProductId(data);
  if (!id) return true;
  return OWN_PRODUCT_IDS.has(id) || extraIds.includes(id);
}

/**
 * Verify a Polar webhook using the Standard Webhooks spec
 * (https://www.standardwebhooks.com). Polar signs `${id}.${timestamp}.${body}`
 * with HMAC-SHA256 using the base64 secret (whsec_ prefix), and sends the
 * result base64-encoded as space-delimited `v1,<sig>` entries.
 */
export async function verifyPolarSignature(
  reqHeaders: Headers,
  rawBody: string,
  secrets: string[],
): Promise<boolean> {
  const id = reqHeaders.get("webhook-id");
  const timestamp = reqHeaders.get("webhook-timestamp");
  const sigHeader = reqHeaders.get("webhook-signature");
  if (!id || !timestamp || !sigHeader || !secrets.length) return false;

  // Replay protection: reject timestamps more than 5 minutes from now.
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  const skew = Math.abs(Math.floor(Date.now() / 1000) - ts);
  if (skew > 300) return false;

  const signed = new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`);

  // Each Polar organization signs with its own secret, and during the move to a
  // dedicated org both deliver at once: the old org still sends renewals and
  // cancellations for the grandfathered subscriptions while the new one sends
  // new signups. Accept a signature from any configured secret.
  for (const secret of secrets) {
    for (const keyBytes of candidateKeys(secret)) {
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBuf = await crypto.subtle.sign("HMAC", key, signed);
      const expected = bytesToBase64(new Uint8Array(sigBuf));

      // Header may carry multiple space-delimited signatures (key rotation).
      const match = sigHeader.split(" ").some((part) => {
        const [version, sig] = part.split(",");
        return version === "v1" && sig != null && timingSafeEqual(sig, expected);
      });
      if (match) return true;
    }
  }

  return false;
}

/**
 * The HMAC key bytes to try for one secret.
 *
 * A secret copied from the Polar dashboard looks like `polar_whs_...`, and the
 * key is the raw UTF-8 of the whole string: Polar's `validateEvent`
 * base64-encodes the secret before handing it to the Standard Webhooks library,
 * which base64-decodes it straight back. Getting this wrong meant zero license
 * rows were ever created and the first paying customer got no key.
 *
 * A secret minted through `POST /v1/webhooks/endpoints` comes back as
 * `whsec_<base64>`, the canonical Standard Webhooks shape, where the key is the
 * base64-decoded remainder. Rather than bet a customer's first purchase on
 * which convention applies, try both. Two extra HMACs on a rejected request.
 */
export function candidateKeys(secret: string): Uint8Array[] {
  if (!secret) return [];
  const keys = [new TextEncoder().encode(secret)];

  const marker = secret.indexOf("_");
  if (marker > 0) {
    const body = secret.slice(marker + 1);
    try {
      const bin = atob(body);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (bytes.length) keys.push(bytes);
    } catch {
      // Not base64: the raw-UTF-8 candidate is the only one.
    }
  }

  return keys;
}

export interface LookupRow {
  key: string;
  tier: string;
  active: number;
  expires_at: string | null;
  source: string | null;
  /** Both are read by `isLicenseUsable`; absent on pre-migration rows. */
  canceled_at?: string | null;
  revoked_at?: string | null;
}

/**
 * Which key to show someone who looks up their email.
 *
 * A user can legitimately hold two rows: the trial they started and the
 * subscription they then bought. Newest-first alone would hand a paying
 * customer their dead trial key, which validates as free and looks exactly like
 * "I paid and it does not work". Paid always wins; an expired trial is not
 * offered at all.
 */
export function pickLookupRow(rows: LookupRow[], now: Date): LookupRow | null {
  const usable = rows.filter((r) => isLicenseUsable(r, now).usable);
  return usable.find((r) => r.source !== "trial") ?? usable[0] ?? null;
}

/**
 * The subscriptions a trial key may stand in for: the trialist bought Pro with
 * the address the trial was started from.
 *
 * Buying does not change the trial row, and the paid key arrives by email.
 * Someone who pays from the trial-ending mail and goes back to work still has
 * the trial key on their machine, and the day it expires they were told "your
 * trial has ended, $9/month" by the product they had just paid for. The first
 * trial to convert, on 18 October, was one day from exactly that. So /validate
 * answers a trial key with the subscription's verdict, and the customer has
 * nothing to swap.
 *
 * Two conditions keep this from being a way to get Pro off someone else's
 * subscription. The subscription must have been bought after the trial began:
 * /trial checks for a live subscription before it mints anything, so a trial
 * started on a paying customer's address is never created, and the only trial
 * that precedes a purchase is the one the buyer tried first. And the
 * subscription must be unclaimed, or claimed by the machine that ran the trial,
 * the same fingerprint a pre-31-October claim recorded. A stranger's trial on an
 * address that then buys within the window below still passes: that needs them to
 * foresee the purchase, the owner has been mailed about the trial, and it reveals
 * nothing of the owner's. It is the remaining cost of a trial with no mailbox check.
 *
 * Both timestamps can be either ISO shape (see `TRIAL_REMINDER_SQL`), so both
 * sides go through `replace` before they are compared.
 */
/**
 * How long after a trial starts a purchase still counts as that trial's. /trial
 * cannot verify the address, so without a limit a trial started on someone else's
 * address would ride any purchase they ever made. The longest trial, the mail the
 * day after, and two weeks to act on it; row 82 converted on day 6. A later buyer is not
 * stranded: the gate tells them asc_start_trial mails their paid key.
 */
const TRIAL_TO_PURCHASE_DAYS = TRIAL_DAYS + 14;

export const TRIAL_SUBSCRIPTION_SQL = `SELECT p.key, p.tier, p.active, p.expires_at, p.source,
            p.canceled_at, p.revoked_at
       FROM licenses t
       JOIN licenses p
         ON lower(p.email) = lower(t.email)
        AND p.source = 'polar'
      WHERE t.key = ?
        AND t.source = 'trial'
        AND t.email IS NOT NULL
        AND replace(p.created_at, ' ', 'T') >= replace(t.created_at, ' ', 'T')
        AND julianday(replace(p.created_at, ' ', 'T')) - julianday(replace(t.created_at, ' ', 'T')) <= ${TRIAL_TO_PURCHASE_DAYS}
        AND (p.claim_fingerprint IS NULL OR p.claim_fingerprint = t.trial_fingerprint)
      ORDER BY p.created_at DESC, p.id DESC`;

export const ACTIVE_EVENTS = new Set([
  "subscription.created",
  "subscription.updated",
  "subscription.active",
  // A renewal starts a new billing period. Polar sends `cycled` for it, and
  // historically `updated` too; handling only `updated` would leave a renewed
  // customer on last period's `expires_at` if that ever stops being sent, and
  // they would fall to the free tier once the grace window closed.
  "subscription.cycled",
  // Both mean access resumes with a fresh period end.
  "subscription.uncanceled",
  "subscription.resumed",
]);
// In Polar, `subscription.canceled` means "will not renew": the customer keeps
// access until the period they already paid for ends. Only `revoked` means
// access ends now. Treating both as immediate revocation took away time
// customers had paid for, which is the one thing a license server must not do.
export const CANCEL_EVENTS = new Set([
  "subscription.canceled",
  "subscription.revoked",
]);
export const IMMEDIATE_REVOKE_EVENTS = new Set(["subscription.revoked"]);
// Statuses that mean the subscription is NOT usable even though an
// active-type event fired. Anything else (active, trialing, past_due,
// incomplete, or absent) is treated as active so a paying customer is
// never left without a key.
//
// `canceled` is deliberately NOT here. Polar sets it the moment a customer
// turns off renewal, while `current_period_end` is still in the future and they
// are still entitled. It arrives on a `subscription.updated`, so listing it as
// dead demoted a paying customer the instant they cancelled, taking away time
// they had already paid for. The CANCEL_EVENTS path was fixed for this in
// v1.8.2; this is the same bug through the other door, and a sandbox
// cancellation reproduced it against the live worker. `revoked` is what ends
// access, and expires_at ends it naturally otherwise.
const DEAD_STATUSES = new Set([
  "revoked",
  "incomplete_expired",
  "unpaid",
]);

/**
 * Every asc-mcp Pro product, across organizations.
 *
 * Polar delivers each event to EVERY webhook endpoint registered in the
 * organization, so an endpoint in a shared org receives the other products'
 * sales too. That has already caused a real incident on this account: one
 * project's test purchase fanned out and minted three stray licenses plus
 * welcome emails in a sibling project. The old org sold asc-mcp alongside other
 * products, so without this guard someone else's subscription would mint an
 * asc-mcp Pro key and email it to them.
 */
const OWN_PRODUCT_IDS = new Set([
  // Original product, in the shared organization c16ec812.
  "7cf11984-03f1-4251-b765-4c0abb3ab99f",
  // Dedicated asc-mcp organization 3bef20c6, where new signups go.
  "7cd3dd0b-7ee2-43db-a920-f7d4371f9d9a",
]);

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * Constant-time string compare. Used for webhook signatures and for the admin
 * tokens: `!==` short-circuits on the first differing character, which leaks
 * the prefix of a secret to anyone willing to measure.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** How long a deletion confirmation link stays valid. */
export const DELETE_TOKEN_TTL_MS = 60 * 60 * 1000;

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signDeleteToken(
  secret: string,
  email: string,
  expiresAt: number,
): Promise<string> {
  return `${expiresAt}.${await hmacHex(secret, `${email}.${expiresAt}`)}`;
}

export async function verifyDeleteToken(
  secret: string,
  email: string,
  token: string,
  now: number,
): Promise<boolean> {
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expiresAt = Number(token.slice(0, dot));
  if (!Number.isFinite(expiresAt) || expiresAt < now) return false;
  const expected = await signDeleteToken(secret, email, expiresAt);
  return timingSafeEqual(token, expected);
}

/**
 * The token in an unsubscribe link. Signed with the same secret as a deletion
 * link and deliberately not interchangeable with one: the message starts with a
 * purpose and a newline, and no address that passes `isValidEmail` contains a
 * newline, so no deletion signature can ever equal an unsubscribe one.
 *
 * It does not expire. A reminder read three months late must still be
 * refusable, and the only thing the link can do is stop mail.
 */
export async function signUnsubscribeToken(secret: string, email: string): Promise<string> {
  return hmacHex(secret, `unsubscribe\n${email.trim().toLowerCase()}`);
}

export async function verifyUnsubscribeToken(
  secret: string,
  email: string,
  token: string,
): Promise<boolean> {
  return timingSafeEqual(token, await signUnsubscribeToken(secret, email));
}

/** The link for one address, or null when no signing secret is configured. */
export async function buildUnsubscribeUrl(
  secret: string | null,
  email: string,
): Promise<string | null> {
  if (!secret) return null;
  const address = email.trim().toLowerCase();
  const token = await signUnsubscribeToken(secret, address);
  return `${UNSUBSCRIBE_URL}?email=${encodeURIComponent(address)}&token=${token}`;
}


/**
 * Tokens that appear in the user-agent of something that is not a person.
 *
 * Kept to strings that no shipping browser sends, because the cost of the two
 * mistakes is not symmetric: counting a crawler as a buyer only corrupts a
 * number, while refusing to redirect a real person loses the sale this whole
 * product exists to make.
 *
 * `preview`, `scanner`, `fetch` and `proxy` are here because corporate mail
 * gateways open every link in a message before the recipient does. One of them,
 * on the trial row 77 of 17 September, opened our buy link with the
 * address rewritten to a scrambled copy at the same company domain and the tool name scrambled
 * to `gevby_fzbvy`, which is how we know they rewrite payloads too.
 */
const AUTOMATED_UA_TOKENS = [
  "bot",
  "crawl",
  "spider",
  "slurp",
  "preview",
  "scanner",
  "monitor",
  "curl/",
  "wget",
  "python-requests",
  "python-urllib",
  "okhttp",
  "go-http-client",
  "java/",
  "headless",
  "phantomjs",
  "lighthouse",
  "axios",
  "node-fetch",
  "undici",
  "libwww",
  "httpclient",
  "facebookexternalhit",
  "whatsapp",
  "telegrambot",
  "slackbot",
  "discordbot",
  "proxy",
];

/** What a single hit on /go was, and what to do about it. */
export interface GoVisit {
  /** False only for something we are confident is a person clicking. */
  automated: boolean;
  /** Whether to send the 302. A refused redirect returns 204. */
  redirect: boolean;
}

/**
 * Decide whether a hit on /go is a buying human.
 *
 * This exists because the one demand number this product owns was fiction.
 * Between 3 and 21 September /go recorded one or two `site_pricing`
 * "checkout clicks" almost every day while the site had no analytics, nobody
 * arrived from anywhere, and Polar recorded 70 checkout sessions and zero
 * orders. Every GET of the redirect counted, and every redirect that was
 * followed opened a Polar checkout session, so crawlers and link scanners
 * following a plain `<a href>` produced a daily drumbeat of fake intent that
 * made the funnel look alive.
 *
 * Two different decisions come out of one classification, on purpose:
 *
 * - **Counting** is aggressive. Anything that does not look like a browser is
 *   recorded under a separate `kind` rather than discarded, so the noise stays
 *   measurable instead of becoming invisible.
 * - **Redirecting** is conservative. It is withheld only from an explicit
 *   prefetch and from a user-agent that names itself as a crawler; both of
 *   those are software that never buys, and not sending them on stops them
 *   opening a Polar checkout session. Everything else is still sent to
 *   checkout, because a false positive here costs a customer.
 */
export function classifyGoVisit(
  userAgent: string | null | undefined,
  prefetchHints: (string | null | undefined)[],
  method = "GET",
): GoVisit {
  // Chrome, Firefox and Safari all announce a speculative load, and a browser
  // that is guessing at a navigation is not a person who has decided to buy.
  if (prefetchHints.some((h) => typeof h === "string" && h.trim() !== "")) {
    return { automated: true, redirect: false };
  }

  const ua = (userAgent ?? "").toLowerCase().trim();

  // A HEAD is never a click: nothing renders a payment page from one.
  if (method.toUpperCase() === "HEAD") return { automated: true, redirect: true };

  // No user-agent at all is a script. It still gets the redirect, because a
  // stripped header is also what some privacy tooling does to a real request.
  if (ua === "") return { automated: true, redirect: true };

  if (AUTOMATED_UA_TOKENS.some((t) => ua.includes(t))) {
    return { automated: true, redirect: false };
  }

  // Every shipping browser sends this, and nothing else here needs to be true
  // for a redirect, only for the count to be trusted.
  if (!ua.includes("mozilla/5.0")) return { automated: true, redirect: true };

  return { automated: false, redirect: true };
}

/**
 * The pages the site beacon is allowed to name, and what each is counted as.
 *
 * An allowlist rather than a sanitiser because the value arrives from a public
 * endpoint and ends up in a stored string. Anything not on it counts as
 * `other`, so a new page is under-reported until it is added here, which is the
 * safe direction: a typo or a probe cannot create rows.
 */
const BEACON_PATHS: Record<string, string> = {
  "/": "home",
  "/index.html": "home",
  "/writing/license-server/": "writing_license_server",
  "/writing/license-server": "writing_license_server",
  "/writing/app-store-connect-api-limits/": "writing_api_limits",
  "/writing/app-store-connect-api-limits": "writing_api_limits",
  "/writing/itms-91053/": "writing_itms_91053",
  "/writing/itms-91053": "writing_itms_91053",
};

/**
 * Which page a beacon hit belongs to.
 *
 * The site has no analytics of any kind, which is why every conversation about
 * the funnel since August has been about ratios with no denominator: 9 trials
 * out of how many visitors is unanswerable, so there has never been a way to
 * tell a traffic problem from a page problem. This is the smallest thing that
 * answers it, and it deliberately stores no more than the /go counter does: a
 * date, a page name and a number.
 */
export function beaconPage(path: string | null | undefined): string {
  if (typeof path !== "string") return "other";
  // A query string or fragment is never part of the identity of these pages.
  const clean = path.split("?")[0].split("#")[0];
  return BEACON_PATHS[clean] ?? "other";
}

/** The counted redirect to checkout, used by every link we control. */
export const GO_URL = "https://asc-mcp-license.remewdy.workers.dev/go";

/** The license page, linked from every email so a lost key is self-serve. */
export const KEY_PAGE_URL = "https://asc-mcp-license.remewdy.workers.dev/key";

export const UNSUBSCRIBE_URL = "https://asc-mcp-license.remewdy.workers.dev/unsubscribe";

/** Who sends the mail and who controls the data. The policy prints the same two. */
export const CONTROLLER_IDENTITY = "Povilas Konopackas, sole trader, Lithuania";
export const CONTACT_EMAIL = "povkonop@gmail.com";

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The config block both emails show. Only the Issuer ID is left to fill in. */
const configSnippet = (key: string) => `{
  "mcpServers": {
    "appstore-connect": {
      "command": "npx",
      "args": ["-y", "@pofky/asc-mcp"],
      "env": {
        "ASC_ISSUER_ID": "YOUR_ISSUER_ID",
        "ASC_LICENSE_KEY": "${key}"
      }
    }
  }
}`;

export interface EmailContent {
  subject: string;
  html: string;
  text: string;
}

/**
 * The closing block of any mail that is about the product rather than part of
 * delivering it: who is writing, why this person is getting it, and how to make
 * it stop. The privacy policy promises all three on every such message, so they
 * are built in one place and a new sender cannot leave one out.
 *
 * `unsubscribeUrl` is null only when no signing secret is configured. The reply
 * route still works then, which is why it is always named.
 */
export function marketingFooter(
  reason: string,
  unsubscribeUrl: string | null,
): { html: string; text: string } {
  const optOutHtml = unsubscribeUrl
    ? `<a href="${escapeHtml(unsubscribeUrl)}" style="color:#888">Unsubscribe</a>, or reply with the word stop.`
    : "To stop these, reply with the word stop.";
  const optOutText = unsubscribeUrl
    ? `Unsubscribe: ${unsubscribeUrl} , or reply with the word stop.`
    : "To stop these, reply with the word stop.";

  return {
    html: `<p style="color:#888;font-size:12px;border-top:1px solid #eee;margin-top:24px;padding-top:12px">${CONTROLLER_IDENTITY}. ${CONTACT_EMAIL}. ${escapeHtml(reason)} ${optOutHtml}</p>`,
    text: ["", "--", `${CONTROLLER_IDENTITY}. ${CONTACT_EMAIL}.`, reason, optOutText].join("\n"),
  };
}

/** Why a trialist is getting a reminder. Stated in the mail, per the policy. */
export const TRIAL_MAIL_REASON = "You are getting this because you started a free trial of asc-mcp.";

/**
 * Headers that give a mail client its own unsubscribe button. With a link, the
 * POST form is RFC 8058 one-click; without one, the mailbox is the only route.
 */
export function unsubscribeHeaders(unsubscribeUrl: string | null): Record<string, string> {
  const mailto = `<mailto:${CONTACT_EMAIL}?subject=stop>`;
  if (!unsubscribeUrl) return { "List-Unsubscribe": mailto };
  return {
    "List-Unsubscribe": `<${unsubscribeUrl}>, ${mailto}`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/**
 * The trial key email.
 *
 * Pure, and in this file, so what a customer actually receives can be asserted
 * in tests. Reading the real thing in an inbox found two things worth fixing:
 * it claimed the key had already been written into the reader's config, which
 * is false for a one-click bundle install and false whenever the agent could
 * not find a config file and said so; and its upgrade link was the raw Polar
 * URL, so the one click that matters most, a trial user deciding to pay, was
 * the only one not counted, and it made them retype the address we already had.
 */
export function trialEmailContent(
  key: string,
  expires: string | null,
  email: string,
  unsubscribeUrl: string | null,
): EmailContent {
  const safeKey = escapeHtml(key);
  // Said here because this is the first thing the address ever receives: the
  // chance to refuse the two reminders has to exist before the first of them,
  // and this mail reaches every client version, which the tool's own notice
  // does not.
  const optOutHtml = unsubscribeUrl
    ? `<a href="${escapeHtml(unsubscribeUrl)}">unsubscribe here</a>, or reply with the word stop`
    : "reply with the word stop";
  const optOutText = unsubscribeUrl
    ? `${unsubscribeUrl} , or reply with the word stop`
    : "reply with the word stop";
  const ends = expires ? new Date(expires).toUTCString() : `${TRIAL_DAYS} days from now`;
  // Through the counted redirect, not the raw Polar link: a trial user deciding
  // to pay is the single most valuable click this product has, and it was the
  // only one not being counted. `/go` carries the prefill through.
  const checkout = `${GO_URL}?tool=trial_email&email=${encodeURIComponent(email)}`;

  const html = `
    <div style="font-family:-apple-system,system-ui,sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e">
      <h1 style="font-size:20px">Your asc-mcp Pro trial: one release, free</h1>
      <p>All 45 tools are unlocked on this key for one full release. It runs until ${TRIAL_AFTER_SUBMIT_DAYS} days after you first submit a version to App Review, and no later than <strong>${escapeHtml(ends)}</strong>. No card, nothing to cancel.</p>
      <div style="background:#f4f4fb;border:1px solid #ddd;border-radius:8px;padding:16px;font-family:monospace;font-size:18px;letter-spacing:1px;text-align:center">${safeKey}</div>
      <p>Your agent usually writes this into your MCP config for you, and tells you when it could not. Here it is either way, for a second machine or to paste in yourself:</p>
      <pre style="background:#f4f4fb;border-radius:8px;padding:14px;overflow-x:auto;font-size:13px">${configSnippet(safeKey)}</pre>
      <p>If your <code>.p8</code> is in <code>~/.appstoreconnect/private_keys/</code>, that block is complete once you fill in your Issuer ID. If the key lives somewhere else, add <code>ASC_PRIVATE_KEY_PATH</code> to the same env block. On Claude for macOS or Windows there is no config file: paste the key into the extension's own License key field.</p>
      <p><strong>Worth trying first:</strong> ask your agent to run a release preflight on the app you ship next. Then let it take that release all the way to App Review.</p>
      <p>When the trial ends, Pro is ${PRO_PRICE}: <a href="${checkout}">subscribe here</a>. Cancel any time.</p>
      <p style="color:#666;font-size:14px">Lost this key? Retrieve it any time at <a href="${KEY_PAGE_URL}">the license page</a>.</p>
      <p style="color:#666;font-size:14px">Hit a bug, or something did not work? Just reply to this email. A person reads it.</p>
      <p style="color:#666;font-size:14px">You will get one reminder shortly before the trial ends and one note after it. To get neither: ${optOutHtml}.</p>
    </div>`;

  const text = [
    "Your asc-mcp Pro trial: one release, free",
    "",
    `All 45 tools are unlocked on this key for one full release. It runs until ${TRIAL_AFTER_SUBMIT_DAYS} days after`,
    `you first submit a version to App Review, and no later than ${ends}. No card, nothing to cancel.`,
    "",
    `  ${key}`,
    "",
    "Your agent usually writes this into your MCP config for you, and tells you when it could not.",
    "Here it is either way, for a second machine or to paste in yourself:",
    "",
    configSnippet(key),
    "",
    "If your .p8 is in ~/.appstoreconnect/private_keys/, that block is complete once you fill in",
    "your Issuer ID. If the key lives somewhere else, add ASC_PRIVATE_KEY_PATH to the same env",
    "block. On Claude for macOS or Windows there is no config file: paste the key into the",
    "extension's own License key field.",
    "",
    "Worth trying first: ask your agent to run a release preflight on the app you ship next.",
    "Then let it take that release all the way to App Review.",
    "",
    `When the trial ends, Pro is ${PRO_PRICE}, cancel any time: ${checkout}`,
    `Lost this key? Retrieve it any time at ${KEY_PAGE_URL}`,
    "",
    "Hit a bug, or something did not work? Just reply to this email. A person reads it.",
    "",
    "You will get one reminder shortly before the trial ends and one note after it.",
    `To get neither: ${optOutText}.`,
  ].join("\n");

  return { subject: "Your asc-mcp Pro trial key: one release, free", html, text };
}

/** The paid license email, sent on a subscription and on a key lookup. */
export function licenseEmailContent(key: string): EmailContent {
  const safeKey = escapeHtml(key);

  const html = `
    <div style="font-family:-apple-system,system-ui,sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e">
      <h1 style="font-size:20px">Your asc-mcp Pro license</h1>
      <p>Here is your license key. It is sent when you subscribe and when someone asks for it on the license page, always to this address only. If you did not ask for it, nothing has changed and you can ignore this.</p>
      <div style="background:#f4f4fb;border:1px solid #ddd;border-radius:8px;padding:16px;font-family:monospace;font-size:18px;letter-spacing:1px;text-align:center">${safeKey}</div>
      <p>If a license key is already set in your client config or in the extension's License key field, replace it with this one, because that setting wins after a restart.</p>
      <p>To set it: if your <code>.p8</code> is in <code>~/.appstoreconnect/private_keys/</code>, this block is complete once you fill in your Issuer ID. If the key lives somewhere else, add <code>ASC_PRIVATE_KEY_PATH</code> to the same env block. On Claude for macOS or Windows there is no config file: paste the key into the extension's own License key field. In the Claude Code plugin it is the License key option in the plugin's settings. Otherwise the block goes in your client's MCP config: <code>~/.claude.json</code> for Claude Code, <code>~/.cursor/mcp.json</code> for Cursor, <code>~/.codeium/windsurf/mcp_config.json</code> for Windsurf.</p>
      <pre style="background:#f4f4fb;border-radius:8px;padding:14px;overflow-x:auto;font-size:13px">${configSnippet(safeKey)}</pre>
      <p>Not set up yet? Drop your <code>.p8</code> into <code>~/.appstoreconnect/private_keys/</code> and run <code>npx @pofky/asc-mcp init --write</code>; it asks for your Issuer ID and this key, then writes the config for you.</p>
      <p><strong>Next step:</strong> save your config and restart your agent (Claude Code, Cursor, Windsurf, etc.), then ask it to run <code>asc_setup_check</code>; the License line says Pro.</p>
      <p style="color:#666;font-size:14px">You can have this key emailed again any time from <a href="${KEY_PAGE_URL}">the license page</a>. Keep it private; it unlocks Pro tools on your machine.</p>
      <p style="color:#666;font-size:14px">Questions or trouble? Just reply to this email.</p>
    </div>`;

  const text = [
    "Your asc-mcp Pro license",
    "",
    "Here is your license key. It is sent when you subscribe and when someone asks for it on the license page, always to this address only. If you did not ask for it, nothing has changed and you can ignore this.",
    "",
    `  ${key}`,
    "",
    "If a license key is already set in your client config or in the extension's License key field,",
    "replace it with this one, because that setting wins after a restart.",
    "",
    "To set it: if your .p8 is in ~/.appstoreconnect/private_keys/, this block is",
    "complete once you fill in",
    "your Issuer ID. If the key lives somewhere else, add ASC_PRIVATE_KEY_PATH to the same env",
    "block. On Claude for macOS or Windows there is no config file: paste the key into the",
    "extension's own License key field. In the Claude Code plugin it is the License key option in",
    "the plugin's settings. Otherwise the block goes in your client's MCP config: ~/.claude.json",
    "for Claude Code, ~/.cursor/mcp.json for Cursor, ~/.codeium/windsurf/mcp_config.json for",
    "Windsurf.",
    "",
    configSnippet(key),
    "",
    "Not set up yet? Drop your .p8 into ~/.appstoreconnect/private_keys/ and run",
    "npx @pofky/asc-mcp init --write; it asks for your Issuer ID and this key, then writes the",
    "config for you.",
    "",
    "Next step: save your config, restart your agent, then ask it to run asc_setup_check; the",
    "License line says Pro.",
    "",
    `You can have this key emailed again any time from ${KEY_PAGE_URL}. Keep it private; it unlocks Pro`,
    "tools on your machine.",
    "",
    "Questions or trouble? Just reply to this email.",
  ].join("\n");

  return { subject: "Your asc-mcp Pro license key", html, text };
}

/**
 * How long after a trial expires the "it stopped working" mail may still go
 * out. Past this the message stops being useful and starts being cold mail: the
 * person has moved on, and reminding them of a tool they tried three weeks ago
 * buys nothing and costs sender reputation. It also stops the first cron run
 * after this feature ships from mailing every trial that ever lapsed.
 */
export const LAPSED_EMAIL_WINDOW_DAYS = 3;

/**
 * How far ahead of expiry the "one day left" mail goes out. The window is wider
 * than a day so a cron run that drifts, or one that fails and catches up on the
 * next tick, still reaches the row before its key stops working.
 */
export const ENDING_EMAIL_WINDOW_HOURS = 30;

/** A trial row as the reminder query returns it. */
export interface TrialRow {
  id: number;
  email: string | null;
  key: string;
  expires_at: string | null;
  source: string;
  revoked_at?: string | null;
  canceled_at?: string | null;
  trial_ending_emailed_at?: string | null;
  trial_lapsed_emailed_at?: string | null;
}

/**
 * The rows the reminder run may mail. Here rather than beside its one caller
 * because workerd refuses to start an entry module that exports anything but a
 * handler, and a test has to be able to run this exact statement against a real
 * SQLite table instead of a description of it.
 *
 * The first NOT EXISTS keeps a buyer out; the comment at the call site in index.ts
 * says why. The second keeps out anyone who has opted out, on any row sharing the
 * address in any case, because the opt-out is a fact about a mailbox and not
 * about one license.
 */
export const TRIAL_REMINDER_SQL = `SELECT id, email, key, expires_at, source, revoked_at, canceled_at,
            trial_ending_emailed_at, trial_lapsed_emailed_at
       FROM licenses t
      WHERE source = 'trial'
        AND replace(expires_at, ' ', 'T') >= ?
        AND replace(expires_at, ' ', 'T') <= ?
        AND NOT EXISTS (
              SELECT 1 FROM licenses p
               WHERE p.source = 'polar'
                 AND p.revoked_at IS NULL
                 AND lower(p.email) = lower(t.email)
            )
        AND NOT EXISTS (
              SELECT 1 FROM licenses o
               WHERE o.marketing_opt_out_at IS NOT NULL
                 AND lower(o.email) = lower(t.email)
            )`;

/**
 * Which trial rows are due which reminder, decided in one pure pass so the
 * rules can be tested without a database or an email provider.
 *
 * A row is never in both lists on the same run: an expiry cannot be both in the
 * next 30 hours and already in the past. The idempotency columns are checked
 * here rather than in SQL so a row that was mailed once is visibly skipped
 * rather than silently absent.
 */
export function selectTrialReminders(
  rows: TrialRow[],
  now: Date,
): { ending: TrialRow[]; lapsed: TrialRow[] } {
  const ending: TrialRow[] = [];
  const lapsed: TrialRow[] = [];
  const ms = now.getTime();

  for (const row of rows) {
    // Only self-served trials. A paid row's expiry is a renewal date, and
    // telling a paying customer their access is about to end would be false.
    if (row.source !== "trial") continue;
    if (!row.email || !isValidEmail(row.email)) continue;
    if (!row.expires_at) continue;
    // Someone who asked to be gone, or was revoked, does not get mail.
    if (row.revoked_at || row.canceled_at) continue;

    const end = new Date(row.expires_at).getTime();
    if (Number.isNaN(end)) continue;

    if (end > ms) {
      const hoursLeft = (end - ms) / (60 * 60 * 1000);
      if (hoursLeft <= ENDING_EMAIL_WINDOW_HOURS && !row.trial_ending_emailed_at) {
        ending.push(row);
      }
      continue;
    }

    const daysSince = (ms - end) / (24 * 60 * 60 * 1000);
    if (daysSince <= LAPSED_EMAIL_WINDOW_DAYS && !row.trial_lapsed_emailed_at) {
      lapsed.push(row);
    }
  }

  return { ending, lapsed };
}

/**
 * The day-before mail. Deliberately not a countdown: it names the two tools
 * that answer "is this worth $9" and puts the price and the link one click
 * away, while the key still works and trying them costs nothing.
 */
export function trialEndingEmailContent(
  key: string,
  expires: string | null,
  email: string,
  unsubscribeUrl: string | null,
): EmailContent {
  const safeKey = escapeHtml(key);
  const ends = expires ? new Date(expires).toUTCString() : "tomorrow";
  const checkout = `${GO_URL}?tool=trial_ending_email&email=${encodeURIComponent(email)}`;
  const footer = marketingFooter(TRIAL_MAIL_REASON, unsubscribeUrl);

  const html = `
    <div style="font-family:-apple-system,system-ui,sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e">
      <h1 style="font-size:20px">Your asc-mcp trial ends tomorrow</h1>
      <p>The key below stops unlocking the write and control tools on <strong>${escapeHtml(ends)}</strong>. The read tools keep working after that; metadata, screenshots, builds, submit and release do not.</p>
      <div style="background:#f4f4fb;border:1px solid #ddd;border-radius:8px;padding:16px;font-family:monospace;font-size:18px;letter-spacing:1px;text-align:center">${safeKey}</div>
      <p><strong>If you have not tried these two yet, do it today</strong>, while the trial is still on:</p>
      <ul>
        <li>Ask your agent for a <code>release_preflight</code> on the app you are shipping next. It lists what Apple will bounce before you submit.</li>
        <li>Ask it for a <code>daily_briefing</code>. One answer across every app: version states, what is waiting on you, new reviews.</li>
      </ul>
      <p>To keep everything, Pro is ${PRO_PRICE}, cancel any time: <a href="${checkout}">subscribe here</a>. The yearly plan is $49, less than six months of the monthly one ($54). Your existing config keeps working; the key in it is replaced by the one you get back.</p>
      <p style="color:#666;font-size:14px">Not for you? Nothing to cancel. One short automated note goes out after the trial ends. To get neither that nor anything else from me, use the unsubscribe link below or reply with the word stop.</p>
      <p style="color:#666;font-size:14px">Something did not work during the trial? Reply to this email and tell me. A person reads it, and a bug report is worth more to me than the subscription.</p>
      ${footer.html}
    </div>`;

  const text = [
    "Your asc-mcp trial ends tomorrow",
    "",
    `The key below stops unlocking the write and control tools on ${ends}. The read tools keep`,
    "working after that; metadata, screenshots, builds, submit and release do not.",
    "",
    `  ${key}`,
    "",
    "If you have not tried these two yet, do it today, while the trial is still on:",
    "",
    "  - Ask your agent for a release_preflight on the app you are shipping next. It lists what",
    "    Apple will bounce before you submit.",
    "  - Ask it for a daily_briefing. One answer across every app: version states, what is",
    "    waiting on you, new reviews.",
    "",
    `To keep everything, Pro is ${PRO_PRICE}, cancel any time: ${checkout}`,
    "The yearly plan is $49, less than six months of the monthly one ($54).",
    "Your existing config keeps working; the key in it is replaced by the one you get back.",
    "",
    "Not for you? Nothing to cancel. One short automated note goes out after the trial ends.",
    "To get neither that nor anything else from me, use the unsubscribe link below or reply",
    "with the word stop.",
    "",
    "Something did not work during the trial? Reply to this email and tell me. A person reads",
    "it, and a bug report is worth more to me than the subscription.",
    footer.text,
  ].join("\n");

  return { subject: "Your asc-mcp Pro trial ends tomorrow", html, text };
}

/**
 * The day-after mail, and the last one. Its whole job is to say what stopped
 * working, because the failure a lapsed user sees is a tool refusing inside an
 * agent transcript they may not read carefully, and to make the ask once.
 */
export function trialLapsedEmailContent(
  email: string,
  unsubscribeUrl: string | null,
): EmailContent {
  const checkout = `${GO_URL}?tool=trial_lapsed_email&email=${encodeURIComponent(email)}`;
  const footer = marketingFooter(TRIAL_MAIL_REASON, unsubscribeUrl);

  const html = `
    <div style="font-family:-apple-system,system-ui,sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e">
      <h1 style="font-size:20px">Your asc-mcp trial has ended</h1>
      <p>Your free release is over. <code>list_apps</code>, <code>app_details</code> and <code>review_status</code> still work on the same key and always will. Everything that writes to App Store Connect, and the intelligence tools, now refuse.</p>
      <p>Pro is ${PRO_PRICE}, cancel any time: <a href="${checkout}">subscribe here</a>. You get a new key by email in seconds; swap it into the same <code>ASC_LICENSE_KEY</code> line and nothing else changes.</p>
      <p><strong>If you decided against it, that is useful to me.</strong> Reply with one line saying why: it did not do what you needed, it broke, it is too expensive, you ship too rarely to care. I read every reply, and that answer is worth more than the subscription.</p>
      <p style="color:#666;font-size:14px">This is the last automated email about the trial.</p>
      ${footer.html}
    </div>`;

  const text = [
    "Your asc-mcp trial has ended",
    "",
    "Your free release is over. list_apps, app_details and review_status still work on the same key",
    "and always will. Everything that writes to App Store Connect, and the intelligence tools,",
    "now refuse.",
    "",
    `Pro is ${PRO_PRICE}, cancel any time: ${checkout}`,
    "You get a new key by email in seconds; swap it into the same ASC_LICENSE_KEY line and",
    "nothing else changes.",
    "",
    "If you decided against it, that is useful to me. Reply with one line saying why: it did not",
    "do what you needed, it broke, it is too expensive, you ship too rarely to care. I read every",
    "reply, and that answer is worth more than the subscription.",
    "",
    "This is the last automated email about the trial.",
    footer.text,
  ].join("\n");

  return { subject: "Your asc-mcp trial has ended", html, text };
}

/** The tags our own links carry. A value that only makes sense through ROT13 is a mail gateway's rewrite. */
const OWN_LINK_TAGS = ["trial_ending_email", "trial_lapsed_email", "failed_renewal_email", "site_pricing", "trial_unavailable"];
const rot13 = (s: string) => s.replace(/[a-z]/gi, (c) => {
  const base = c <= "Z" ? 65 : 97;
  return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
});
export function isScrambledTag(tool: string): boolean {
  return OWN_LINK_TAGS.includes(rot13(tool));
}
