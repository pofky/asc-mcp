/**
 * License validation CF Worker for ASC MCP (@pofky/asc-mcp).
 *
 * Endpoints:
 *   POST /validate       - check a license key, return tier
 *   POST /webhook/polar  - Polar subscription webhook (create/cancel keys)
 *   POST /trial          - mint a one-release Pro trial (in-agent, no card)
 *   POST /trial/submitted - a trial key submitted its release: trial ends TRIAL_AFTER_SUBMIT_DAYS later
 *   GET  /go             - counted redirect to checkout (buy-intent attribution)
 *   GET  /health         - liveness check
 *   GET  /success        - post-checkout redirect
 *   GET  /key            - key retrieval form
 *   POST /key            - emails the key to the address, if it has one (rate-limited)
 *   GET  /admin/stats    - intent + trial funnel (ADMIN_TOKEN)
 *   POST /delete         - request deletion; emails a signed confirmation link
 *   GET  /delete/confirm - the signed link; this is what actually deletes
 */

import {
  CHECKOUT_URL,
  TRIAL_DAYS,
  TRIAL_AFTER_SUBMIT_DAYS,
  trialExpiryAfterSubmit,
  isValidToolName,
  isValidFingerprint,
  isValidEmail,
  trialExpiry,
  daysRemaining,
  classifyGoVisit,
  isScrambledTag,
  beaconPage,
  buildCheckoutUrl,
  trialEmailContent,
  trialEndingEmailContent,
  trialLapsedEmailContent,
  selectTrialReminders,
  LAPSED_EMAIL_WINDOW_DAYS,
  ENDING_EMAIL_WINDOW_HOURS,
  licenseEmailContent,
  isLicenseUsable,
  computeActiveFlag,
  shouldBeActive,
  classifyPolarEvent,
  webhookSecrets,
  resolveProductId,
  isOwnProduct,
  ACTIVE_EVENTS,
  CANCEL_EVENTS,
  IMMEDIATE_REVOKE_EVENTS,
  verifyPolarSignature,
  candidateKeys,
  pickLookupRow,
  timingSafeEqual,
  signDeleteToken,
  verifyDeleteToken,
  DELETE_TOKEN_TTL_MS,
  verifyUnsubscribeToken,
  buildUnsubscribeUrl,
  marketingFooter,
  unsubscribeHeaders,
  TRIAL_REMINDER_SQL,
  TRIAL_SUBSCRIPTION_SQL,
  PRO_PRICE,
  CONTROLLER_IDENTITY,
  CONTACT_EMAIL,
  type LookupRow,
} from "./logic.js";
import type { EmailContent, TrialRow } from "./logic.js";


interface Env {
  DB: D1Database;
  POLAR_WEBHOOK_SECRET: string;
  // Second Polar organization's webhook signing secret. Set during the move to
  // a dedicated org, when the old org still delivers renewals and
  // cancellations for the grandfathered subscriptions. Unset otherwise.
  POLAR_WEBHOOK_SECRET_2?: string;
  // Polar's sandbox instance, for verifying the checkout -> webhook -> email ->
  // validate chain with a test card against this exact deployed code. Temporary
  // by design: DELETE IT once a verification run is finished, so a sandbox
  // signature can never mint a real license.
  POLAR_WEBHOOK_SECRET_SANDBOX?: string;
  // Extra asc-mcp product ids beyond the two built in, comma-separated. Used to
  // admit the sandbox mirror product during a verification run.
  POLAR_EXTRA_PRODUCT_IDS?: string;
  // Optional: Brevo transactional email. If BREVO_API_KEY is unset, the worker
  // simply skips emailing the key (self-service /key still works).
  BREVO_API_KEY?: string;
  BREVO_SENDER_EMAIL?: string;
  BREVO_SENDER_NAME?: string;
  // Guards POST /admin/provision (manual activation + re-email).
  ADMIN_TOKEN?: string;
  // Guards POST /admin/announce (product announcement to an existing customer).
  ANNOUNCE_TOKEN?: string;
  // Signs the emailed confirmation link for GDPR deletion. Falls back to
  // ADMIN_TOKEN; with neither, /delete refuses instead of deleting unverified.
  DELETE_SECRET?: string;
}

interface ValidateRequest {
  key: string;
}

// Simple in-memory rate limiter, per worker instance. Shared by /key lookups and
// /trial. Not a hard guarantee across instances; the real anti-abuse guarantee
// for trials is the unique index on the Apple-account fingerprint.
const keyLookupAttempts = new Map<string, { count: number; resetAt: number }>();
const KEY_LOOKUP_MAX = 5;
const KEY_LOOKUP_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * A trial request gets a larger allowance than a key lookup. Retrying a trial is
 * a normal thing for an agent to do (the user mistypes an address, the first
 * call raced a restart), and the real guarantee against repeat trials is the
 * unique index on the Apple-account fingerprint, not this counter. Locking
 * someone out of starting a trial for fifteen minutes is a lost customer; five
 * extra rows in a Map is nothing.
 */
const TRIAL_MAX = 10;

/** Returns false when this IP has exhausted its allowance for `scope`. */
function rateLimit(request: Request, scope: string): boolean {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const bucket = `${scope}:${ip}`;
  const max = scope === "trial" ? TRIAL_MAX : KEY_LOOKUP_MAX;
  const now = Date.now();
  const entry = keyLookupAttempts.get(bucket);

  if (entry && now < entry.resetAt) {
    if (entry.count >= max) return false;
    entry.count++;
    return true;
  }
  keyLookupAttempts.set(bucket, { count: 1, resetAt: now + KEY_LOOKUP_WINDOW_MS });
  return true;
}

/**
 * Mailing a key on request is the point, and a stranger can trigger it, so a
 * given address hears from this at most this many times per window. Per instance
 * like the limiter above; it stops a loop filling someone's inbox, nothing more.
 */
const KEY_MAILS_PER_ADDRESS = 3;
const keyMailsByAddress = new Map<string, { count: number; resetAt: number }>();

function mayMailKey(email: string): boolean {
  const now = Date.now();
  const entry = keyMailsByAddress.get(email);
  if (entry && now < entry.resetAt) {
    if (entry.count >= KEY_MAILS_PER_ADDRESS) return false;
    entry.count++;
    return true;
  }
  keyMailsByAddress.set(email, { count: 1, resetAt: now + KEY_LOOKUP_WINDOW_MS });
  return true;
}

export default {
  /**
   * A HEAD is a GET without a body, and uptime checks, link previewers and
   * `curl -I` all send one. The router only matched GET, so a HEAD of /key or
   * /success answered 404 and made a page that plainly exists look broken to
   * anything that checks it that way.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "HEAD") {
      const asGet = await handleRequest(
        new Request(request.url, { method: "GET", headers: request.headers }),
        env,
        ctx,
        true,
      );
      return new Response(null, { status: asGet.status, headers: asGet.headers });
    }
    return handleRequest(request, env, ctx);
  },

  /**
   * The daily trial-reminder run. See `runTrialReminders`.
   *
   * Wired to a cron in wrangler.toml rather than to a queue or a Durable Object
   * alarm because the whole job is one query and a handful of sends, and a cron
   * that misses a tick catches the same rows up on the next one.
   */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runTrialReminders(env, new Date()));
  },
};

/** Minimal shape of the cron event; the full type lives in workers-types. */
interface ScheduledController {
  scheduledTime: number;
  cron: string;
}

/**
 * Write to trial users about their trial, once before it ends and once after.
 *
 * Six trials were minted between August and September 2026 and none converted.
 * The paywall was not the problem: after a trial expires, the price appears in
 * exactly one place, inside a tool call the person has to make first, in an
 * agent transcript they may never scroll back through. This is the only channel
 * that reaches someone who has stopped using the product, which is precisely
 * the moment the decision gets made.
 *
 * Idempotent by column, not by schedule: each send stamps the row, so a double
 * cron fire, a retry, or a redeploy cannot mail anyone twice. A send that fails
 * leaves the stamp unset and is retried on the next run, which is the right way
 * round: a duplicate is worse than a day late.
 */
export async function runTrialReminders(
  env: Env,
  now: Date,
): Promise<{ ending: number; lapsed: number }> {
  // Bounded on both sides so the query stays small as the table grows: nothing
  // older than the lapsed window and nothing further out than the ending one
  // can be due. The bounds are string comparisons on an ISO timestamp, and the
  // table holds two shapes of those: `/trial` writes `2026-09-09T17:53:55.163Z`
  // while anything built by SQLite's own `datetime('now')` writes a space where
  // the T goes. A space sorts below T, so the raw comparison silently drops a
  // space-shaped row out of its own window; `replace` makes both shapes
  // comparable. The final decision is `selectTrialReminders`, which parses
  // dates properly.
  const from = new Date(
    now.getTime() - (LAPSED_EMAIL_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000,
  ).toISOString();
  const to = new Date(
    now.getTime() + (ENDING_EMAIL_WINDOW_HOURS + 1) * 60 * 60 * 1000,
  ).toISOString();

  // The NOT EXISTS is the difference between a reminder and a dunning letter to
  // a customer. A purchase does not change the trial row: Polar's webhook
  // inserts a second row for the same address with source='polar', so the trial
  // row still expires on its own schedule and would otherwise be mailed "your
  // trial has ended, $9 turns it back on" by someone who had already paid it.
  // Matched on lowercased address because the trial endpoint normalises and the
  // Polar payload is taken as it arrives.
  const { results } = await env.DB.prepare(TRIAL_REMINDER_SQL)
    .bind(from, to)
    .all<TrialRow>();

  const due = selectTrialReminders(results ?? [], now);
  const stamp = now.toISOString();
  let ending = 0;
  let lapsed = 0;

  const secret = deleteSecret(env);

  for (const row of due.ending) {
    const unsubscribe = await buildUnsubscribeUrl(secret, row.email!);
    const content = trialEndingEmailContent(row.key, row.expires_at, row.email!, unsubscribe);
    if (!(await sendTransactional(env, row.email!, content, unsubscribeHeaders(unsubscribe)))) continue;
    await env.DB.prepare("UPDATE licenses SET trial_ending_emailed_at = ? WHERE id = ?")
      .bind(stamp, row.id)
      .run();
    ending++;
  }

  for (const row of due.lapsed) {
    const unsubscribe = await buildUnsubscribeUrl(secret, row.email!);
    const content = trialLapsedEmailContent(row.email!, unsubscribe);
    if (!(await sendTransactional(env, row.email!, content, unsubscribeHeaders(unsubscribe)))) continue;
    await env.DB.prepare("UPDATE licenses SET trial_lapsed_emailed_at = ? WHERE id = ?")
      .bind(stamp, row.id)
      .run();
    lapsed++;
  }

  console.log(`trial reminders: ${ending} ending, ${lapsed} lapsed`);
  return { ending, lapsed };
}

/**
 * One Brevo send, given a prepared body. The three existing senders each
 * inlined the same request; this is the one used by anything added since, so a
 * new message cannot ship without the plain-text alternative.
 */
async function sendTransactional(
  env: Env,
  email: string,
  content: EmailContent,
  headers?: Record<string, string>,
): Promise<boolean> {
  if (!env.BREVO_API_KEY) return false;

  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": env.BREVO_API_KEY,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender: {
          name: env.BREVO_SENDER_NAME || "asc-mcp",
          email: env.BREVO_SENDER_EMAIL || "license@brewist.app",
        },
        to: [{ email }],
        // These mails ask for a reply and take "stop" as an opt-out, so a reply
        // has to land in the mailbox the policy names, not at the sender.
        replyTo: { email: CONTACT_EMAIL },
        subject: content.subject,
        htmlContent: content.html,
        textContent: content.text,
        ...(headers ? { headers } : {}),
      }),
    });
    if (!res.ok) {
      console.error("Brevo send failed", res.status);
      return false;
    }
    return true;
  } catch {
    console.error("Brevo send error");
    return false;
  }
}

