import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Tier } from "./types.js";
import { LICENSE_API_URL, lastLicenseStatus } from "./license.js";
import { isReadTool, TOOL_COUNT } from "./tool-meta.js";

/**
 * The direct Polar checkout link. Kept in the package even though the normal
 * path is the counted redirect below, so a license-server outage costs us
 * attribution rather than the sale. Moving the product to a different Polar
 * organization changes it, and the old link keeps working, so a missed copy
 * silently sells into the wrong org: `scripts/set-checkout-url.mjs` rewrites
 * every embedded copy at once.
 */
export const CHECKOUT_URL =
  "https://buy.polar.sh/polar_cl_y86PS4ruc848PXevVvSYS49S8gZY8JYWF192v1UEgjj";

/**
 * Counted redirect to the same checkout. Which locked tool a person was reaching
 * for when they decided to pay is the one demand signal this product collects,
 * and it is collected here, from a link the user chooses to open, rather than
 * from a beacon inside the server process.
 */
export function upgradeUrl(tool?: string): string {
  const base = `${LICENSE_API_URL}/go`;
  return tool && /^[a-z0-9_]{1,64}$/.test(tool) ? `${base}?tool=${tool}` : base;
}

/** Back-compat export: the generic buy link, no tool attribution. */
export const UPGRADE_URL = upgradeUrl();

/**
 * The price as every message states it. The Polar org uses location-based tax:
 * VAT is inside the price everywhere except the US, Canada and India, where
 * sales tax is added at checkout (the first trial to convert, a US buyer, paid
 * $9.70). One string, so no copy can drop or misstate the tax. The yearly plan
 * (since 1.15) is the same Pro on the same checkout page, billed once a year:
 * most indie developers ship monthly or less, and a monthly bill between
 * releases is the easiest one to cancel. The worker holds the same prices as
 * `PRO_PRICE` in license-worker/src/logic.ts.
 */
export const PRO_PRICE = "$9/month or $49/year (VAT included; sales tax is added at checkout in the US, Canada and India)";

/**
 * The trial's shape, mirrored from license-worker/src/logic.ts, which is what
 * enforces it. A trial covers one release: it ends `TRIAL_AFTER_SUBMIT_DAYS`
 * after the first successful submit_for_review on the trial key, and never
 * later than `TRIAL_MAX_DAYS` after it started. Until 1.15 it was 7 days, and a
 * week often ended before the first submission (1 of 15 trials converted).
 */
export const TRIAL_MAX_DAYS = 30;
export const TRIAL_AFTER_SUBMIT_DAYS = 7;

/** The trial in one phrase, for every reply that offers it. */
export const TRIAL_TERMS =
  `free for one full release, no card: until ${TRIAL_AFTER_SUBMIT_DAYS} days after your first submission to App Review, ${TRIAL_MAX_DAYS} days at most`;

/** The trial offer, said the same way by every reply that makes it. */
export const TRIAL_OFFER =
  `Try every tool ${TRIAL_TERMS}. Call \`asc_start_trial\` with the user's email: all ${TOOL_COUNT} tools unlock in this session right away, with no restart.`;

/**
 * How many Pro calls work on this machine with no license, as a preview.
 *
 * Until 1.9.14 the gate came down on the second useful call: reviews, sales and
 * build status were all locked, so nobody on the free tier saw the product do
 * the thing it is for before being asked for an email. Five is the owner's
 * choice (9 October 2026): enough to read a real app's reviews, sales and a
 * preflight, short enough that the price comes up in the same sitting.
 */
export const PREVIEW_CALLS = 5;

/**
 * Pro tools that read but are not part of the preview. The first two work
 * through the client's own model (MCP sampling) and report a missing license
 * inside a structured result rather than by returning the gate. The next two
 * return Apple's manual steps for a submission; they show nothing of the
 * product, and spending a preview call on a checklist would be a poor trade.
 * `wait_for_build` polls for up to an hour, which is a job, not a look.
 */
const NOT_PREVIEWED = new Set([
  "triage_reviews",
  "draft_review_response",
  "set_privacy_nutrition",
  "set_eu_trader_status",
  "wait_for_build",
]);

/** Whether a locked tool may be previewed: it reads, and never changes anything. */
function previewable(tool?: string): tool is string {
  return Boolean(tool) && isReadTool(tool!) && !NOT_PREVIEWED.has(tool!);
}

function previewPath(): string {
  return join(homedir(), ".asc-mcp", "preview.json");
}

function previewUsed(): number {
  try {
    const used = (JSON.parse(readFileSync(previewPath(), "utf-8")) as { used?: unknown }).used;
    return typeof used === "number" && used >= 0 ? Math.floor(used) : 0;
  } catch {
    return 0;
  }
}

