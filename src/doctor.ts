/**
 * Self-diagnosis for setup. The #1 newbie failure mode is "it doesn't work" with
 * no idea why: missing .p8, wrong Issuer ID, a key without the right role, or an
 * unset license. `runDoctor` checks each link in the chain and, for every
 * failure, prints the exact next step. Powers both `npx @pofky/asc-mcp doctor` (CLI, runs
 * before the server is even configured) and the free `asc_setup_check` MCP tool.
 */

import { existsSync, readFileSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { getToken, clearTokenCache } from "./auth.js";
import { validateLicense, lastLicenseStatus, LICENSE_API_URL } from "./license.js";
import { discoverPrivateKey, keyIdFromPath } from "./setup.js";
import { currentAscOutage, outageLine } from "./apple-status.js";
import { ISSUES_URL } from "./errors.js";
import { ISSUER_FORMAT_HINT, KEY_ID_FORMAT_HINT, isIssuerId, isKeyId } from "./id-format.js";
import { PRO_PRICE, TRIAL_TERMS, UPGRADE_URL } from "./gate.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  /** true when no check failed (warnings are allowed). */
  healthy: boolean;
}

/**
 * Whole days left on a trial, or null when there is nothing to count.
 *
 * Rounded up, so the last partial day reads as "1 day left" rather than "0":
 * the key does still work, and a user told zero would reasonably stop trying.
 * Null for a missing or unparseable expiry, which is how a subscription (no
 * expiry, or a renewal date) stays out of this line entirely.
 */
export function trialDaysLeft(expires: string | undefined, now = new Date()): number | null {
  if (!expires) return null;
  const end = new Date(expires).getTime();
  if (Number.isNaN(end)) return null;
  return Math.max(0, Math.ceil((end - now.getTime()) / (24 * 60 * 60 * 1000)));
}

const INTEGRATIONS_URL =
  "https://appstoreconnect.apple.com/access/integrations/api";