async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  // A HEAD is routed as its GET, so the counters need telling: nothing renders from one.
  wasHead = false,
): Promise<Response> {
  {
    const url = new URL(request.url);

    // CORS: only allow same-origin for HTML pages, open for /validate (MCP server calls it)
    const origin = request.headers.get("Origin") || "";
    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    // Only /validate and /health need open CORS (called from local MCP server process)
    // HTML pages (/key, /success) are same-origin form submissions - no CORS needed
    //
    // /trial is deliberately NOT here. It is called by a Node process on the
    // user's machine, which has no origin and needs no CORS header at all.
    // Granting the wildcard only enabled one thing: any web page a user visits
    // silently POSTing a trial request in their browser, charged to their IP.
    if (url.pathname === "/validate" || url.pathname === "/health") {
      corsHeaders["Access-Control-Allow-Origin"] = "*";
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // The HTML pages carry an inline icon; a browser opening a JSON endpoint
    // such as /health asks for this instead and logged a 404 for it.
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204, headers: { "cache-control": "public, max-age=604800" } });
    }

    try {
      if (url.pathname === "/health") {
        return json({ ok: true, ts: new Date().toISOString() }, corsHeaders);
      }

      if (url.pathname === "/validate" && request.method === "POST") {
        return await handleValidate(request, env, corsHeaders);
      }

      if (url.pathname === "/webhook/polar" && request.method === "POST") {
        return await handlePolarWebhook(request, env, corsHeaders);
      }

      if (url.pathname === "/trial" && request.method === "POST") {
        return await handleTrial(request, env, corsHeaders);
      }

      if (url.pathname === "/trial/submitted" && request.method === "POST") {
        return await handleTrialSubmitted(request, env, corsHeaders);
      }

      if (url.pathname === "/b") {
        return handleBeacon(request, url, ctx, env, wasHead);
      }

      if (url.pathname === "/go") {
        return handleGo(request, url, ctx, env, wasHead);
      }

      if (url.pathname === "/admin/stats" && request.method === "GET") {
        return await handleAdminStats(request, env, corsHeaders);
      }

      if (url.pathname === "/admin/provision" && request.method === "POST") {
        return await handleAdminProvision(request, env, corsHeaders);
      }

      if (url.pathname === "/admin/announce" && request.method === "POST") {
        return await handleAdminAnnounce(request, env, corsHeaders);
      }

      if (url.pathname === "/success") {
        return handleSuccess(corsHeaders);
      }

      if (url.pathname === "/key" && request.method === "GET") {
        return handleKeyPage(corsHeaders);
      }

      if (url.pathname === "/key" && request.method === "POST") {
        return await handleKeyLookup(request, env, corsHeaders);
      }

      if (url.pathname === "/privacy") {
        return handlePrivacy(corsHeaders);
      }

      if (url.pathname === "/terms") {
        return handleTerms(corsHeaders);
      }

      if (url.pathname === "/delete" && request.method === "POST") {
        return await handleDeleteRequest(request, env, corsHeaders);
      }

      if (url.pathname === "/delete/confirm" && request.method === "GET") {
        return await handleDeleteConfirm(url, env, corsHeaders);
      }

      if (url.pathname === "/delete" && request.method === "GET") {
        return handleDeletePage(corsHeaders);
      }

      if (url.pathname === "/unsubscribe" && (request.method === "GET" || request.method === "POST")) {
        return await handleUnsubscribe(request.method, url, env, corsHeaders);
      }

      // A person who followed a bad link gets a page; a client asking for JSON does not.
      if ((request.headers.get("Accept") ?? "").includes("text/html")) {
        return html(
          '<h1>That page is not here</h1><p>The address may have a typo. <a href="/key">Get your license key</a>, or go to <a href="https://asc-mcp.pages.dev/">asc-mcp</a>.</p>',
          corsHeaders,
          404,
          { title: "Page not found", noindex: true },
        );
      }
      return json({ error: "Not found" }, corsHeaders, 404);
    } catch (err) {
      console.error("Worker error");
      return json({ error: "Internal error" }, corsHeaders, 500);
    }
  }
}

async function handleValidate(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  let body: ValidateRequest;
  try {
    body = (await request.json()) as ValidateRequest;
  } catch {
    // Otherwise this falls to the catch-all as a 500, which reads as "our
    // license server is down" to anyone debugging their setup.
    return json({ valid: false, tier: "free", error: "bad_request" }, headers, 400);
  }

  if (!body?.key || typeof body.key !== "string") {
    return json({ valid: false, tier: "free" }, headers, 400);
  }

  type ValidateRow = {
    tier: string;
    expires_at: string | null;
    active: number;
    source: string | null;
    canceled_at: string | null;
    revoked_at: string | null;
  };

  // `source` and `canceled_at` are post-launch columns. If this build ever reaches production
  // ahead of the migration, selecting it throws "no such column", the outer
  // handler turns that into a 500, and the client treats a 500 as "not valid"
  // and drops to the free tier. That is every paying customer silently losing
  // access because of a deploy ordering mistake. One fallback query is a cheap
  // price for making that impossible.
  let row: ValidateRow | null;
  try {
    row = await env.DB.prepare(
      "SELECT tier, expires_at, active, source, canceled_at, revoked_at FROM licenses WHERE key = ?",
    )
      .bind(body.key)
      .first<ValidateRow>();
  } catch {
    console.error("validate: falling back to pre-migration columns");
    const legacy = await env.DB.prepare(
      "SELECT tier, expires_at, active FROM licenses WHERE key = ?",
    )
      .bind(body.key)
      .first<Omit<ValidateRow, "source" | "canceled_at" | "revoked_at">>();
    row = legacy ? { ...legacy, source: null, canceled_at: null, revoked_at: null } : null;
  }

  if (!row) {
    return json({ valid: false, tier: "free" }, headers);
  }

  const now = new Date();

  // A trial key whose owner has since subscribed is answered as the
  // subscription, before and after the trial's own end. Why, and what stops
  // this being a way onto someone else's subscription: `TRIAL_SUBSCRIPTION_SQL`.
  if (row.source === "trial") {
    try {
      const { results } = await env.DB.prepare(TRIAL_SUBSCRIPTION_SQL)
        .bind(body.key)
        .all<LookupRow>();
      const paid = pickLookupRow(results ?? [], now);
      if (paid && paid.source !== "trial") {
        const paidVerdict = isLicenseUsable(paid, now);
        return json(
          {
            valid: true,
            tier: paid.tier,
            expires: paid.expires_at,
            ...(paidVerdict.grace ? { grace: true } : {}),
          },
          headers,
        );
      }
    } catch (err) {
      // Never worse than before this existed: the trial row's own verdict.
      console.error("validate: trial-to-subscription lookup failed", err);
    }
  }

  const verdict = isLicenseUsable(row, now);
  if (!verdict.usable) {
    return json({ valid: false, tier: "free", reason: verdict.reason }, headers);
  }

  return json(
    {
      valid: true,
      tier: row.tier,
      expires: row.expires_at,
      ...(row.source === "trial" ? { trial: true } : {}),
      ...(verdict.grace ? { grace: true } : {}),
    },
    headers,
  );
}