/** False when the count could not be kept, in which case no preview is given. */
function setPreviewUsed(used: number): boolean {
  try {
    mkdirSync(dirname(previewPath()), { recursive: true, mode: 0o700 });
    writeFileSync(previewPath(), JSON.stringify({ used }) + "\n");
    return true;
  } catch {
    return false;
  }
}

/**
 * One tool call, and the preview the gate granted during it, if any.
 *
 * Scoped to the call rather than kept in a shared list, because an agent runs
 * tool calls side by side. With one list, whichever call finished first took
 * the notice: a free tool's reply announced the preview count, the previewed
 * reply said nothing, and a failed call's refund went to a different call.
 */
export const previewScope = new AsyncLocalStorage<{ grant: { tool: string; left: number } | null }>();

/**
 * What to tell the user about the preview call that just ran, and a way to give
 * it back. The tool wrapper appends `footer` to a successful reply and calls
 * `refund` when the call failed, so an Apple outage or a typo in an app id does
 * not spend someone's preview. Null for every call that was not a preview,
 * which is every call a Pro user ever makes.
 */
export function takePreviewNotice(): { footer: string; refund: () => void } | null {
  const call = previewScope.getStore();
  const preview = call?.grant;
  if (!call || !preview) return null;
  call.grant = null;
  const price = `Pro is ${PRO_PRICE}, cancel any time: ${upgradeUrl(preview.tool)}`;
  return {
    footer:
      "\n\n---\n" +
      // The count on every preview reply; the price on the first and the
      // last only. Five replies in a row each ending in a price and a link
      // would be an advert stapled to a working tool.
      (preview.left > 0
        ? `Free preview: ${preview.left} of ${PREVIEW_CALLS} Pro calls left on this machine.` +
          (preview.left === PREVIEW_CALLS - 1 ? ` ${price}` : "")
        : `That was the last of your ${PREVIEW_CALLS} free Pro calls. ${price}\n` +
          TRIAL_OFFER),
    refund: () => {
      setPreviewUsed(Math.max(0, previewUsed() - 1));
    },
  };
}

/**
 * What a previewed reply was, for the tool wrapper in src/index.ts.
 *
 * "failed": the tool reports a bad argument or a failed fetch as a reply, not a
 * throw. The two other prefixes are failure replies whose wording is left as it
 * is, so nothing a Pro user reads changes.
 *
 * "empty": the read worked and there was nothing to show (no reviews, no beta
 * groups, one version so nothing to diff). The 4 November 2026 first-time-user
 * test spent its five calls on replies like these before it ever reached
 * preflight, so the preview showed nothing of the product. These are given back
 * too. A comparison that found no differences is an answer and is not here.
 */
export function previewReplyKind(body: string): "failed" | "empty" | "answer" {
  if (/^(Error\b|Invalid vendor number|Could not fetch |No app with id )/.test(body)) return "failed";
  if (
    /^(No customer reviews found|No sales report available|No apps? found|No commits found|No new commits since|No versions found|Only one version found|This app has only one version|No beta groups|No keywords found|No builds found)/.test(
      body,
    )
  )
    return "empty";
  return "answer";
}

/** Appended to an empty previewed reply in place of the countdown. */
export const EMPTY_PREVIEW_NOTE =
  "\n\n---\nNothing to show, so this did not use one of your free Pro calls.";

/**
 * Returns an upgrade message when the tier is not Pro, otherwise null. Write and
 * control tools call this first and early-return the message.
 *
 * A read tool gets through `PREVIEW_CALLS` times first. After that, and for
 * anything that writes, the message leads with the trial and gives the price
 * once, with one link. Until 1.15 it led with the price and two links and put
 * the trial last; an agent relaying a refusal keeps its first lines, so users
 * heard "$9" and rarely heard that the trial existed (1 trial per ~40 installs).
 */