function resolvePath(p: string): string {
  return p.startsWith("~") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

/**
 * Run the full setup diagnosis. Reads env + the standard .p8 path, then attempts
 * a real authenticated API call so "looks configured" and "actually works" are
 * never confused.
 */
export async function runDoctor(): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. Private key (.p8) discovery / path.
  const discovered = discoverPrivateKey();
  const keyPath = process.env.ASC_PRIVATE_KEY_PATH || discovered?.path;
  if (!keyPath) {
    checks.push({
      name: "API key file (.p8)",
      status: "fail",
      detail: "No .p8 found in ~/.appstoreconnect/private_keys/ and ASC_PRIVATE_KEY_PATH is unset.",
      fix: `Create a key at ${INTEGRATIONS_URL} (role: Admin or App Manager) and download the .p8 once. Then give your agent the Issuer ID: asc_connect finds the download and files it. Or by hand: mkdir -p ~/.appstoreconnect/private_keys && mv ~/Downloads/AuthKey_*.p8 ~/.appstoreconnect/private_keys/`,
    });
  } else if (!existsSync(resolvePath(keyPath))) {
    checks.push({
      name: "API key file (.p8)",
      status: "fail",
      detail: `Path is set but the file does not exist: ${keyPath}`,
      fix: "Check the path, or move the .p8 to ~/.appstoreconnect/private_keys/ and unset ASC_PRIVATE_KEY_PATH to auto-detect it.",
    });
  } else if (!isReadablePrivateKey(resolvePath(keyPath))) {
    // Without this the file passed as found and the failure surfaced two checks
    // later as an OpenSSL decoder error blamed on "or no network" (18 Dec).
    checks.push({
      name: "API key file (.p8)",
      status: "fail",
      detail: `${keyPath} is not a readable .p8 private key.`,
      fix: `Use the AuthKey_<KeyID>.p8 file exactly as Apple downloaded it, unedited. Apple lets you download it once; if it is lost or damaged, revoke the key and create a new one at ${INTEGRATIONS_URL}.`,
    });
  } else {
    checks.push({
      name: "API key file (.p8)",
      status: "ok",
      detail: `Found ${keyPath}`,
    });
  }

  // 2. Key ID.
  // Same order as getConfig in index.ts, so this check and the running server
  // never disagree. A key picked with a file picker (the Claude Desktop bundle,
  // the plugin) or kept outside the standard folder has no ASC_KEY_ID beside
  // it; its Key ID is in the filename. Through 1.14.1 this check ignored that,
  // so a working bundle install was told "Not ready yet".
  const keyId =
    process.env.ASC_KEY_ID ||
    discovered?.keyId ||
    (keyPath ? keyIdFromPath(keyPath) : null);
  if (!keyId) {
    checks.push({
      name: "Key ID",
      status: "fail",
      detail: "No Key ID. It is normally read from the .p8 filename (AuthKey_XXXXXXXXXX.p8).",
      fix: `Keep the name Apple gave the file (AuthKey_<KeyID>.p8), or set ASC_KEY_ID to the 10-character Key ID shown next to the key at ${INTEGRATIONS_URL}.`,
    });
  } else if (!isKeyId(keyId)) {
    checks.push({ name: "Key ID", status: "fail", detail: `"${keyId}" is not a Key ID.`, fix: `${KEY_ID_FORMAT_HINT} Copy it from ${INTEGRATIONS_URL}.` });
  } else {
    checks.push({ name: "Key ID", status: "ok", detail: keyId });
  }

  // 3. Issuer ID.
  const issuerId = process.env.ASC_ISSUER_ID;
  if (!issuerId) {
    checks.push({
      name: "Issuer ID",
      status: "fail",
      detail: "ASC_ISSUER_ID is unset.",
      fix: `Copy the Issuer ID (a UUID at the top of ${INTEGRATIONS_URL}) and paste it to your agent, which saves it with asc_connect. Or run \`npx @pofky/asc-mcp init\` to generate the config.`,
    });
  } else if (!isIssuerId(issuerId)) {
    checks.push({ name: "Issuer ID", status: "fail", detail: `"${issuerId}" is not an Issuer ID.`, fix: `${ISSUER_FORMAT_HINT} Paste the right one to your agent, which saves it with asc_connect.` });
  } else {
    checks.push({ name: "Issuer ID", status: "ok", detail: issuerId });
  }

  // 4. Live authentication: only attempt if the three inputs are present.
  if (keyId && issuerId && keyPath && !checks.some((c) => c.status === "fail")) {
    try {
      clearTokenCache();
      const token = await getToken(keyId, issuerId, keyPath);
      const res = await fetch(
        "https://api.appstoreconnect.apple.com/v1/apps?limit=1",
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (res.ok) {
        checks.push({
          name: "Live connection",
          status: "ok",
          detail: "Authenticated against App Store Connect and listed apps.",
        });
      } else if (res.status === 401) {
        checks.push({
          name: "Live connection",
          status: "fail",
          detail: "Apple rejected the credentials (401).",
          fix: "Issuer ID, Key ID, or .p8 mismatch. Recheck the Issuer ID UUID and confirm the .p8 matches the Key ID. Regenerate the key if unsure.",
        });
      } else if (res.status === 403) {
        checks.push({
          name: "Live connection",
          status: "fail",
          detail: "Authenticated but not authorized (403).",
          fix: "The key's role is too low. Give it App Manager (or higher) at the Integrations page, or generate a new key with that role.",
        });
      } else if (res.status >= 500) {
        const outage = await currentAscOutage();
        checks.push({
          name: "Live connection",
          status: "fail",
          detail: `App Store Connect returned ${res.status}.`,
          fix: outage
            ? outageLine(outage)
            : "This is Apple's side, not your key. Retry in a minute; Apple's status: https://developer.apple.com/system-status/",
        });
      } else {
        checks.push({
          name: "Live connection",
          status: "fail",
          detail: `App Store Connect returned ${res.status}.`,
          fix: "Unexpected answer from Apple. Retry; if it persists, check https://developer.apple.com/system-status/ or report it at " + ISSUES_URL + ".",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checks.push({
        name: "Live connection",
        status: "fail",
        detail: `Could not sign or send the request: ${msg}`,
        fix: "The key file read fine, so this is most likely the network: check the connection and retry. If it persists, report it at " + ISSUES_URL + ".",
      });
    }
  } else {
    checks.push({
      name: "Live connection",
      status: "warn",
      detail: "Skipped: fix the credential checks above first.",
    });
  }

  // 5. License tier.
  //
  // Whether the trial can be offered here depends on whether the server is in
  // setup mode. With no credentials only asc_setup_check and asc_guide are
  // registered, so telling that user to call `asc_start_trial` names a tool
  // their client cannot see, and the agent relaying it hits "no such tool".
  const credentialsPresent = checks.every(
    (c) => c.name === "License" || c.status !== "fail",
  );
  const licenseKey = process.env.ASC_LICENSE_KEY;
  if (!licenseKey) {
    checks.push({
      name: "License",
      status: "warn",
      detail: "Free tier: the read tools (list_apps, app_details, review_status) work. The write, control and intelligence tools need Pro; most of the ones that only read work 5 times in total on this machine as a free preview.",
      fix: credentialsPresent
        ? `Run \`asc_start_trial\`: every tool ${TRIAL_TERMS}. It unlocks write/control ` +
          "(metadata, screenshots, builds, submit, IAP/subs) in this session, no restart. " +
          "Or subscribe at " + UPGRADE_URL + " and set ASC_LICENSE_KEY."
        : "Fix the credential problems above first. Once the account is connected, " +
          `\`asc_start_trial\` unlocks every tool ${TRIAL_TERMS}.`,
    });
  } else {
    const tier = await validateLicense(licenseKey);
    if (tier === "pro") {
      // A live trial also reports Pro, and saying only "all tools unlocked"
      // hides the one fact that person needs: the clock. Six trials ran out in
      // 2026 without a single conversion, and the price appeared nowhere a
      // trial user would look while they still cared. `/validate` has always
      // returned `trial` and `expires`; this reads them.
      const status = lastLicenseStatus();
      const left = status?.trial ? trialDaysLeft(status.expires) : null;
      if (left === null) {
        checks.push({ name: "License", status: "ok", detail: "Pro: all tools unlocked." });
      } else {
        const ending = left <= 2;
        checks.push({
          name: "License",
          // A warn, not an ok, in the last two days: this is the line an agent
          // relays, and nothing else in the product says the trial is nearly up.
          status: ending ? "warn" : "ok",
          detail:
            left === 0
              ? "Pro trial: all tools unlocked, and it expires today."
              : `Pro trial: all tools unlocked, ${left} day${left === 1 ? "" : "s"} left.`,
          fix: ending
            ? `To keep the write and control tools, Pro is ${PRO_PRICE}, cancel any time: ${UPGRADE_URL}. The read tools keep working either way.`
            : undefined,
        });
      }
    } else {
      // The license server says WHY, and the reasons want different answers. A
      // finished trial is not a broken key, and sending that person to look up
      // a key that is working exactly as designed both wastes their time and
      // hides the one thing they need at that moment, which is the price and
      // the link. Reproduced with an expired trial key against production.
      const reason = lastLicenseStatus()?.reason;
      const ended: Record<string, { detail: string; fix: string }> = {
        trial_expired: {
          detail: "Your free trial has ended, so the write, control and intelligence tools are locked.",
          fix: `Pro is ${PRO_PRICE}, cancel any time: ${UPGRADE_URL}. Already subscribed? Your paid key was emailed to you, and ${LICENSE_API_URL}/key sends it again.`,
        },
        canceled: {
          detail: "This subscription was cancelled and the paid period has ended.",
          fix: `Resubscribe at ${UPGRADE_URL}, or retrieve a different key at ${LICENSE_API_URL}/key.`,
        },
        // A renewal that fails to charge ends as a revocation, and this is the
        // message that customer sees. It happened on 7 September: the card was
        // declined for insufficient funds, the subscription was revoked, and the
        // generic text told a paying customer their key "did not validate",
        // which sends them to re-check a key that was never wrong instead of
        // saying a payment failed and where to fix it.
        revoked: {
          detail:
            "This subscription is no longer active. The usual cause is a renewal payment that did not go through.",
          fix: `Start it again at ${UPGRADE_URL}; you get a new key by email in seconds and swap it into the same ASC_LICENSE_KEY line. If you believe this is wrong, reply to your license email and a person will look.`,
        },
        inactive: {
          detail: "This subscription is not active right now, so the Pro tools are locked.",
          fix: `Check the card on file, or start again at ${UPGRADE_URL}. Already resubscribed? Retrieve the current key at ${LICENSE_API_URL}/key.`,
        },
        expired: {
          detail: "This license has expired.",
          fix: `Renew at ${UPGRADE_URL}, or retrieve your current key at ${LICENSE_API_URL}/key.`,
        },
      };

      const known = reason ? ended[reason] : undefined;
      // No answer at all is an outage of ours, not a finding about the key.
      if (!lastLicenseStatus()) {
        checks.push({
          name: "License",
          status: "warn",
          detail: "A license key is set, and the license server gave no verdict on it.",
          fix: `Retry once you are online. Server status: ${LICENSE_API_URL}/health`,
        });
      } else checks.push({
        name: "License",
        status: "fail",
        detail: known?.detail ?? "A license key is set but did not validate as Pro.",
        fix:
          known?.fix ??
          `Check the key, or have it emailed again at ${LICENSE_API_URL}/key.`,
      });
    }
  }

  const healthy = !checks.some((c) => c.status === "fail");
  return { checks, healthy };
}

const ICON: Record<CheckStatus, string> = { ok: "[OK]  ", warn: "[WARN]", fail: "[FAIL]" };

/** Human-readable report for the CLI and the MCP tool. */
export function formatDoctor(report: DoctorReport): string {
  const lines = ["asc-mcp setup check", "=".repeat(40), ""];
  for (const c of report.checks) {
    lines.push(`${ICON[c.status]} ${c.name}: ${c.detail}`);
    if (c.fix && c.status !== "ok") lines.push(`        Fix: ${c.fix}`);
  }
  lines.push("");
  lines.push(
    report.healthy
      ? "Ready. Try `list_apps`, then `asc_guide` (topic:overview) to see every flow."
      : "Not ready yet. Fix the [FAIL] lines above, then run this again.",
  );
  return lines.join("\n");
}

/** Whether the file parses as a private key, which is what signing needs. */
function isReadablePrivateKey(path: string): boolean {
  try {
    createPrivateKey(readFileSync(path, "utf8"));
    return true;
  } catch {
    return false;
  }
}