/** Sandbox or future product ids, comma-separated. Empty in a normal prod run. */
function extraProductIds(env: Env): string[] {
  return (env.POLAR_EXTRA_PRODUCT_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function handlePolarWebhook(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  const rawBody = await request.text();

  const verified = await verifyPolarSignature(
    request.headers,
    rawBody,
    webhookSecrets(env),
  );
  if (!verified) {
    return json({ error: "Invalid signature" }, headers, 401);
  }

  const event = JSON.parse(rawBody) as {
    type: string;
    data: {
      id: string;
      status?: string;
      current_period_end?: string;
      customer?: { email?: string };
    };
  };

  console.log("polar webhook", event.type, "status:", event.data?.status);

  if (!isOwnProduct(event.data as unknown as Record<string, unknown>, extraProductIds(env))) {
    console.log("ignoring event for another product in this organization");
    return json({ ok: true, note: "not an asc-mcp product" }, headers);
  }

  if (ACTIVE_EVENTS.has(event.type)) {
    const sub = event.data;
    // Lowercased like /trial and /key store and search it. Kept as typed, a
    // subscriber who checked out as "Alice@..." was invisible to both: /key
    // said they had no license, and /trial handed them a fresh trial instead of
    // their paid key.
    const email = (sub.customer?.email || "").trim().toLowerCase();
    const expiresAt = sub.current_period_end || null;
    // active=1 unless Polar reports a genuinely dead status. Earlier this
    // required status to be exactly "active"/"trialing", which left real
    // paying customers at active=0 (e.g. status "incomplete" while payment
    // settled), silently suppressing the license email too.
    const active = shouldBeActive(sub.status, expiresAt, new Date());
    const licenseKey = generateLicenseKey();

    // An explicit reinstatement clears the "renewal is off" mark; nothing else
    // does, so a stray `updated` cannot quietly restore the grace window on a
    // subscription the customer has already cancelled.
    const reinstates =
      event.type === "subscription.uncanceled" || event.type === "subscription.resumed";

    // `WHERE revoked_at IS NULL` is the whole P0 fix. Polar retries deliveries
    // and does not guarantee ordering, so a `subscription.updated` carrying the
    // pre-cancellation status ("active", period end in the future) could arrive
    // after `subscription.revoked` and overwrite active=0 back to 1: someone
    // whose access had been revoked got a working key again. Revocation is
    // recorded on the row and is terminal for that subscription id. A customer
    // who genuinely comes back gets a new Polar subscription, so a new row and a
    // new key; reviving a revoked id is a support action, not an automatic one.
    await env.DB.prepare(
      `INSERT INTO licenses (key, tier, email, polar_subscription_id, expires_at, active, created_at)
       VALUES (?, 'pro', ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(polar_subscription_id) DO UPDATE SET
         email = excluded.email,
         expires_at = excluded.expires_at,
         active = excluded.active,
         canceled_at = CASE WHEN ? = 1 THEN NULL ELSE canceled_at END
       WHERE revoked_at IS NULL`,
    )
      .bind(licenseKey, email, sub.id, expiresAt, active, reinstates ? 1 : 0)
      .run();

    // Email the key once, the first time the row is active. The key_emailed
    // flag makes this idempotent across created/active/updated retries.
    if (active && email) {
      const row = await env.DB.prepare(
        "SELECT key, key_emailed FROM licenses WHERE polar_subscription_id = ?",
      )
        .bind(sub.id)
        .first<{ key: string; key_emailed: number }>();

      if (row && !row.key_emailed) {
        const sent = await sendLicenseEmail(env, email, row.key);
        if (sent) {
          await env.DB.prepare(
            "UPDATE licenses SET key_emailed = 1 WHERE polar_subscription_id = ?",
          )
            .bind(sub.id)
            .run();
        }
      }
    }

    // Don't leak the license key in the response
    return json({ ok: true }, headers);
  }

  if (CANCEL_EVENTS.has(event.type)) {
    if (IMMEDIATE_REVOKE_EVENTS.has(event.type)) {
      // Stamp the revocation as well as switching the row off. The timestamp is
      // what makes it stick against a later replay of an active-type event.
      await env.DB.prepare(
        `UPDATE licenses
            SET active = 0,
                revoked_at = COALESCE(revoked_at, datetime('now'))
          WHERE polar_subscription_id = ?`,
      )
        .bind(event.data.id)
        .run();
      // Polar does not guarantee order. A revoke that beats its own create used to
      // update nothing, and the create then made a live row and mailed a key. This
      // row holds the revocation for it to meet: key_emailed so it is never mailed,
      // and the key is one nobody has ever seen.
      await env.DB.prepare(
        `INSERT INTO licenses (key, tier, email, polar_subscription_id, active, key_emailed, revoked_at, created_at)
         VALUES (?, 'pro', ?, ?, 0, 1, datetime('now'), datetime('now'))
         ON CONFLICT(polar_subscription_id) DO NOTHING`,
      )
        .bind(generateLicenseKey(), (event.data.customer?.email || "").trim().toLowerCase(), event.data.id)
        .run();
      return json({ ok: true }, headers);
    }

    // Scheduled cancellation: leave the license usable and let the paid period
    // run out. Refresh the expiry if Polar sent one, so it ends exactly when
    // the customer's paid time does.
    //
    // canceled_at is also stamped, which switches off the late-renewal grace
    // window for this row (see isLicenseUsable). Grace exists for a renewal
    // webhook that is late; once renewal is off there is no renewal coming, and
    // handing every cancelling customer four extra free days was pure leakage.
    const endsAt = event.data.current_period_end || null;
    await env.DB.prepare(
      `UPDATE licenses
          SET canceled_at = COALESCE(canceled_at, datetime('now')),
              expires_at = COALESCE(?, expires_at)
        WHERE polar_subscription_id = ?`,
    )
      .bind(endsAt, event.data.id)
      .run();

    return json({ ok: true, note: "cancellation scheduled, access kept until period end" }, headers);
  }

  return json({ ok: true }, headers);
}

/**
 * Bump a daily aggregate counter. Stores a day bucket, a kind and a tool name,
 * and nothing else: no IP, no user agent, no identifier. Failures are swallowed
 * because a analytics write must never be able to break a buy link.
 */
async function recordIntent(env: Env, kind: string, tool: string): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  try {
    await env.DB.prepare(
      `INSERT INTO intent_events (day, kind, tool, count) VALUES (?, ?, ?, 1)
       ON CONFLICT(day, kind, tool) DO UPDATE SET count = count + 1`,
    )
      .bind(day, kind, tool)
      .run();
  } catch {
    console.error("intent write failed");
  }
}

/**
 * The site's page-view counter. Same shape as the buy-link counter and the same
 * discipline: a day, a page name, a number, and nothing else. No cookie, no
 * identifier, no IP, no stored user agent, nothing that distinguishes one
 * visitor from another or one visit from the next.
 *
 * It exists because every funnel number this product has is a numerator. Nine
 * trials and zero conversions says nothing until it is known whether nine
 * people arrived or nine hundred.
 *
 * Automated hits are separated by the same classifier the buy link uses, since
 * a crawler renders and runs scripts now and would otherwise be counted as a
 * reader.
 */
function handleBeacon(
  request: Request,
  url: URL,
  ctx: ExecutionContext,
  env: Env,
  wasHead = false,
): Response {
  const page = beaconPage(url.searchParams.get("p"));
  const visit = classifyGoVisit(
    request.headers.get("User-Agent"),
    [
      request.headers.get("Sec-Purpose"),
      request.headers.get("Purpose"),
      request.headers.get("X-Moz"),
      request.headers.get("X-Purpose"),
    ],
    wasHead ? "HEAD" : request.method,
  );

  ctx.waitUntil(recordIntent(env, visit.automated ? "page_view_bot" : "page_view", page));

  // 204 with no body: the page has nothing to do with the answer, and an empty
  // response cannot be cached into a false count.
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * Counted redirect to checkout, and the stronger of the two demand signals we
 * collect: this one comes from a link a person deliberately opened, while the
 * page counter above fires on its own. Neither is a beacon inside the MCP
 * process, which still reports nothing. See the privacy note in PRD-0001.
 *
 * The redirect target is the CHECKOUT_URL constant with validated parameters
 * appended, so no input reaches the Location header.
 */
function handleGo(
  request: Request,
  url: URL,
  ctx: ExecutionContext,
  env: Env,
  wasHead = false,
): Response {
  const raw = url.searchParams.get("tool");
  const tool = isValidToolName(raw) ? raw : "unknown";

  // Crawlers and mail-gateway link scanners follow this link constantly, and
  // every one of them used to be counted as buy intent and to open a Polar
  // checkout session. They are recorded under their own kind instead, so the
  // real number stays readable and the noise stays visible. See
  // classifyGoVisit for why the redirect is withheld from fewer of them than
  // the count is.
  const visit = classifyGoVisit(
    request.headers.get("User-Agent"),
    [
      request.headers.get("Sec-Purpose"),
      request.headers.get("Purpose"),
      request.headers.get("X-Moz"),
      request.headers.get("X-Purpose"),
    ],
    wasHead ? "HEAD" : request.method,
  );

  // A mail gateway that follows links with the tool name scrambled is a machine
  // whatever its user agent says, and it should not open a checkout session.
  if (isScrambledTag(tool)) {
    ctx.waitUntil(recordIntent(env, "checkout_click_bot", tool));
    return new Response(null, { status: 204 });
  }

  // An optional prefill, used only to fill the checkout's email field. The
  // redirect target is still the constant checkout link, so this cannot send
  // anyone anywhere else; a malformed value is dropped rather than passed on.
  // It exists so the license emails can link through this counted redirect
  // without making a customer retype the address we already have.
  const rawEmail = url.searchParams.get("email");
  const email = isValidEmail(rawEmail ?? undefined) ? (rawEmail as string) : undefined;

  // Counting must not add latency to, or be able to fail, the path to payment.
  ctx.waitUntil(
    recordIntent(env, visit.automated ? "checkout_click_bot" : "checkout_click", tool),
  );

  if (!visit.redirect) {
    // 204 rather than an error: this is a correct response to a machine, and
    // nothing about it should look broken to a monitor that happens to be
    // watching the link.
    return new Response(null, { status: 204 });
  }

  return Response.redirect(
    buildCheckoutUrl(tool === "unknown" ? undefined : tool, email),
    302,
  );
}

interface TrialRequest {
  fingerprint?: string;
  email?: string;
  tool?: string;
}

/**
 * The single refusal, used for every reason a trial cannot start.
 *
 * Branching the message told an unauthenticated caller whether a given email
 * belonged to a paying subscriber, which with a handful of customers is a
 * meaningful disclosure. One message covers all of it and still tells a real
 * user the two things they can do.
 */
function trialRefused(email: string) {
  return {
    error: "trial_unavailable",
    message:
      `No new trial is available for ${email}. If you already have Pro, get your key at ` +
      "https://asc-mcp-license.remewdy.workers.dev/key , using the address you checked out with " +
      "if that is a different one. If your trial has ended, Pro is " + PRO_PRICE + ".",
    checkout_url: buildCheckoutUrl("trial_unavailable", email),
  };
}

/**
 * Ceiling on trials created in one UTC day.
 *
 * Every trial sends mail through Brevo, whose free tier is 300 a day, and the
 * per-IP limiter lives in one isolate's memory so it does not bind across
 * Cloudflare PoPs. Without a hard cap, a distributed script could exhaust the
 * mail quota, which would take down the license emails paying customers depend
 * on and put the sender domain's reputation at risk. Well above any plausible
 * real day: 30 trials a day would be a very good problem.
 */
const TRIALS_PER_DAY_MAX = 60;

async function trialsCreatedToday(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM licenses WHERE source = 'trial' AND created_at >= datetime('now','start of day')",
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * A trial key has just submitted a version to App Review: the trial's one free
 * release is under way, so it now ends `TRIAL_AFTER_SUBMIT_DAYS` from here, or
 * at its existing expiry if that is sooner. Called by the MCP server after a
 * successful `submit_for_review` on a trial key.
 *
 * Only the first call moves the date: `trial_submitted_at` is set once, so a
 * resubmission after a rejection keeps the window the first one opened. A key
 * that is not an active trial is answered `{ ok: false }` with 200, because the
 * caller has nothing to do about it and the submission itself already worked.
 * The key is the secret here, as on /validate, so there is no further check.
 */
async function handleTrialSubmitted(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  let body: { key?: unknown };
  try {
    body = (await request.json()) as { key?: unknown };
  } catch {
    return json({ ok: false, error: "bad_request" }, headers, 400);
  }
  if (typeof body?.key !== "string" || body.key.length > 200) {
    return json({ ok: false, error: "bad_request" }, headers, 400);
  }

  const now = new Date();
  let row: { expires_at: string | null; active: number; source: string; email: string | null; trial_submitted_at: string | null } | null;
  try {
    row = await env.DB.prepare(
      "SELECT expires_at, active, source, email, trial_submitted_at FROM licenses WHERE key = ?",
    )
      .bind(body.key)
      .first();
  } catch {
    // Column not migrated yet: the trial keeps its existing end, which is the
    // pre-1.15 behaviour, and nothing breaks for the caller.
    console.error("trial/submitted: trial_submitted_at column missing");
    return json({ ok: false, error: "unavailable" }, headers);
  }

  if (!row || row.source !== "trial" || !isLicenseUsable(row, now).usable) {
    return json({ ok: false, error: "not_trial" }, headers);
  }

  let expires = row.expires_at;
  if (!row.trial_submitted_at) {
    expires = trialExpiryAfterSubmit(row.expires_at, now);
    await env.DB.prepare(
      "UPDATE licenses SET expires_at = ?, trial_submitted_at = ? WHERE key = ? AND trial_submitted_at IS NULL",
    )
      .bind(expires, now.toISOString(), body.key)
      .run();
    await recordIntent(env, "trial_submitted", "submit_for_review");
  }

  return json(
    {
      ok: true,
      expires,
      days_remaining: daysRemaining(expires, now),
      checkout_url: buildCheckoutUrl("trial_submitted", row.email ?? undefined),
    },
    headers,
  );
}

/**
 * Mint a one-release Pro trial, no card, called by the MCP server on the user's
 * machine when they ask their agent to start a trial.
 *
 * The abuse anchor is `fingerprint`: a salted SHA-256 of the user's App Store
 * Connect Issuer ID, hashed on their machine. Getting a second one means paying
 * Apple for a second developer account, which is a $99/year answer to a $9/month
 * question. The email is recorded but not an anchor: see the note below on why
 * it is deliberately not unique.
 *
 * Uniqueness is enforced by a partial unique index on the fingerprint rather
 * than by a check-then-insert, because D1 gives no transaction across
 * statements and two concurrent calls would otherwise both pass the check and
 * both insert.
 *
 * The email is NOT unique, and that is deliberate. It reads as a second anchor
 * and used to be described as one here, but the index was never created and
 * adding it now would refuse the honest case it would catch: one person with
 * two Apple developer accounts, who is entitled to evaluate on both. The abuse
 * it would prevent already costs $99 a year per extra trial, which is a poor
 * trade against a $9 subscription. Verified against the live database on
 * 2026-08-31: `idx_licenses_trial_fp` is the only unique index on trials.
 */
async function handleTrial(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  let body: TrialRequest;
  try {
    body = (await request.json()) as TrialRequest;
  } catch {
    return json({ error: "bad_request", message: "Body must be JSON." }, headers, 400);
  }

  if (!isValidFingerprint(body.fingerprint)) {
    return json(
      { error: "bad_request", message: "fingerprint must be a 64-character SHA-256 hex digest." },
      headers,
      400,
    );
  }
  if (!isValidEmail(body.email)) {
    return json(
      { error: "bad_request", message: "A valid email is required so we can send you the key." },
      headers,
      400,
    );
  }
  // Rate limiting sits AFTER validation on purpose. Charging the budget for
  // malformed input meant an agent that sent a bad address twice could lock its
  // user out of starting a trial for fifteen minutes, which is the opposite of
  // what this endpoint is for. Only well-formed requests, the ones that reach
  // the database, count against it.
  if (!rateLimit(request, "trial")) {
    return json(
      { error: "rate_limited", message: "Too many trial requests. Wait 15 minutes and try again." },
      headers,
      429,
    );
  }

  const fingerprint = body.fingerprint;
  const email = body.email.trim().toLowerCase();
  const tool = isValidToolName(body.tool) ? body.tool : null;
  const now = new Date();

  // Paying customers are checked FIRST, before the trial lookup.
  //
  // Someone who converts mid-trial holds both rows. If the fingerprint branch
  // ran first it would keep handing back the trial key, that key is what ends up
  // in their config, and the day the trial expires a paying subscriber loses
  // access with a message telling them to buy the thing they already bought.
  //
  // Every candidate row, newest first, and the pick made by the same helper
  // /key uses.
  //
  // `.first()` on an unordered query used to decide this. A customer who
  // cancelled and later resubscribed holds two rows, both with active = 1
  // (cancellation sets canceled_at and leaves active alone on purpose, so the
  // period they paid for is not cut short), and the unordered read handed back
  // whichever SQLite surfaced first, normally the oldest. That is the dead one:
  // it validates as `canceled` and the person who has just paid again is told
  // their key is not valid.
  const paidRows = await env.DB.prepare(
    "SELECT key, tier, active, expires_at, source, canceled_at, revoked_at, claim_fingerprint " +
      "FROM licenses WHERE email = ? AND source = 'polar' ORDER BY created_at DESC, id DESC",
  )
    .bind(email)
    .all<LookupRow & { claim_fingerprint: string | null }>();

  const paid = pickLookupRow(paidRows.results ?? [], now) as
    | (LookupRow & { claim_fingerprint: string | null })
    | null;

  if (paid) {
    // They subscribed, so hand back the subscription key. Two different people
    // need this and only one of them used to get it.
    //
    // Someone who converted mid-trial has a trial key sitting in their config
    // that keeps working until day 8 and then breaks, telling a paying customer
    // to buy what they already bought.
    //
    // And someone who subscribed without ever trialling, or who is setting up a
    // second machine, has no key in their config at all. `requirePro` tells them
    // in as many words to "call asc_start_trial with the same email and it will
    // fetch your paid key". That is the promise this endpoint exists to keep.
    //
    // This used to require a trial row carrying this machine's fingerprint,
    // which meant it only ever worked for the converted-mid-trial case. Every
    // subscriber who bought without trialling was refused, and the refusal reads
    // as "no new trial is available for you", which is precisely the wrong thing
    // to tell someone who is paying. All five active subscriptions on the live
    // table have a null trial_fingerprint, so it was failing for every one of
    // them, and it was found by a paying customer (me) running the documented
    // flow on a new install.
    //
    // The key goes to the address on the subscription, which is what proves the
    // caller is its owner. Until 31 October 2026 the first machine to ask got it
    // inline, on the reasoning that later machines were the risk. That read out
    // every subscriber who had never used this path to anyone holding their email
    // address, with one curl, and pinned their claim to the stranger's machine. A
    // fingerprint recorded before then is still honoured: it was that owner's.
    if (paid.claim_fingerprint === fingerprint) {
      return json(
        {
          ok: true,
          key: paid.key,
          expires: paid.expires_at,
          days_remaining: daysRemaining(paid.expires_at, now),
          already_started: true,
          subscription: true,
        },
        headers,
      );
    }

    const allowed = mayMailKey(email);
    const mailed = !allowed || (await sendLicenseEmail(env, email, paid.key));
    return json(
      {
        ok: false,
        subscription: true,
        message: !allowed
          ? `This address has a subscription, so its key is sent by email and not returned here. ` +
            `It was already emailed to ${email} in the last few minutes. Paste it in as ASC_LICENSE_KEY, or into the extension's License key field, then restart your agent.`
          : mailed
          ? `This address has a subscription, so its key is sent by email and not returned here. ` +
            `It has been emailed to ${email}. Paste it in as ASC_LICENSE_KEY, or into the extension's License key field, then restart your agent.`
          : `This address has a subscription, so its key is sent by email and not returned here, ` +
            "and the email could not be sent just now. Try again in a few minutes, or write to povkonop@gmail.com.",
      },
      headers,
    );
  }

  // Repeat call for a trial we already minted: hand back the same key. Asking an
  // agent to "start my trial" twice is normal and must not fail or double-mint.
  const existing = await env.DB.prepare(
    "SELECT key, expires_at, active FROM licenses WHERE trial_fingerprint = ?",
  )
    .bind(fingerprint)
    .first<{ key: string; expires_at: string | null; active: number }>();

  if (existing) {
    const verdict = isLicenseUsable({ ...existing, source: "trial" }, now);
    if (verdict.usable) {
      return json(
        {
          ok: true,
          key: existing.key,
          expires: existing.expires_at,
          days_remaining: daysRemaining(existing.expires_at, now),
          already_started: true,
        },
        headers,
      );
    }
    return json(trialRefused(email), headers, 409);
  }

  // A subscription that has ended is not a new customer, and the gate tells them
  // so. Only a paid row counts: an earlier trial on this address must not, for the
  // reasons above, and nobody can fake a paid row by typing a stranger's address.
  const lapsed = await env.DB.prepare("SELECT id FROM licenses WHERE email = ? AND source = 'polar' LIMIT 1").bind(email).first<{ id: number }>();
  if (lapsed) return json(trialRefused(email), headers, 409);

  // Checked only on the path that actually creates a row, so a legitimate
  // repeat caller is never turned away by someone else's abuse.
  if ((await trialsCreatedToday(env)) >= TRIALS_PER_DAY_MAX) {
    console.error("daily trial cap reached");
    return json(
      {
        error: "capacity",
        message:
          "Trials are temporarily unavailable. Email povkonop@gmail.com and you will get one manually, same day.",
        checkout_url: buildCheckoutUrl("trial_capacity", email),
      },
      headers,
      503,
    );
  }

  const key = generateLicenseKey();
  const expiresAt = trialExpiry(now);

  // OR IGNORE, not ON CONFLICT: two calls can race past the checks above, and the
  // partial unique index on the fingerprint is what settles it.
  await env.DB.prepare(
    `INSERT OR IGNORE INTO licenses
       (key, tier, email, expires_at, active, source, trial_fingerprint, trigger_tool, created_at)
     VALUES (?, 'pro', ?, ?, 1, 'trial', ?, ?, datetime('now'))`,
  )
    .bind(key, email, expiresAt, fingerprint, tool)
    .run();

  const minted = await env.DB.prepare(
    "SELECT key, expires_at, key_emailed FROM licenses WHERE trial_fingerprint = ?",
  )
    .bind(fingerprint)
    .first<{ key: string; expires_at: string | null; key_emailed: number }>();

  if (!minted) {
    // Uniqueness is on the fingerprint, which we already checked, so reaching
    // here means the insert lost to something else entirely (a key collision,
    // a write failure). Do not claim the trial was used.
    console.error("trial insert produced no row");
    return json(
      {
        error: "mint_failed",
        message: "Could not create the trial just now. Try again in a moment.",
      },
      headers,
      503,
    );
  }

  await recordIntent(env, "trial_started", tool || "direct");

  // Guarded on key_emailed, like the paid path. Two agents calling
  // asc_start_trial at once both won the read after INSERT OR IGNORE and both
  // mailed the same key, which reads as a duplicate-send bug to the recipient
  // and burns two sends out of a capped daily quota.
  const sent = minted.key_emailed
    ? false
    : await sendTrialEmail(env, email, minted.key, minted.expires_at);
  if (sent) {
    await env.DB.prepare(
      "UPDATE licenses SET key_emailed = 1 WHERE trial_fingerprint = ?",
    )
      .bind(fingerprint)
      .run();
  }

  return json(
    {
      ok: true,
      key: minted.key,
      expires: minted.expires_at,
      days_remaining: daysRemaining(minted.expires_at, now),
      already_started: false,
      checkout_url: buildCheckoutUrl("trial", email),
    },
    headers,
  );
}

/**
 * Read side of the only question this instrumentation exists to answer: which
 * locked tools make people reach for their card, and does the trial convert.
 */
async function handleAdminStats(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  const auth = request.headers.get("x-admin-secret") || "";
  if (!env.ADMIN_TOKEN || !timingSafeEqual(auth, env.ADMIN_TOKEN)) {
    return json({ error: "Unauthorized" }, headers, 401);
  }

  const intent = await env.DB.prepare(
    `SELECT kind, tool, SUM(count) AS total FROM intent_events
     GROUP BY kind, tool ORDER BY total DESC`,
  ).all<{ kind: string; tool: string; total: number }>();

  const trials = await env.DB.prepare(
    `SELECT
       COUNT(*) AS issued,
       SUM(CASE WHEN active = 1 AND expires_at > datetime('now') THEN 1 ELSE 0 END) AS live,
       SUM(CASE WHEN expires_at <= datetime('now') THEN 1 ELSE 0 END) AS ended
     FROM licenses WHERE source = 'trial'`,
  ).first<{ issued: number; live: number; ended: number }>();

  const paid = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active
     FROM licenses WHERE source = 'polar'`,
  ).first<{ total: number; active: number }>();

  // A conversion is an email that holds both a trial row and a paid row.
  const converted = await env.DB.prepare(
    `SELECT COUNT(DISTINCT t.email) AS n FROM licenses t
     JOIN licenses p ON p.email = t.email AND p.source = 'polar'
     WHERE t.source = 'trial'`,
  ).first<{ n: number }>();

  return json(
    {
      intent: intent.results ?? [],
      trials: { ...trials, converted: converted?.n ?? 0 },
      paid,
    },
    headers,
  );
}

/**
 * Manual provisioning / re-email for an existing subscription, guarded by the
 * Polar webhook secret. Used to recover customers whose webhook landed before
 * the activation logic was correct. Activates the row and emails the key once.
 */
async function handleAdminProvision(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  const auth = request.headers.get("x-admin-secret") || "";
  if (!env.ADMIN_TOKEN || !timingSafeEqual(auth, env.ADMIN_TOKEN)) {
    return json({ error: "Unauthorized" }, headers, 401);
  }

  const body = (await request.json()) as { subscription_id?: string };
  if (!body.subscription_id) {
    return json({ error: "subscription_id required" }, headers, 400);
  }

  const row = await env.DB.prepare(
    "SELECT key, email, key_emailed FROM licenses WHERE polar_subscription_id = ?",
  )
    .bind(body.subscription_id)
    .first<{ key: string; email: string | null; key_emailed: number }>();

  if (!row) {
    return json({ error: "Not found" }, headers, 404);
  }

  await env.DB.prepare(
    "UPDATE licenses SET active = 1 WHERE polar_subscription_id = ?",
  )
    .bind(body.subscription_id)
    .run();

  let emailed = Boolean(row.key_emailed);
  if (!emailed && row.email) {
    const sent = await sendLicenseEmail(env, row.email, row.key);
    if (sent) {
      await env.DB.prepare(
        "UPDATE licenses SET key_emailed = 1 WHERE polar_subscription_id = ?",
      )
        .bind(body.subscription_id)
        .run();
      emailed = true;
    }
  }

  return json({ ok: true, active: 1, emailed, email: row.email }, headers);
}

/**
 * Send a product announcement to one existing customer, guarded by
 * ANNOUNCE_TOKEN. The recipient must already exist in the licenses table, so
 * this can never be used to mail an arbitrary address.
 */
async function handleAdminAnnounce(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  const auth = request.headers.get("x-announce-token") || "";
  if (!env.ANNOUNCE_TOKEN || !timingSafeEqual(auth, env.ANNOUNCE_TOKEN)) {
    return json({ error: "Unauthorized" }, headers, 401);
  }

  const body = (await request.json()) as {
    email?: string;
    subject?: string;
    html?: string;
  };

  if (!body.email || !body.subject || !body.html) {
    return json({ error: "email, subject and html required" }, headers, 400);
  }

  const row = await env.DB.prepare("SELECT id FROM licenses WHERE email = ?")
    .bind(body.email)
    .first<{ id: number }>();

  if (!row) {
    return json({ error: "Not a known customer" }, headers, 404);
  }

  const optedOut = await env.DB.prepare(
    "SELECT 1 AS hit FROM licenses WHERE lower(email) = lower(?) AND marketing_opt_out_at IS NOT NULL LIMIT 1",
  )
    .bind(body.email)
    .first<{ hit: number }>();
  if (optedOut) {
    return json({ error: "Recipient has opted out of product email" }, headers, 409);
  }

  if (!env.BREVO_API_KEY) {
    return json({ error: "Email not configured" }, headers, 503);
  }

  // Appended here, not left to whoever writes the announcement: the policy
  // promises the sender, the reason and the opt-out on every product mail.
  const unsubscribe = await buildUnsubscribeUrl(deleteSecret(env), body.email);
  const footer = marketingFooter(
    "You are getting this because you have an asc-mcp license or trial.",
    unsubscribe,
  );

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": env.BREVO_API_KEY,
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      sender: {
        name: env.BREVO_SENDER_NAME || "asc-mcp",
        email: env.BREVO_SENDER_EMAIL || "license@brewist.app",
      },
      to: [{ email: body.email }],
      replyTo: { email: CONTACT_EMAIL },
      subject: body.subject,
      htmlContent: body.html + footer.html,
      headers: unsubscribeHeaders(unsubscribe),
    }),
  });

  if (!res.ok) {
    return json({ error: "Send failed", status: res.status }, headers, 502);
  }

  return json({ ok: true, sent_to: body.email }, headers);
}

/**
 * Email a buyer their license key via Brevo's transactional API.
 * Returns true on success. No-ops (returns false) if BREVO_API_KEY is unset,
 * so the worker is safe to deploy before email is configured.
 */
async function sendLicenseEmail(
  env: Env,
  email: string,
  key: string,
): Promise<boolean> {
  if (!env.BREVO_API_KEY) return false;

  const senderEmail = env.BREVO_SENDER_EMAIL || "license@brewist.app";
  const senderName = env.BREVO_SENDER_NAME || "asc-mcp";
  const content = licenseEmailContent(key);

  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": env.BREVO_API_KEY,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email }],
        subject: content.subject,
        htmlContent: content.html,
        textContent: content.text,
      }),
    });
    if (!res.ok) {
      console.error("Brevo send failed", res.status);
      return false;
    }
    return true;
  } catch {
    console.error("Brevo send error");
    return false;
  }
}

/**
 * The trial key, by email. Sent even though the agent already printed the key,
 * because the address is the only channel we have to a free user: without it a
 * trial that expires while someone is busy is simply lost.
 */
async function sendTrialEmail(
  env: Env,
  email: string,
  key: string,
  expires: string | null,
): Promise<boolean> {
  if (!env.BREVO_API_KEY) return false;

  const content = trialEmailContent(
    key,
    expires,
    email,
    await buildUnsubscribeUrl(deleteSecret(env), email),
  );

  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": env.BREVO_API_KEY,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender: {
          name: env.BREVO_SENDER_NAME || "asc-mcp",
          email: env.BREVO_SENDER_EMAIL || "license@brewist.app",
        },
        to: [{ email }],
        // "Reply stop" is offered in this mail, so a reply has to reach a person.
        replyTo: { email: CONTACT_EMAIL },
        subject: content.subject,
        htmlContent: content.html,
        // A plain-text alternative, because an HTML-only message scores worse
        // with spam filters and this one carries a license key.
        textContent: content.text,
      }),
    });
    if (!res.ok) {
      console.error("Brevo trial send failed", res.status);
      return false;
    }
    return true;
  } catch {
    console.error("Brevo trial send error");
    return false;
  }
}



function generateLicenseKey(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const segments = 4;
  const segLen = 5;
  const parts: string[] = [];
  const bytes = new Uint8Array(segments * segLen);
  crypto.getRandomValues(bytes);

  for (let s = 0; s < segments; s++) {
    let part = "";
    for (let i = 0; i < segLen; i++) {
      part += chars[bytes[s * segLen + i] % chars.length];
    }
    parts.push(part);
  }
  return `ASC-${parts.join("-")}`;
}

const EMAIL_FIELD = (label: string, button: string) => `
    <form method="POST" action="/key">
      <label for="email">${label}</label>
      <input id="email" type="email" name="email" placeholder="you@example.com" required autocomplete="email"
        style="min-height:44px;padding:10px;font-size:16px;width:min(300px,100%);border:1px solid #232a33;border-radius:8px;background:#161b22;color:#e7ecf2">
      <button type="submit"
        style="margin-top:8px">
        ${button}
      </button>
    </form>`;

/**
 * Where Polar sends someone the moment they pay. It is the first thing they see
 * after trusting an unknown developer with $9 and, shortly, an Apple signing
 * key, so it says what happens next and who to contact rather than presenting a
 * bare form.
 */
function handleSuccess(headers: Record<string, string>): Response {
  return html(`
    <h1>Subscription confirmed</h1>
    <p>Your key is being emailed to the address you checked out with. It usually takes a few seconds, so look in spam if it is not there. Nothing yet? Send it again:</p>
    ${EMAIL_FIELD("The email you used at checkout", "Email me my key")}

    <h2>Once you have it</h2>
    <p>On Claude for macOS or Windows there is no config file to edit: <a href="https://github.com/pofky/asc-mcp/releases/latest">download the .mcpb bundle</a>, open it, and paste the key into the extension's own License key field.</p>
    <p>Every other client: put the key in your MCP config as <code>ASC_LICENSE_KEY</code> and restart your agent, or run <code>npx @pofky/asc-mcp init --write</code> and it will do it for you. The mail has a complete config block to paste.</p>

    <p class="muted">Nothing showing after a minute? That is on us, not you. Email <a href="mailto:povkonop@gmail.com?subject=ASC%20MCP%20Pro%20license">povkonop@gmail.com</a> with the address you checked out with and you will get a key back the same day.</p>
  `, headers, 200, { title: "Subscription confirmed", noindex: true });
}

function handleKeyPage(headers: Record<string, string>): Response {
  return html(`
    <h1>Retrieve your license key</h1>
    <p>Enter the email you subscribed with, or the one you started a trial with, and we will send the key there.</p>
    ${EMAIL_FIELD("Your email address", "Email me my key")}
  `, headers, 200, { title: "Retrieve your license key", noindex: true });
}


async function handleKeyLookup(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  if (!rateLimit(request, "key")) {
    return html(
      "<h1>Too many attempts</h1><p>Please wait 15 minutes before trying again.</p>",
      headers,
      429,
    );
  }

  // `formData()` throws on a JSON body, which fell through to the catch-all and
  // returned 500 "Internal error". The browser form is unaffected, but anything
  // watching error rates reads it as the license server being down.
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return html(
      "<h1>Bad request</h1><p>This endpoint takes the form on <a href='/key'>/key</a>.</p>",
      headers,
      400,
    );
  }
  // Normalised the same way /trial and the webhook path store it. SQLite
  // compares TEXT case-sensitively, so "Alice@Example.com" typed into this form
  // found nothing for a row Polar had stored as "alice@example.com", and the
  // page told a paying customer they had no license.
  const email = String(formData.get("email") ?? "").trim().toLowerCase();

  if (!email) {
    return html("<h1>Email required</h1><p><a href='/key'>Try again</a></p>", headers, 400);
  }

  const candidates = await env.DB.prepare(
    // Deliberately not filtered on `active = 1`. A subscription whose renewal
    // webhook is late is written inactive, and this page is exactly where that
    // customer looks for their key. `pickLookupRow` applies `isLicenseUsable`,
    // which is the single place that decides what counts, grace included.
    "SELECT key, tier, active, expires_at, source, canceled_at, revoked_at FROM licenses " +
      "WHERE email = ? ORDER BY created_at DESC",
  )
    .bind(email)
    .all<LookupRow>();

  const row = pickLookupRow(candidates.results ?? [], new Date());

  // One answer whether or not this address has a license, and never the key on
  // the page: this form used to print any subscriber's key to anyone who typed
  // their address. The mail is the proof of owning it.
  if (row && mayMailKey(email) && !(await sendLicenseEmail(env, email, row.key))) {
    console.error("key lookup: the license mail could not be sent");
    return html(`
      <h1>The email could not be sent</h1>
      <p>Try again in a few minutes. Still stuck? Write to <a href="mailto:povkonop@gmail.com?subject=ASC%20MCP%20Pro%20license">povkonop@gmail.com</a> from the address you subscribed with.</p>
    `, headers, 503, { title: "The email could not be sent", noindex: true });
  }

  return html(`
    <h1>Check your email</h1>
    <p>If <strong>${escapeHtml(email)}</strong> has an active license, the key is on its way from asc-mcp (sender address license@brewist.app, the mail service asc-mcp uses), with the steps to set it up. It usually takes a few seconds, so look in spam if it is not there.</p>
    <p>Nothing after a few minutes? It may be a different address: use the one you checked out with, or write to <a href="mailto:povkonop@gmail.com?subject=ASC%20MCP%20Pro%20license">povkonop@gmail.com</a>.</p>
    <p>Never had one? Pro is ${PRO_PRICE}, and there is a free trial for one full release that you start from inside your agent by asking it to run <code>asc_start_trial</code>.</p>
  `, headers, 200, { title: "Check your email", noindex: true });
}

function handlePrivacy(headers: Record<string, string>): Response {
  return html(`
    <h1>Privacy Policy</h1>
    <p><em>Last updated: December 17, 2026</em></p>

    <h2>What we collect</h2>
    <p>When you purchase a Pro license, we store:</p>
    <ul>
      <li>Your email address (from the checkout provider)</li>
      <li>A generated license key</li>
      <li>Your subscription ID (for managing renewals and cancellations)</li>
      <li>If you used <code>asc_start_trial</code> to fetch your paid key before 31 October 2026, the same one-way fingerprint described below, recorded once. Since then a paid key is only ever sent to the email address on the subscription, and no new fingerprint is recorded for it</li>
    </ul>
    <p>When you start a free trial with the <code>asc_start_trial</code> tool, we store:</p>
    <ul>
      <li>The email address you give the tool, so we can send you the key</li>
      <li>A generated license key and its expiry date</li>
      <li>A one-way SHA-256 fingerprint of your App Store Connect Issuer ID (see below)</li>
      <li>The name of the tool you were trying to use when you started the trial, if any</li>
      <li>The date the record was created, and the date each of the emails described below was sent, so that none is sent twice</li>
      <li>The date the trial first submitted a version to App Review, if it does, because that date sets when the trial ends</li>
    </ul>
    <p>If you unsubscribe from our emails, we store the time you did, on the same record, so that the instruction is kept. It stays as long as the record does, and deleting the record deletes it too.</p>
    <p>Using the free tier, or using Pro once your key is set, stores nothing with us. The server runs locally on your machine, and what it keeps there is listed under What is saved on your own machine.</p>

    <h2>The trial fingerprint, specifically</h2>
    <p>A trial gives away paid software, so we need to know that one person cannot take an unlimited number of them. The anchor we use is your App Store Connect Issuer ID, because it identifies an Apple developer account rather than a person.</p>
    <p><strong>Your Issuer ID is not sent to us.</strong> It is hashed with SHA-256 on your own machine and only the resulting digest is transmitted. It is sent only when you call <code>asc_start_trial</code>, whether that is to begin a trial or to ask for a paid key by email. It is never sent on startup and never sent during normal use of any other tool.</p>
    <p>The digest cannot be turned back into your Issuer ID by anyone who obtains it. It is not anonymous, though: the hashing recipe is public in our open-source code, so somebody who already knows a specific Issuer ID could confirm a digest matches it. We treat it as pseudonymous personal data, and everything below applies to it.</p>

    <h2>What we don't collect</h2>
    <ul>
      <li>Your .p8 private key never leaves your machine. It signs a short-lived token there; that token names your Key ID and Issuer ID and goes to Apple only. None of them is sent to us, and your Issuer ID reaches us only as the one-way digest described above, only when you call <code>asc_start_trial</code></li>
      <li>No App Store Connect data passes through our servers</li>
      <li>No usage analytics or telemetry from the software. The MCP server does not report which tools you run, or when, or how often, with two exceptions listed above: the tool name a trial request may carry, and the one note a trial key sends after its first successful submission to App Review. Our marketing site does count page views, in the aggregate form described below</li>
      <li>No cookies, no advertising identifiers and no third-party trackers in the software or on our website. Email is different: see Email delivery.</li>
    </ul>

    <h2>How your data flows</h2>
    <p>The MCP server runs locally. It talks directly to Apple's API from your computer. It makes exactly three kinds of call to our infrastructure, all of which you control:</p>
    <ul>
      <li>A license key validation check, sending only the license key string. This happens on startup when you have a key set, and the result is cached for 24 hours.</li>
      <li>A trial request, sending the email you provided, the one-way fingerprint, and the tool name. This happens only when you call <code>asc_start_trial</code>.</li>
      <li>On a trial key only, a note that the trial has submitted a version to App Review, sending only the license key string. This happens once, right after <code>submit_for_review</code> succeeds, and it is what starts the trial's last ${TRIAL_AFTER_SUBMIT_DAYS} days. Nothing about the app or the version is sent.</li>
    </ul>
    <p>Separately, when you click a subscribe link from inside your agent, it passes through a redirect on our server that increments a daily counter of the form "3 people clicked the buy link from the submit_for_review tool today". That counter holds a date, a tool name and a number. It records no identifier, no IP address, no user agent, and nothing that could be tied back to you. Your browser's user agent string is read at the moment of the request, and only to tell a crawler apart from a person so that the two are counted separately; it is not stored. A link we email you may carry your address in it as a checkout prefill, so you do not have to retype it; that value is passed to the checkout and is not written to the counter.</p>
    <p>Our marketing site counts page views the same way. Each page asks our own server to add one to a daily count of the form "12 views of the home page today". The only thing the page puts in that request is the path you are on. It is an ordinary web request, so it also carries what your browser attaches to every request it makes, including your IP address and your user agent; we read the user agent and the browser's prefetch headers at that moment, for the same reason as above, to count a crawler separately from a person. Neither is stored, and neither reaches the counter. What is written down is a date, a page name and a number: no cookie, no local storage, no advertising or device identifier, and no third-party analytics service. The stored count cannot distinguish you from any other visitor, or one of your visits from the next, and there is nothing in it to link back to a license, a trial or an email address.</p>

    <h2>What is saved on your own machine</h2>
    <p>None of this is sent to us. It is listed so you know what the software leaves on your disk.</p>
    <ul>
      <li><code>~/.asc-mcp/license.json</code>: your license key, in plain text, written when <code>asc_start_trial</code> returns a key: when you start a trial, or on a machine that already fetched its paid key before 31 October 2026. On macOS and Linux it is given owner-only permissions. It is read on startup when no <code>ASC_LICENSE_KEY</code> is set in your client. Delete the file to remove it.</li>
      <li><code>~/.asc-mcp/preview.json</code>: one number, how many of the 5 free preview calls to Pro read tools have been used on this machine.</li>
      <li><code>~/.asc-mcp/credentials.json</code>: your App Store Connect Issuer ID, and the path to your <code>.p8</code> key only when it is outside <code>~/.appstoreconnect/private_keys</code>. Written when you call <code>asc_connect</code> and Apple accepts the pair, with owner-only permissions on macOS and Linux. It holds no key material. The same call moves a downloaded <code>AuthKey_*.p8</code> from Downloads or the Desktop into <code>~/.appstoreconnect/private_keys</code>, and never replaces a file already there. Your client's own settings always take precedence over this file. Delete it to remove it.</li>
      <li><code>~/.asc-mcp/last-verdict.json</code>: the result of the last successful Pro license check and a SHA-256 hash of the key, not the key, so a paid license keeps working for up to 14 days if our server cannot be reached.</li>
      <li>Your MCP client configs: the same call adds the key as <code>ASC_LICENSE_KEY</code> to every asc-mcp entry it finds in the Claude Desktop config, <code>~/.claude.json</code> (including per-project entries), <code>.mcp.json</code> in the current folder, and the Cursor, Windsurf and Cline configs. It changes nothing else in those files and does not touch a file that has no asc-mcp entry. The first time it edits a file it leaves a copy of the original beside it, named with <code>.bak</code>. That copy holds whatever the file held, including settings for your other servers.</li>
    </ul>
    <p>Deleting your record at <a href="/delete">/delete</a> removes it from our database. It cannot reach your machine: remove the file and the <code>ASC_LICENSE_KEY</code> lines yourself.</p>

    <h2>What the preflight audit reads and requests</h2>
    <p>These happen on your machine, when you call <code>release_preflight</code>, and none of it comes to us.</p>
    <ul>
      <li><strong>Web addresses.</strong> It requests the support, marketing and privacy policy addresses in your own App Store Connect record and any link in your description that looks like Terms of Use, to see whether they load, following their redirects, which may lead to other sites. Those sites receive an ordinary web request from your machine, with your IP address and a user agent naming asc-mcp, and no key or token. Addresses that resolve to a private network are not requested.</li>
      <li><strong>Your project folder, only if you pass <code>project_path</code>.</strong> It reads source files, property lists, dependency lists and any built app there, using Apple's <code>nm</code> and <code>plutil</code> for built apps on a Mac. It writes nothing, runs nothing from the project, and keeps nothing after the reply. The reply goes to your MCP client and the model you use with it, and holds file paths, line numbers, setting names and short values from privacy manifests, such as a declared reason code, and no other file contents.</li>
    </ul>

    <h2>Data storage</h2>
    <p>License data is stored on Cloudflare D1 (EU region). Cloudflare acts as our infrastructure provider under their <a href="https://www.cloudflare.com/cloudflare-customer-dpa/">Data Processing Agreement</a>.</p>

    <h2>Email delivery</h2>
    <p>License keys, a reminder shortly before a trial ends and one note shortly after it, deletion confirmation links and the occasional product notice are sent through <a href="https://www.brevo.com/">Brevo</a>, a French email provider acting as our processor under their data processing agreement. They receive your email address and the message, and they keep their own delivery records for it. Brevo records whether each message was delivered and, where your mail app loads images, when it was opened; if a message contains a link, Brevo may also record that it was clicked. Those records can include the time and your IP address. We can see them per message, and we read them to check that our mail arrives and is read, and to understand why trials end. We do not use them to build a profile of you. Blocking remote images in your mail app stops most open tracking. Brevo keeps these records under its own retention schedule. Deleting your record at <a href="/delete">/delete</a> does not remove them; write to ${CONTACT_EMAIL} if you want them removed too.</p>

    <h2>Payment processing</h2>
    <p>Payments are handled by <a href="https://polar.sh">Polar.sh</a>, who acts as Merchant of Record. We never see your credit card details. Polar's privacy policy applies to the checkout process.</p>

    <h2>Data retention</h2>
    <p>We keep your email, license key and subscription id for as long as the record exists, including after a subscription is cancelled or a trial ends. Two honest reasons: a cancelled subscriber who resubscribes should get their history back rather than a support ticket, and deleting a finished trial record is the same as handing out a second free trial.</p>
    <p>The counters described above, the buy-link clicks and the page views, and two more of the same shape, trials started per tool per day and trials that submitted a release per day, are kept indefinitely, because a date, a page or tool name and a number are not about anyone and there is nothing in them to delete.</p>
    <p>You can delete all of it whenever you like at <a href="/delete">/delete</a>. We email you a confirmation link first, so that nobody can remove your license by typing your address into a form, and the deletion runs when you click it. This is the only deletion mechanism: there is no automatic purge on a timer, and we would rather say so than publish a promise no code keeps.</p>

    <h2>Who controls this data</h2>
    <p>The data controller is ${CONTROLLER_IDENTITY}, reachable at ${CONTACT_EMAIL}.</p>

    <h2>Why we are allowed to hold it</h2>
    <ul>
      <li>Your email, license key and subscription id, for a paid subscription: performance of the contract you entered into when you subscribed (GDPR Article 6(1)(b)). We cannot deliver or validate a license without them.</li>
      <li>Your email and license key, for a free trial: taking steps at your request before entering a contract (Article 6(1)(b)).</li>
      <li>The one-way Issuer ID fingerprint: our legitimate interest in not giving the same person an unlimited number of free trials, and in honouring a key request a machine made before 31 October 2026 (Article 6(1)(f)). We considered doing this with the email alone and rejected it, because that would let anyone burn a stranger's trial by typing their address.</li>
      <li>The user agent, prefetch headers and IP address that reach our server while a page view or a buy-link click is being counted: our legitimate interest in knowing how many real people arrive, and in keeping automated traffic out of a payment funnel (Article 6(1)(f)). None of it is stored, and what is stored is a count that identifies nobody.</li>
      <li>An email to someone who has started a trial or held a subscription, about that product: our legitimate interest in asking a small number of our own users what they thought and whether they want to continue (Article 6(1)(f)). For a trial that is two automated messages, one shortly before it ends and one shortly after, and occasionally one personal note from the developer. Every such message names us, says why you are receiving it and carries a free opt-out, and you can object at any time under Article 21(2) by using the unsubscribe link where the message has one, by replying with the word stop, or by writing to the address below. The link takes effect immediately. A reply is read and acted on by hand, normally within two working days, and a message already scheduled inside that time may still arrive. After that we will not email you about the product again. The emails a license needs in order to work, the key itself and a deletion confirmation link, are not affected.</li>
      <li>Delivery, open and click records held by our email provider: our legitimate interest in knowing that our mail arrives and is read, and why trials end (Article 6(1)(f)). You can object at any time by writing to ${CONTACT_EMAIL}.</li>
      <li>The date a trial first submitted a version to App Review: performance of the trial you asked for, because that date sets when the trial ends (Article 6(1)(b)).</li>
      <li>The time you opted out of product email: our legitimate interest, and yours, in keeping that instruction (Article 6(1)(f)).</li>
      <li>The name of the tool you started a trial from: our legitimate interest in knowing which features lead people to try the product (Article 6(1)(f)).</li>
    </ul>

    <h2>Your rights (GDPR)</h2>
    <p>You can ask for access to your data, correction of it, a copy of it in a portable format, or its deletion, at any time. To delete it, visit <a href="/delete">/delete</a> and click the link we email you, or email us and we will do it by hand. Because the fingerprint is held on legitimate interest, you can also object to that processing under Article 21; in practice objecting means the record is deleted, which also ends any trial anchored to it. We answer within one month.</p>
    <p>If you think we have handled your data badly you can complain to the Lithuanian State Data Protection Inspectorate (Valstybine duomenu apsaugos inspekcija, <a href="https://vdai.lrv.lt/">vdai.lrv.lt</a>), or to the supervisory authority where you live.</p>

    <h2>Contact</h2>
    <p>For privacy questions: povkonop@gmail.com</p>

    <p style="color:#888;font-size:13px;margin-top:40px">This project is not affiliated with, endorsed by, or sponsored by Apple Inc. Apple, App Store, App Store Connect, TestFlight, Xcode, iOS, and macOS are trademarks of Apple Inc.</p>
  `, headers, 200, {
    title: "Privacy Policy",
    canonical: "https://asc-mcp-license.remewdy.workers.dev/privacy",
    head: `\n<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"asc-mcp","item":"https://asc-mcp.pages.dev/"},{"@type":"ListItem","position":2,"name":"Privacy Policy"}]},{"@type":"WebPage","name":"Privacy Policy","url":"https://asc-mcp-license.remewdy.workers.dev/privacy","dateModified":"2026-12-17","isPartOf":{"@type":"WebSite","url":"https://asc-mcp.pages.dev/"}}]}</script>`,
  });
}

function handleTerms(headers: Record<string, string>): Response {
  return html(`
    <h1>Terms of Service</h1>
    <p><em>Last updated: December 17, 2026</em></p>

    <h2>What this is</h2>
    <p>asc-mcp is an independent developer tool that connects AI coding agents to Apple's App Store Connect API. It runs locally on your machine. It is not affiliated with, endorsed by, or sponsored by Apple Inc.</p>

    <h2>Requirements</h2>
    <ul>
      <li>A valid Apple Developer Program membership</li>
      <li>An App Store Connect API key that you create and control</li>
      <li>Compliance with Apple's Developer Program License Agreement</li>
    </ul>

    <h2>Free and Pro tiers</h2>
    <p>Six of the 45 tools are free with no subscription: <code>asc_setup_check</code>, <code>asc_guide</code>, <code>asc_start_trial</code>, <code>list_apps</code>, <code>app_details</code> and <code>review_status</code>. Two of those (the setup check and the playbook) need nothing at all; the other four need your own Apple API key like every other tool here: the trial starter to tell one Apple developer account from another, the remaining three to read from App Store Connect. Ten of the other 38 only read, and each call to any of them counts against a preview of 5 calls in total per machine, with no subscription and no email address: <code>list_reviews</code>, <code>sales_report</code>, <code>release_preflight</code>, <code>daily_briefing</code>, <code>release_notes</code>, <code>keyword_insights</code>, <code>competitor_snapshot</code>, <code>metadata_diff</code>, <code>list_builds</code> and <code>list_beta_groups</code>. The preview is not offered on a machine where a trial or a subscription has already ended. It is a courtesy, not part of the paid service, and a later version of the software may change or remove it. Beyond the preview, all 38, covering customer reviews, sales reports, preflight audits, review triage and reply drafting, and the full write/control plane (metadata, screenshots, builds, TestFlight, in-app purchases, submit, release), require either a running trial or a subscription at ${PRO_PRICE}, managed through <a href="https://polar.sh">Polar.sh</a>.</p>

    <h2>Free trial</h2>
    <p>You can unlock every Pro tool at no cost for one full release by calling the <code>asc_start_trial</code> tool from your agent. The trial lasts until ${TRIAL_AFTER_SUBMIT_DAYS} days after a version is first submitted to App Review with the trial key, and ${TRIAL_DAYS} days at most, whichever comes first. No card is required, nothing renews, and there is nothing to cancel: the key simply stops unlocking Pro tools when the trial ends. Trials started before 17 December 2026 keep the 7-day length they were started with.</p>
    <p>One trial per Apple developer account. An address that has had a paid subscription does not get a new trial. The account is identified by a one-way fingerprint of your Issuer ID, described in the <a href="/privacy">privacy policy</a>. We may decline or withdraw a trial where it is being used to avoid paying for continued use, for example by cycling accounts or addresses.</p>

    <h2>Subscriptions</h2>
    <p>Pro subscriptions are billed monthly or yearly, as you choose at checkout, through Polar at ${PRO_PRICE}, which Polar calculates and shows at checkout before you pay. A subscription renews automatically at the end of each month or year, at the price then shown, until you cancel; cancelling stops the next renewal. You can cancel anytime through Polar's subscription management. Polar is the merchant of record: it takes the payment, calculates and collects the tax, and issues the receipt. Polar's terms of service apply to the payment process.</p>

    <h2>No warranty</h2>
    <p>This tool is provided as-is. We make no guarantees about uptime of the license validation server, accuracy of data from Apple's API, or compatibility with future API changes. You are responsible for verifying any data before acting on it.</p>

    <h2>Limitation of liability</h2>
    <p>To the maximum extent permitted by law, total liability is limited to the amount you paid in the 3 months before the event giving rise to the claim.</p>

    <h2>Your responsibilities</h2>
    <ul>
      <li>Keep your Apple API credentials (.p8 file) secure</li>
      <li>Keep your license key private</li>
      <li>Comply with Apple's terms when using data from their API</li>
    </ul>

    <h2>Changes</h2>
    <p>We may update these terms with reasonable notice. Continued use after changes constitutes acceptance.</p>

    <h2>Contact</h2>
    <p>Questions: povkonop@gmail.com</p>

    <p style="color:#888;font-size:13px;margin-top:40px">This project is not affiliated with, endorsed by, or sponsored by Apple Inc. Apple, App Store, App Store Connect, TestFlight, Xcode, iOS, and macOS are trademarks of Apple Inc.</p>
  `, headers, 200, {
    title: "Terms of Service",
    canonical: "https://asc-mcp-license.remewdy.workers.dev/terms",
    head: `\n<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"asc-mcp","item":"https://asc-mcp.pages.dev/"},{"@type":"ListItem","position":2,"name":"Terms of Service"}]},{"@type":"WebPage","name":"Terms of Service","url":"https://asc-mcp-license.remewdy.workers.dev/terms","dateModified":"2026-12-17","isPartOf":{"@type":"WebSite","url":"https://asc-mcp.pages.dev/"}}]}</script>`,
  });
}

function handleDeletePage(headers: Record<string, string>): Response {
  return html(`
    <h1>Delete Your Data</h1>
    <p>Enter the email associated with your license to delete all your data from our systems.</p>
    <form method="POST" action="/delete">
      <label for="email">Your email address</label>
      <input id="email" type="email" name="email" placeholder="you@example.com" required autocomplete="email"
        style="padding:10px;font-size:16px;width:min(300px,100%);border:1px solid #232a33;border-radius:8px;background:#161b22;color:#e7ecf2">
      <button type="submit"
        style="background:#dc2626;color:#fff;margin-top:8px">
        Email me a deletion link
      </button>
    </form>
    <p class="muted" style="margin-top:20px">We email you a confirmation link first, so nobody can remove your license by typing your address into this form. Confirming permanently deletes your email and license key. If you have an active subscription, cancel it separately through Polar, otherwise it will bill again and issue a new key.</p>
  `, headers, 200, { title: "Delete your data", noindex: true });
}

/**
 * The secret used to sign deletion links. Falls back to the admin token so this
 * cannot silently degrade to an unsigned flow if a dedicated secret was never
 * set; if neither exists the endpoint refuses rather than deleting.
 */
function deleteSecret(env: Env): string | null {
  return env.DELETE_SECRET || env.ADMIN_TOKEN || null;
}

/**
 * Step one of deletion: email a signed, expiring confirmation link.
 *
 * This used to delete on a bare unauthenticated form post, which meant anyone
 * who knew a customer's address could revoke that customer's license and leave
 * them broken until their next renewal webhook rebuilt the row. It also erased
 * the trial fingerprint, handing out a second free trial.
 *
 * The response is identical whether or not the address is known, so this is not
 * a way to discover who the customers are.
 */
async function handleDeleteRequest(
  request: Request,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  if (!rateLimit(request, "delete")) {
    return html(
      "<h1>Too many attempts</h1><p>Please wait 15 minutes before trying again.</p>",
      headers,
      429,
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return html("<h1>Bad request</h1><p>This endpoint takes the form on <a href='/delete'>/delete</a>.</p>", headers, 400);
  }
  const email = ((formData.get("email") as string) || "").trim().toLowerCase();

  if (!isValidEmail(email)) {
    return html("<h1>Email required</h1><p><a href='/delete'>Try again</a></p>", headers, 400);
  }

  const sameAnswer = html(`
    <h1>Check your email</h1>
    <p>If <strong>${escapeHtml(email)}</strong> has data here, a confirmation link is on its way. It is valid for one hour.</p>
    <p>Deleting is not reversible, so the link is the confirmation step: nobody can remove your license by typing your address into this form.</p>
  `, headers, 200, { title: "Check your email", noindex: true });

  const secret = deleteSecret(env);
  if (!secret) {
    console.error("delete requested but no signing secret configured");
    return html(
      "<h1>Not available right now</h1><p>Email povkonop@gmail.com and your data will be deleted manually, same day.</p>",
      headers,
      503,
    );
  }

  const row = await env.DB.prepare("SELECT id FROM licenses WHERE email = ?")
    .bind(email)
    .first<{ id: number }>();
  if (!row) return sameAnswer;

  if (!env.BREVO_API_KEY) {
    console.error("delete requested but email is not configured");
    return html(
      "<h1>Not available right now</h1><p>Email povkonop@gmail.com and your data will be deleted manually, same day.</p>",
      headers,
      503,
    );
  }

  const token = await signDeleteToken(secret, email, Date.now() + DELETE_TOKEN_TTL_MS);
  const link = `https://asc-mcp-license.remewdy.workers.dev/delete/confirm?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`;

  const unsent = "<h1>Not available right now</h1><p>The email could not be sent. Email povkonop@gmail.com and your data will be deleted manually, same day.</p>";
  let sent = false;
  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": env.BREVO_API_KEY,
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      sender: {
        name: env.BREVO_SENDER_NAME || "asc-mcp",
        email: env.BREVO_SENDER_EMAIL || "license@brewist.app",
      },
      to: [{ email }],
      subject: "Confirm deleting your asc-mcp data",
      htmlContent: `
        <div style="font-family:-apple-system,system-ui,sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e">
          <h1 style="font-size:20px">Confirm deletion</h1>
          <p>Someone asked to delete the asc-mcp license data for this address. If that was you, confirm here:</p>
          <p><a href="${link}">Delete my data</a></p>
          <p>The link expires in one hour. Your license key stops working the moment you confirm, and if you have an active subscription you should cancel it separately at polar.sh.</p>
          <p style="color:#666;font-size:14px">If this was not you, ignore this email. Nothing has been deleted, and nobody can delete your data without this link.</p>
        </div>`,
    }),
    });
    sent = res.ok;
  } catch (err) {
    console.error("delete: the confirmation mail failed", err);
  }
  if (!sent) return html(unsent, headers, 503);

  return sameAnswer;
}