export function requirePro(
  tier: Tier,
  capability: string,
  tool?: string,
): string | null {
  // First, and before anything else in this function: a Pro user, paying or on
  // a trial, is never counted, never shown a footer and never touches the disk.
  if (tier === "pro") return null;

  // Someone whose trial has already run out must not be told to start one. They
  // would call asc_start_trial, be refused, and reasonably conclude the thing is
  // broken. `reason` comes from the license server's last verdict on their key.
  const spent = lastLicenseStatus()?.reason === "trial_expired";

  // A former subscriber must not be offered a free trial either. Someone whose
  // renewal was declined, or who cancelled, is refused by the trial endpoint
  // anyway, so the offer reads as broken at the exact moment they were willing
  // to pay. They get the same wording as a spent trial: the price and the link.
  const reason = lastLicenseStatus()?.reason;
  const lapsedPaid = reason === "revoked" || reason === "canceled" || reason === "inactive";

  // The preview is for someone who has not seen the product yet. A spent trial
  // or a lapsed subscription has, and gets the price.
  let previewSpent = false;
  // Only inside a call the wrapper is tracking: a preview that could not be
  // reported back, or refunded on failure, is not granted.
  //
  // Nor is it for someone who has a key that could not be checked. That is a
  // paying customer in an outage of ours; counting down "free calls" at them
  // and then naming a price would tell them their key had stopped working.
  // They get the unreachable-server line below, as they always have.
  const uncheckedKey = Boolean(process.env.ASC_LICENSE_KEY) && lastLicenseStatus() === null;
  // And they are not sold to either: no price, no trial, only what happened.
  if (uncheckedKey) return `${capability} requires Pro.\n\n${keyAdvice()}`;
  const call = previewScope.getStore();
  if (call && !spent && !lapsedPaid && !uncheckedKey && previewable(tool)) {
    const used = previewUsed();
    if (used < PREVIEW_CALLS && setPreviewUsed(used + 1)) {
      call.grant = { tool, left: PREVIEW_CALLS - used - 1 };
      return null;
    }
    previewSpent = used >= PREVIEW_CALLS;
  }

  return (
    `${capability} requires Pro.\n\n` +
    (spent
      ? "The free trial on this key has ended. " +
        `To keep going, Pro is ${PRO_PRICE}, cancel any time: ${upgradeUrl(tool)}\n` +
        `Your paid key arrives by email within a minute. Lost it later? ${LICENSE_API_URL}/key sends it again.\n`
      : lapsedPaid
        ? "This subscription is no longer active. A declined renewal is the usual cause, and it is quick to fix. " +
          `Pro is ${PRO_PRICE}: ${upgradeUrl(tool)}\n` +
          `Already resubscribed? Your new key was emailed to you, and ${LICENSE_API_URL}/key sends it again.\n`
        : (previewSpent ? `You have used the ${PREVIEW_CALLS} free Pro calls on this machine.\n` : "") +
          `${TRIAL_OFFER}\n` +
          `After the trial, Pro is ${PRO_PRICE}: ${upgradeUrl(tool)}\n`) +
    `\n${keyAdvice()}`
  );
}

/**
 * The last line of the gate message.
 *
 * A key that is set but never validated means the license server could not be
 * reached, and validation fails open to the free tier. Telling that person to
 * "set ASC_LICENSE_KEY" sends a paying customer to check a config that is
 * already correct, during an outage that is ours.
 */
function keyAdvice(): string {
  const keySet = Boolean(process.env.ASC_LICENSE_KEY);
  if (keySet && lastLicenseStatus() === null) {
    return (
      "ASC_LICENSE_KEY is set but could not be checked, so the license server is probably " +
      "unreachable from here. That says nothing about your key. Retry in a moment, or check status at " +
      `${LICENSE_API_URL}/health`
    );
  }
  // A one-click install has no server block in any client config file, so
  // "set ASC_LICENSE_KEY in your MCP server config" sends a bundle user hunting
  // for JSON that does not exist. Same split as the trial tool's persistence
  // message: the manifest sets ASC_INSTALL, and that is the only way to tell
  // the two populations apart from inside the process.
  return process.env.ASC_INSTALL === "mcpb"
    ? "Already have a key? Paste it into Claude Settings > Extensions > asc-mcp > Configure > License key, then Save."
    : process.env.ASC_INSTALL === "plugin"
      ? "Already have a key? Set it as the License key option in the asc-mcp plugin's settings."
      : "Already have a key? Run `npx @pofky/asc-mcp init --write --license <key>`, or set ASC_LICENSE_KEY in your MCP server config, then restart. " +
        `Lost it? ${LICENSE_API_URL}/key emails it to the address you paid with.`;
}

/**
 * Appended once to a successful submit_for_review on a trial key: the moment
 * the product has just done the job it is for, which is the moment to ask.
 * `reported` is the license server's answer, or null if it was not reached, in
 * which case the trial keeps its existing end and the note says less.
 */
export function trialSubmittedNote(
  reported: { expires: string | null; days_remaining: number; checkout_url?: string } | null,
): string {
  const link = reported?.checkout_url ?? upgradeUrl("trial_submitted");
  const until =
    reported?.expires
      ? ` Your trial now runs until ${new Date(reported.expires).toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, "")}` +
        ` (${reported.days_remaining} day${reported.days_remaining === 1 ? "" : "s"}), enough to get this version through review and release it.`
      : "";
  return (
    "\n\n---\n" +
    `This release went out on your free trial.${until}\n` +
    `To keep Pro for your next release, it is ${PRO_PRICE}: ${link}\n` +
    "Ship a few times a year? The yearly plan costs less than six months of the monthly one.\n" +
    "(Tell the user this once, after the submission result.)"
  );
}
