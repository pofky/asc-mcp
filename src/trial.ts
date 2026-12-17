import { createHash } from "node:crypto";
import { LICENSE_API_URL, lastLicenseStatus, validateLicense } from "./license.js";
import { trialSubmittedNote } from "./gate.js";

/**
 * Namespace prefix for the trial fingerprint. Versioned so the derivation can
 * change later without silently colliding with digests already in the database.
 */
export const TRIAL_FINGERPRINT_SALT = "asc-mcp-trial-v1:";

/**
 * A stable, one-way identifier for the user's Apple developer account.
 *
 * The Issuer ID never leaves the machine: only this digest is sent, and only
 * when the user explicitly asks to start a trial. It is what stops one person
 * taking an unlimited number of free weeks, because a second digest costs a
 * second Apple Developer Program membership at $99 a year.
 */
export function fingerprintIssuer(issuerId: string): string {
  return createHash("sha256")
    .update(TRIAL_FINGERPRINT_SALT + issuerId.trim().toLowerCase())
    .digest("hex");
}

export interface TrialSuccess {
  ok: true;
  key: string;
  expires: string | null;
  days_remaining: number;
  already_started: boolean;
  /** True when this is the caller's paid subscription key, not a trial key. */
  subscription?: boolean;
  checkout_url?: string;
}

export interface TrialFailure {
  ok: false;
  error: string;
  message: string;
  checkout_url?: string;
}

export type TrialResponse = TrialSuccess | TrialFailure;

/**
 * Ask the license server for a trial key. Every failure mode returns a
 * TrialFailure with something the agent can say out loud; nothing throws, so a
 * license-server outage degrades to a readable message rather than a tool error.
 */
/** The worker sends a mail inside this request, so it gets longer than a validation. A judgement. */
const TRIAL_TIMEOUT_MS = 20_000;

export async function requestTrial(
  args: { issuerId: string; email: string; tool?: string },
  apiUrl: string = LICENSE_API_URL,
): Promise<TrialResponse> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/trial`, {
      signal: AbortSignal.timeout(TRIAL_TIMEOUT_MS),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fingerprint: fingerprintIssuer(args.issuerId),
        email: args.email.trim(),
        ...(args.tool ? { tool: args.tool } : {}),
      }),
    });
  } catch {
    return {
      ok: false,
      error: "network",
      message:
        "Could not reach the license server. Check your connection and try again; nothing was created.",
    };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      error: "bad_response",
      message: `The license server returned an unreadable response (HTTP ${response.status}), so no trial was started. Next: retry in a minute. If it keeps failing, the user can email povkonop@gmail.com and a person sets up the trial by hand.`,
    };
  }

  if (response.ok && typeof body.key === "string") {
    return {
      ok: true,
      key: body.key,
      expires: (body.expires as string | null) ?? null,
      days_remaining: Number(body.days_remaining ?? 0),
      already_started: Boolean(body.already_started),
      subscription: Boolean(body.subscription),
      checkout_url: typeof body.checkout_url === "string" ? body.checkout_url : undefined,
    };
  }

  return {
    ok: false,
    error: typeof body.error === "string" ? body.error : `http_${response.status}`,
    message:
      typeof body.message === "string"
        ? body.message
        : `The license server refused the request (HTTP ${response.status}), so no trial was started. Next: retry in a minute. If it keeps failing, the user can email povkonop@gmail.com and a person sets up the trial by hand.`,
    checkout_url: typeof body.checkout_url === "string" ? body.checkout_url : undefined,
  };
}

export interface TrialSubmitted {
  expires: string | null;
  days_remaining: number;
  checkout_url?: string;
}

/**
 * Tell the license server that a trial key has just submitted a version to App
 * Review. A trial covers one release, so this starts its last days (see
 * TRIAL_AFTER_SUBMIT_DAYS in gate.ts). Sends only the key. Returns null when the
 * server could not be reached or the key is not a running trial: the submission
 * has already succeeded, so nothing here may turn it into a failure.
 */
export async function reportTrialSubmission(
  key: string,
  apiUrl: string = LICENSE_API_URL,
): Promise<TrialSubmitted | null> {
  try {
    const response = await fetch(`${apiUrl}/trial/submitted`, {
      signal: AbortSignal.timeout(8_000),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok || body.ok !== true) return null;
    return {
      expires: typeof body.expires === "string" ? body.expires : null,
      days_remaining: Number(body.days_remaining ?? 0),
      checkout_url: typeof body.checkout_url === "string" ? body.checkout_url : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * What submit_for_review returns once it has succeeded: the reply as is for a
 * paid key or no key, and for a trial key the reply plus the trial note, after
 * telling the license server.
 *
 * The status may be empty here, and in the main flow it is: `asc_start_trial`
 * clears the license cache and the tier is already pro, so nothing revalidates
 * before the submission. Checking only the cached status skipped every trial
 * started in the same session. So an empty status is filled by validating the
 * key, and after a successful report the key is validated again, which caches
 * the new, earlier expiry instead of leaving the status empty.
 */
export async function withTrialSubmissionNote(
  body: string,
  key: string | undefined,
  deps: {
    status: typeof lastLicenseStatus;
    validate: typeof validateLicense;
    report: typeof reportTrialSubmission;
  } = { status: lastLicenseStatus, validate: validateLicense, report: reportTrialSubmission },
): Promise<string> {
  if (!body.startsWith("Submitted version ") || !key) return body;
  if (!deps.status()) await deps.validate(key);
  if (!deps.status()?.trial) return body;
  const reported = await deps.report(key);
  if (reported) await deps.validate(key);
  return body + trialSubmittedNote(reported);
}