/** Step two: the signed link actually deletes. */
async function handleDeleteConfirm(
  url: URL,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  const email = (url.searchParams.get("email") || "").trim().toLowerCase();
  const token = url.searchParams.get("token") || "";
  const secret = deleteSecret(env);

  if (!secret || !isValidEmail(email) || !(await verifyDeleteToken(secret, email, token, Date.now()))) {
    return html(
      "<h1>This link is not valid</h1><p>It may have expired (they last one hour). <a href='/delete'>Request a new one</a>.</p>",
      headers,
      400,
    );
  }

  await env.DB.prepare("DELETE FROM licenses WHERE email = ?").bind(email).run();

  return html(`
    <h1>Data deleted</h1>
    <p>All license data associated with <strong>${escapeHtml(email)}</strong> has been removed from our systems.</p>
    <p>If you have an active Polar subscription, please cancel it separately at <a href="https://polar.sh">polar.sh</a>, otherwise it will keep billing and issue you a new key.</p>
  `, headers, 200, { title: "Data deleted", noindex: true });
}

/**
 * Stop product mail to one address.
 *
 * GET shows a button and changes nothing, because mail gateways and link
 * previewers open every link in a message and would otherwise unsubscribe
 * people who never asked. POST does it, which is also the request a mail
 * client's own unsubscribe button sends (RFC 8058).
 *
 * The link can only ever stop mail. It never deletes, revokes or reveals
 * anything, which is what makes a token that does not expire acceptable.
 */
async function handleUnsubscribe(
  method: string,
  url: URL,
  env: Env,
  headers: Record<string, string>,
): Promise<Response> {
  const email = (url.searchParams.get("email") || "").trim().toLowerCase();
  const token = url.searchParams.get("token") || "";
  const secret = deleteSecret(env);
  const page = { title: "Unsubscribe", noindex: true };

  if (!secret || !isValidEmail(email) || !(await verifyUnsubscribeToken(secret, email, token))) {
    return html(
      `<h1>This link is not valid</h1><p>Email ${CONTACT_EMAIL} with the word stop and you will be taken off by hand, within two working days.</p>`,
      headers,
      400,
      page,
    );
  }

  if (method === "GET") {
    const action = `/unsubscribe?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`;
    return html(
      `<h1>Stop asc-mcp emails?</h1>
    <p>This stops reminders and product notes to <strong>${escapeHtml(email)}</strong>. Your license keeps working, and you would still get a key or a deletion link if you ask for one.</p>
    <form method="POST" action="${escapeHtml(action)}"><button type="submit">Yes, stop emailing me</button></form>`,
      headers,
      200,
      page,
    );
  }

  await env.DB.prepare(
    "UPDATE licenses SET marketing_opt_out_at = COALESCE(marketing_opt_out_at, ?) WHERE lower(email) = ?",
  )
    .bind(new Date().toISOString(), email)
    .run();

  return html(
    `<h1>Done</h1><p>No more reminders or product notes will go to <strong>${escapeHtml(email)}</strong>. Your license is untouched.</p>`,
    headers,
    200,
    page,
  );
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface PageOptions {
  /** Page title. Every page shared one, so a customer's tabs and history were
   *  all identically labelled and the legal pages had no context in search. */
  title?: string;
  /** Transactional pages (checkout return, key retrieval, deletion) should not
   *  be indexed. Privacy and terms should. */
  noindex?: boolean;
  /** Full canonical URL, for the pages that are meant to be found. */
  canonical?: string;
  /** Extra head markup, e.g. structured data for the legal pages. */
  head?: string;
}

function html(
  body: string,
  extraHeaders: Record<string, string>,
  status = 200,
  opts: PageOptions = {},
): Response {
  const title = opts.title
    ? `${opts.title} | asc-mcp`
    : "asc-mcp";
  const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<meta name="robots" content="${opts.noindex ? "noindex,nofollow" : "index,follow"}">
<!-- Same mark as the landing page, inline so these pages need no asset route.
     Without it every transactional page logged a 404 for /favicon.ico, which
     is the first thing in the console of anyone checking whether the page that
     just took their money is real. -->
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%230E1116'/%3E%3Cpath d='M8 21l4.6-11h1.9L19 21h-2.2l-1-2.6h-4.6L10.2 21H8zm4-4.4h3.2l-1.6-4.3-1.6 4.3z' fill='%23F0A828'/%3E%3Ccircle cx='24' cy='11' r='2.5' fill='%233DC48F'/%3E%3C/svg%3E">${
    opts.canonical ? `\n<link rel="canonical" href="${opts.canonical}">` : ""
  }${opts.head ?? ""}
<style>*{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-size:17px;max-width:600px;margin:40px auto;padding:0 16px;background:#0e1116;color:#e7ecf2;line-height:1.65;-webkit-font-smoothing:antialiased}
a{color:#e7ecf2;text-decoration-color:#f0a828;text-underline-offset:3px}a:focus-visible{outline:2px solid #f0a828;outline-offset:3px}
h1{color:#e7ecf2;line-height:1.2;font-size:1.7rem}h2{color:#e7ecf2;font-size:1.05rem;margin-top:28px}
code,pre{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;overflow-wrap:anywhere}pre{color:#95a1b0;overflow-wrap:normal}
label{display:block;margin-bottom:6px;color:#95a1b0;font-size:14px}
input:focus-visible,button:focus-visible{outline:2px solid #f0a828;outline-offset:2px}
button{min-height:44px;padding:10px 20px;font-size:16px;font-weight:600;background:#f0a828;color:#0e1116;border:0;border-radius:8px;cursor:pointer}input{min-height:44px}
.muted{color:#95a1b0;font-size:14px}.muted a{display:inline-block;padding:12px 2px}</style></head><body>${body}
<p class="muted" style="margin-top:40px;display:flex;flex-wrap:wrap;gap:0 16px"><a href="https://asc-mcp.pages.dev/">asc-mcp</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="mailto:povkonop@gmail.com">povkonop@gmail.com</a></p>
</body></html>`;
  // These pages take an email address and hand back a license key, so they get
  // the same baseline the landing page has had all along. The style is inline,
  // which is why style-src allows it; nothing else loads, and nothing here may
  // be framed.
  return new Response(page, {
    status,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; " +
        "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      ...extraHeaders,
    },
  });
}

function json(
  data: unknown,
  extraHeaders: Record<string, string>,
  status = 200,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}
