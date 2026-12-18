#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ASCClient } from "./client.js";
import { explainErrorLive } from "./errors.js";
import { LICENSE_API_URL, validateLicense, clearLicenseCache, lastLicenseStatus, saveLicenseKey, savedLicenseKey, savedLicenseKeyPath } from "./license.js";
import { requestTrial } from "./trial.js";
import { registerPrompts } from "./prompts.js";
import { installSkill, uninstallSkill } from "./skill-installer.js";
import type { ASCConfig, Tier } from "./types.js";

import { listApps } from "./tools/list-apps.js";
import { appDetails } from "./tools/app-details.js";
import { reviewStatus } from "./tools/review-status.js";
import { listReviews } from "./tools/list-reviews.js";
import { salesReport } from "./tools/sales-report.js";
import { releasePreflight } from "./tools/release-preflight.js";
import { dailyBriefing } from "./tools/daily-briefing.js";
import { releaseNotes } from "./tools/release-notes.js";
import { keywordInsights } from "./tools/keyword-insights.js";
import { competitorSnapshot } from "./tools/competitor-snapshot.js";
import { metadataDiff } from "./tools/metadata-diff.js";
import { triageReviews, formatTriageForAgent } from "./tools/triage-reviews.js";
import { draftReviewResponse, formatDraftForAgent } from "./tools/draft-review-response.js";
import { updateVersionMetadata } from "./tools/update-version-metadata.js";
import { cancelSubmission, createVersion, submitForReview } from "./tools/version-control.js";
import { listBuilds, attachBuild, waitForBuild } from "./tools/builds.js";
import { uploadScreenshots } from "./tools/screenshots.js";
import { releaseVersion, managePhasedRelease } from "./tools/release-control.js";
import { listBetaGroups, assignBuildToGroup, inviteBetaTester } from "./tools/testflight.js";
import { createBetaGroup, setBetaTestInfo } from "./tools/testflight-setup.js";
import { buildAndArchive, uploadBinary, PRE_BUILD_NAMES, PRE_BUILD_COMMANDS } from "./tools/local-build.js";
import { setAgeRating } from "./tools/age-rating.js";
import { setPrivacyNutrition } from "./tools/privacy.js";
import { setEUTraderStatus } from "./tools/eu-trader.js";
import { createSubscription, createIAP } from "./tools/iap.js";
import { setIapReviewScreenshot } from "./tools/review-screenshot.js";
import { setAppMetadata, setAppPrice, setReviewContact } from "./tools/submission.js";
import { setAppAvailability } from "./tools/availability.js";
import { setupAppStoreSigning } from "./tools/signing.js";
import { registerBundleId } from "./tools/bundle-id.js";
import { ascGuide } from "./tools/guide.js";
import { runDoctor, formatDoctor, trialDaysLeft } from "./doctor.js";
import { discoverPrivateKey, keyIdFromPath, runInit, parseInitArgs, injectLicenseKey } from "./setup.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRO_PRICE, TRIAL_TERMS, UPGRADE_URL, takePreviewNotice, previewScope, previewReplyKind, EMPTY_PREVIEW_NOTE } from "./gate.js";
import { BASE_INSTRUCTIONS, instructionsFor } from "./instructions.js";
import { toolMeta, TOOL_COUNT, type ToolName, type SetupOnlyToolName } from "./tool-meta.js";
import { connectAccount, loadSavedCredentials, INTEGRATIONS_URL } from "./connect.js";

/**
 * Read from package.json rather than a literal. A hand-maintained constant
 * drifts: 1.8.6 shipped announcing itself as 1.8.5 to every client handshake,
 * so bug reports carried the wrong version.
 */
export const SERVER_VERSION: string = (() => {
  try {
    const pkg = readFileSync(join(__dirname, "..", "package.json"), "utf-8");
    return (JSON.parse(pkg) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * A plugin or bundle declares its settings as template fields, and an optional
 * field the user leaves blank can reach the process as an empty string or as
 * the literal `${user_config.asc_license_key}`. Neither is a value. Dropping
 * them here, once, before anything dispatches, means the server, `doctor` and
 * the Pro gate all see "not set" instead of a key that will not validate or a
 * path that does not exist.
 */
for (const name of Object.keys(process.env)) {
  if (!name.startsWith("ASC_")) continue;
  const value = process.env[name] ?? "";
  if (!value.trim() || value.includes("${")) delete process.env[name];
}

// The key the client itself handed over, before a saved one can stand in for
// it. `asc_start_trial` needs to know the difference: a key set in the client's
// own settings is the one that will be used after a restart, whatever this
// server saves, so a subscriber who fetches a paid key while an old one is
// still set there has to be told to replace it.
const licenseKeyFromClient = process.env.ASC_LICENSE_KEY;

// A key this server saved on this machine stands in when the client config
// carries none. The config always wins, so someone who sets a paid key by hand
// is never overruled by an older trial key on disk. Not for `init`: that
// writes whatever key it is given into a client config and announces Pro, and
// it should only do that with a key the person supplied on this run.
if (!process.env.ASC_LICENSE_KEY && process.argv[2] !== "init") {
  const saved = savedLicenseKey();
  if (saved) process.env.ASC_LICENSE_KEY = saved;
}

// The Issuer ID (and a key path outside Apple's folder) that `asc_connect`
// saved, where the client config leaves them unset. The config always wins.
loadSavedCredentials();

/**
 * Register a tool with the title and read/write hints tool-meta.ts holds for
 * it. The name is typed, so a tool with no row there does not compile.
 */
function annotated(server: McpServer) {
  return (
    name: ToolName | SetupOnlyToolName,
    description: string,
    inputSchema: z.ZodRawShape,
    handler: (...a: any[]) => any,
  ) => server.registerTool(name, { ...toolMeta(name), description, inputSchema: strictArgs(inputSchema) }, handler);
}

/**
 * Unknown arguments are refused, not dropped. Dropped, a misspelled name ran
 * the tool on its defaults: `wait_for_build` with `timeout_seconds` waited the
 * full 30 minutes, `sales_report` with `date` read yesterday (found 18 Dec).
 */
function strictArgs<T extends z.ZodRawShape>(shape: T) {
  const known = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument ${issue.keys.map((k) => `"${k}"`).join(", ")}. ${known.length ? `This tool takes: ${known.join(", ")}.` : "This tool takes no arguments."}`
        : undefined,
  });
}

const MISSING_CREDS_MESSAGE =
  "Missing App Store Connect credentials.\n\n" +
  "Fastest path: in your agent's chat, paste your Issuer ID and it calls asc_connect, which finds the downloaded .p8 and connects without a restart.\n" +
  "From a terminal: run `npx @pofky/asc-mcp init` (auto-detects your .p8, prints a paste-ready config).\n\n" +
  "Or set manually:\n" +
  "  ASC_KEY_ID       - Your API key ID (auto-detected from a .p8 in ~/.appstoreconnect/private_keys)\n" +
  "  ASC_ISSUER_ID    - Your team's issuer ID\n" +
  "  ASC_PRIVATE_KEY_PATH - Path to your .p8 (auto-detected from the standard path)\n\n" +
  "Create an API key at:\n" +
  "  https://appstoreconnect.apple.com/access/integrations/api";

function getConfig(): ASCConfig | null {
  // Auto-discover the .p8 in Apple's standard path so a dropped key + Issuer ID
  // is enough - no need to hand-set ASC_KEY_ID / ASC_PRIVATE_KEY_PATH.
  const discovered = discoverPrivateKey();
  const issuerId = process.env.ASC_ISSUER_ID;
  const privateKeyPath = process.env.ASC_PRIVATE_KEY_PATH || discovered?.path;
  // An explicit path outside the standard directory still carries its Key ID in
  // the filename Apple gave it, so derive it rather than demanding the user
  // retype what they just pointed at.
  const keyId =
    process.env.ASC_KEY_ID ||
    discovered?.keyId ||
    (privateKeyPath ? keyIdFromPath(privateKeyPath) : null);

  if (!keyId || !issuerId || !privateKeyPath) return null;

  return {
    keyId,
    issuerId,
    privateKeyPath,
    licenseKey: process.env.ASC_LICENSE_KEY,
  };
}

const SETUP_INSTRUCTIONS =
  "asc-mcp, running in SETUP MODE: it is not connected to an App Store Connect account yet. " +
  "The user needs an App Store Connect API key, which only Apple's website can create: " +
  `at ${INTEGRATIONS_URL} (Users and Access > Integrations > App Store Connect API), Generate API Key, any name, Access "App Manager", then Download (Apple allows one download). ` +
  "Then ask them to paste the Issuer ID shown above the keys list, and call asc_connect with it: it finds the downloaded .p8, files it, tests it against Apple and unlocks every tool in this session, with no config file, terminal or restart. " +
  "If they already have a key, skip straight to asking for the Issuer ID. asc_setup_check diagnoses anything that goes wrong. " +
  `Once connected, six tools work free (list apps, app details, review status and the setup tools), ten Pro read tools give 5 free calls, and the write and control tools need Pro (${PRO_PRICE}), which asc_start_trial unlocks ${TRIAL_TERMS}. ` +
  "If the user asks about price or the trial before connecting, tell them this: the trial starts in the chat once the key is connected, because it is tied to their Apple account.";

const CONNECT_HINT =
  "Fastest fix, no terminal or config file: give your agent the Issuer ID from the page above and it calls asc_connect, which finds the downloaded .p8, files it, tests it and unlocks every tool in this chat.\n" +
  `Once you are connected, you can try every tool ${TRIAL_TERMS} (just ask your agent to start the asc-mcp trial). After that Pro is ${PRO_PRICE}, and six tools stay free for good.`;

/**
 * Credential-less start: connect anyway with the two free orientation tools so
 * the client shows a working server that can explain the fix, instead of a
 * "server disconnected" with the reason buried in a log file.
 */
async function runSetupMode() {
  console.error(`asc-mcp ${SERVER_VERSION}: setup mode. ${MISSING_CREDS_MESSAGE}`);

  const server = new McpServer(
    { name: "asc-mcp", version: SERVER_VERSION },
    {
      // Tools only. Declaring `prompts` here advertised a capability this mode
      // never registers a handler for, so a client that lists prompts on
      // connect (Claude Desktop does) got `-32601 Method not found` on a server
      // whose entire job in this mode is to look healthy enough to explain the
      // fix. Setup mode has no prompts, so it must not claim any.
      capabilities: { tools: {} },
      instructions: SETUP_INSTRUCTIONS,
    },
  );

  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const tool = annotated(server);

  const setupTools = [
    tool(
      "asc_setup_check",
      "Diagnose your setup: checks the .p8 key, Key ID, Issuer ID, a LIVE authenticated connection to App Store Connect, and your license tier. For anything wrong, returns the exact fix. Run this first if something isn't working. Free.",
      {},
      async () => text(formatDoctor(await runDoctor()) + "\n\n" + CONNECT_HINT),
    ),
    tool(
      "asc_guide",
      "START HERE. Returns the exact end-to-end playbook for an App Store task, with every manual ASC-website/Xcode step that no API can do flagged inline. Free.",
      { topic: z.string().optional().describe("Which playbook. Omit for the overview + topic list.") },
      async (args: { topic?: string }) => text(await ascGuide(args as any)),
    ),
  ];

  let connecting = false;
  const connectTool = tool(
    "asc_connect",
    "Connect the user's App Store Connect account from this chat, so no config file or terminal is needed. Ask the user for their Issuer ID (the UUID above the keys list at " +
      INTEGRATIONS_URL +
      "); never invent one. It finds their downloaded AuthKey_XXXXXXXXXX.p8 (in ~/.appstoreconnect/private_keys, ~/Downloads or ~/Desktop) and moves it into ~/.appstoreconnect/private_keys, tests the pair against Apple, saves the Issuer ID in ~/.asc-mcp/credentials.json, and unlocks every tool in this session. Free.",
    {
      issuer_id: z.string().describe("The user's Issuer ID, a UUID copied from App Store Connect > Users and Access > Integrations. Ask for it; never guess."),
      key_path: z
        .string()
        .optional()
        .describe("Path to the .p8, only if it is not in ~/.appstoreconnect/private_keys, ~/Downloads or ~/Desktop, or if several were found."),
    },
    async (args: { issuer_id: string; key_path?: string }) => {
      if (connecting) return text("Already connecting. Wait for that call to finish.");
      connecting = true;
      try {
        const result = await connectAccount(args);
        // A refused connect is a failure the agent must act on, flagged like any other.
        if (!result.ok) return { ...text(result.message), isError: true };

        const config: ASCConfig = { ...result.config, licenseKey: process.env.ASC_LICENSE_KEY };
        const tier = await startupTier(config);
        // Swap the setup tools for the full set on this same connection. The
        // SDK sends tools/list_changed for each change, and a client that
        // honours it shows the new tools on its next turn.
        // Each add or remove would send its own notification (44 of them), so
        // they are held and one goes out at the end.
        const notify = server.sendToolListChanged.bind(server);
        server.sendToolListChanged = () => {};
        try {
          for (const t of setupTools) t.remove();
          connectTool.remove();
          registerFullTools(server, config, tier);
        } finally {
          server.sendToolListChanged = notify;
        }
        notify();

        const apps = result.apps === undefined ? "" : ` ${result.apps} app${result.apps === 1 ? "" : "s"} in the account.`;
        return text(
          [
            `Connected to App Store Connect with key ${config.keyId}.${apps}`,
            ...result.notes,
            result.saved
              ? "Saved in ~/.asc-mcp/credentials.json (the Issuer ID only; the key stays in its own file), so the next start connects by itself."
              : "It could not be saved on this machine, so after a restart run asc_connect again.",
            "",
            result.saved
              ? "Every tool is now available in this session. If your client still lists only the setup tools, restart it once; it will start connected. The slash-command prompts (/asc-start and the others) also appear after a restart."
              : "Every tool is now available in this session.",
            "",
            instructionsFor(tier, lastLicenseStatus()?.reason, Boolean(process.env.ASC_LICENSE_KEY) && lastLicenseStatus() === null),
          ].join("\n"),
        );
      } finally {
        connecting = false;
      }
    },
  );

  await server.connect(new StdioServerTransport());
}

async function startupTier(config: ASCConfig): Promise<Tier> {
  const tier: Tier = await validateLicense(config.licenseKey);

  if (tier === "pro") {
    // A trial says so, with the clock. This line is printed on every start and
    // is the one an agent is most likely to repeat back, so it is the cheapest
    // place in the product to tell a trial user where they are in the trial.
    const status = lastLicenseStatus();
    const left = status?.trial ? trialDaysLeft(status.expires) : null;
    console.error(
      left === null
        ? `asc-mcp ${SERVER_VERSION}: Pro license active. All tools available.`
        : `asc-mcp ${SERVER_VERSION}: Pro trial, ${left} day(s) left. All tools available. ` +
            `Keep them for ${PRO_PRICE}: ${UPGRADE_URL}`,
    );
  } else {
    // Same split as the gate: a trial or subscription that ended is refused a new
    // trial, and a key that got no answer is an outage, not the free tier.
    const after = lastLicenseStatus();
    const ended = after?.reason === "trial_expired" || after?.reason === "revoked" || after?.reason === "canceled" || after?.reason === "inactive";
    const unchecked = Boolean(process.env.ASC_LICENSE_KEY) && after === null;
    console.error(
      unchecked
        ? `asc-mcp ${SERVER_VERSION}: A license key is set and the license server gave no answer, so Pro tools are locked for now. It asks again on your next tool call.`
        : after && !after.valid && !ended && process.env.ASC_LICENSE_KEY
          ? `asc-mcp ${SERVER_VERSION}: Free tier. This license key was not recognized: have it emailed again at ${LICENSE_API_URL}/key.`
        : ended
          ? `asc-mcp ${SERVER_VERSION}: Free tier, this license has ended. Pro is ${PRO_PRICE}: ${UPGRADE_URL}`
          : `asc-mcp ${SERVER_VERSION}: Free tier. Call asc_start_trial: every tool ${TRIAL_TERMS}. Or subscribe at ${UPGRADE_URL}`,
    );
  }

  return tier;
}

async function main() {
  const config = getConfig();
  if (!config) return runSetupMode();
  const tier = await startupTier(config);

  const server = new McpServer(
    {
      name: "asc-mcp",
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
      },
      instructions: instructionsFor(tier, lastLicenseStatus()?.reason, Boolean(process.env.ASC_LICENSE_KEY) && lastLicenseStatus() === null),
    },
  );

  registerFullTools(server, config, tier);

  // --- Prompts (slash commands in Claude Desktop / Code) ---
  const prompts = registerPrompts(server);
  console.error(
    `asc-mcp: ${prompts.length} prompt(s) registered: ${prompts.map((p) => "/" + p.name).join(", ")}`,
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Sampling/Elicitation capability is only known after initialize; per-tool
  // degradation handles the mismatch (see triage_reviews + draft_review_response).
}

/**
 * Every tool of a connected server. Called by main(), and by `asc_connect` in
 * setup mode on the server that is already talking to the client: the SDK then
 * sends tools/list_changed, so the full set appears without a restart.
 */
function registerFullTools(server: McpServer, config: ASCConfig, initialTier: Tier): void {
  const client = new ASCClient(config);
  // Mutable on purpose. `asc_start_trial` reassigns it, and every tool closure
  // below reads it at call time, so a trial started mid-conversation unlocks the
  // running session with no config reload and no client restart. Sending someone
  // away to restart their agent at the exact moment they agreed to try the thing
  // is how you lose them.
  let tier: Tier = initialTier;

  // --- Free tools ---

  const tool = annotated(server);

  /**
   * `tier` was decided once, at startup. A key that got no answer then stayed on
   * the free path for the whole session after the server came back: a subscriber
   * was counted down free calls and offered a trial. So a key with no verdict asks
   * again, at most this often, and any verdict reached since startup is adopted.
   */
  const LICENSE_RETRY_MS = 30_000;
  let lastLicenseRetry = 0;
  /**
   * A key saved to ~/.asc-mcp/license.json after this server started (pasted by
   * hand from the subscription email, or saved by another session) used to be
   * ignored until the client reconnected the server, so a subscriber stayed on
   * the free tier with nothing saying why. Found shipping a test app, 2026-11-14.
   * The client config still wins: the saved file is read only when it sets none.
   */
  let keyAtLastCheck = process.env.ASC_LICENSE_KEY;
  async function refreshTier(): Promise<void> {
    if (tier === "pro") return;
    if (!licenseKeyFromClient) {
      const saved = savedLicenseKey();
      if (saved) process.env.ASC_LICENSE_KEY = saved;
    }
    const key = process.env.ASC_LICENSE_KEY;
    if (!key) return;
    if (key !== keyAtLastCheck) {
      // A different key: the verdict held in memory is about the old one.
      keyAtLastCheck = key;
      clearLicenseCache();
      lastLicenseRetry = 0;
    }
    if (lastLicenseStatus() === null && Date.now() - lastLicenseRetry >= LICENSE_RETRY_MS) {
      lastLicenseRetry = Date.now();
      tier = await validateLicense(key);
    } else if (lastLicenseStatus()?.valid && lastLicenseStatus()?.tier === "pro") {
      tier = "pro";
    }
  }

  /** Wrap a tool handler so API errors return messages instead of crashing. */
  function safe(fn: (...a: any[]) => Promise<string>) {
    // Each call runs in its own preview scope, so a preview the gate grants
    // inside it is reported on this reply and no other.
    return (...a: any[]) =>
      previewScope.run({ grant: null }, async () => {
        try {
          await refreshTier();
          const body = await fn(...a);
          // Only ever non-null for a free-tier call the gate let through as a
          // preview. A Pro reply is returned exactly as the tool produced it.
          const preview = takePreviewNotice();
          // A reply the tool itself reports as failed is flagged the same way
          // as a thrown error, so the client and the agent both see a failure.
          const failed = previewReplyKind(body) === "failed";
          if (!preview) return { content: [{ type: "text" as const, text: body }], ...(failed ? { isError: true } : {}) };
          // A failed or empty reply is not a look at the product, so the
          // preview call is given back. See previewReplyKind in src/gate.ts.
          const kind = previewReplyKind(body);
          if (kind !== "answer") preview.refund();
          const text = kind === "answer" ? body + preview.footer : kind === "empty" ? body + EMPTY_PREVIEW_NOTE : body;
          return { content: [{ type: "text" as const, text }], ...(failed ? { isError: true } : {}) };
        } catch (err) {
          // A preview call that failed is given back: a wrong app id or an
          // Apple outage should not spend it.
          takePreviewNotice()?.refund();
          return { content: [{ type: "text" as const, text: await explainErrorLive(err) }], isError: true };
        }
      });
  }

  tool(
    "asc_guide",
    "START HERE. Returns the exact end-to-end playbook for an App Store task, with every manual ASC-website/Xcode step that no API can do flagged inline. Call with topic to orient before any multi-step flow. Free.",
    {
      topic: z
        .string()
        .optional()
        .describe("Which playbook: overview, setup, first-app, update, screenshots, iap, subscriptions, reviews, testflight, binary or limitations. Omit for the overview."),
    },
    safe((args) => ascGuide(args)),
  );

  tool(
    "asc_setup_check",
    "Diagnose your setup: checks the .p8 key, Key ID, Issuer ID, a LIVE authenticated connection to App Store Connect, and your license tier. For anything wrong, returns the exact fix. Run this first if something isn't working. Free.",
    {},
    safe(async () => formatDoctor(await runDoctor())),
  );

  server.registerTool(
    "asc_start_trial",
    {
      ...toolMeta("asc_start_trial"),
      description:
        `Start a free 7-day Pro trial, no credit card, unlocking all ${TOOL_COUNT} tools including the full write/control plane. Call this when a Pro tool is refused and the user wants to proceed, and also when they ask for something only a Pro tool can do (editing metadata, screenshots, builds, TestFlight, IAP, submitting, releasing, preflight, briefings, keyword or review intelligence) before you hit the refusal. Either way, ask for their email address first and never invent one. The trial activates in THIS session immediately, so you can retry the tool that was blocked without any restart. Free.`,
      inputSchema: strictArgs({
        email: z
          .string()
          .describe(
            "The user's email address. Required: the trial key is sent there so they still have it later. Ask the user for it; never invent one. Tell them what the request stores: this address, a one-way hash of their Issuer ID, the trial key with its start and end dates, and which tool they started from. Tell them the address gets the key, one reminder shortly before the trial ends and one note after it, and that each has an unsubscribe link or they can reply stop. Tell them it also saves the key on this machine (~/.asc-mcp/license.json) and adds it to any existing asc-mcp entry in their MCP client configs, leaving a .bak copy of each file it edits. All of it is deletable at https://asc-mcp-license.remewdy.workers.dev/delete (policy: https://asc-mcp-license.remewdy.workers.dev/privacy).",
          ),
        tool: z
          .string()
          .optional()
          .describe("The tool whose gate prompted this, e.g. submit_for_review."),
      }),
    },
    async (args: { email: string; tool?: string }) => {
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

      // Gate on *why* the tier is pro, not on the tier. A live trial also reads
      // as pro, and refusing on that would leave a trial user with no way to ask
      // how long they have left. Only a real subscription short-circuits.
      const status = lastLicenseStatus();
      if (tier === "pro" && status?.valid && !status.trial) {
        return text(
          "A paid Pro subscription is already active on this server. There is nothing to trial; every tool is unlocked.",
        );
      }

      const result = await requestTrial({
        issuerId: config.issuerId,
        email: args.email,
        tool: args.tool,
      });

      if (!result.ok) {
        // A call that could not be answered (bad input, no network, an
        // unreadable reply) is a failure: flagged like every other one, and it
        // names who acts next. A refusal the server chose (a spent trial, a
        // paid address) is an answer with a price, like the gate, and is not.
        const failed = /^(bad_request|network|bad_response|http_\d+)$/.test(result.error);
        const next =
          result.error === "bad_request" && /email/i.test(result.message) && !/\bNext:/.test(result.message)
            ? "\n\nNext: ask the user for their email address, then call asc_start_trial again. Never invent one."
            : "";
        return {
          ...text(
            result.message + next + (result.checkout_url ? `\n\nSubscribe: ${result.checkout_url}` : ""),
          ),
          ...(failed ? { isError: true } : {}),
        };
      }

      // Unlock the running session. The closures above read `tier` at call time,
      // so the tool that was just refused works on the very next call.
      tier = "pro";
      process.env.ASC_LICENSE_KEY = result.key;
      clearLicenseCache();

      // Two places, on purpose. The client config is where someone looks for
      // the key and what carries it to a reinstall; the file in ~/.asc-mcp is
      // what makes it survive a restart in a client whose config this cannot
      // find or edit. Either alone has left people on the free tier.
      const { updated, skipped } = injectLicenseKey(result.key);
      const savedLocally = saveLicenseKey(result.key);
      // Where the key goes by hand, for this kind of install. A one-click
      // install has no server block in any client config file: Claude Desktop
      // keeps an extension's settings in its own registry, and a plugin keeps
      // them in the plugin's options. Telling either to hand-edit JSON sends
      // them looking for a file that does not exist. The manifests set
      // ASC_INSTALL so the populations can be told apart.
      const whereByHand =
        process.env.ASC_INSTALL === "mcpb"
          ? "Claude Settings > Extensions > asc-mcp > Configure > License key, then Save."
          : process.env.ASC_INSTALL === "plugin"
            ? "the License key option in the asc-mcp plugin's settings."
            : "the ASC_LICENSE_KEY line in your client's MCP config.";
      // A key the client supplies always wins over the saved file. If one is
      // set there, is not this key, and no config was rewritten, the next
      // session starts on the old key: for a subscriber replacing a trial key,
      // that is the free tier, after being told the key was saved.
      // A bundle or a plugin keeps its key where no config edit reaches, so for
      // those a rewritten config elsewhere (a Cursor file, say) changes nothing
      // about which key this client starts with.
      const clientKeyOutOfReach =
        process.env.ASC_INSTALL === "mcpb" || process.env.ASC_INSTALL === "plugin";
      const staleClientKey =
        Boolean(licenseKeyFromClient) &&
        licenseKeyFromClient !== result.key &&
        (clientKeyOutOfReach || !updated.length);
      const staleWarning = `A different key is set in your client's own settings, and that one is used after a restart. Replace it with the key above: ${whereByHand}`;
      const inWorkingDir = updated.filter((path) => path === join(process.cwd(), ".mcp.json"));
      const persistence = updated.length
        ? `Saved to ${updated.join(", ")} (backup alongside)` +
          (savedLocally ? ` and to ${savedLicenseKeyPath()}` : "") +
          (staleClientKey ? `. ${staleWarning}` : ", so it survives a restart.") +
          (inWorkingDir.length
            ? ` ${inWorkingDir.join(", ")} is in this project folder and is often committed: keep the key and the .bak out of version control.`
            : "")
        : savedLocally
          ? `Saved on this machine in ${savedLicenseKeyPath()}` +
            (staleClientKey
              ? `. ${staleWarning}`
              : ", so it survives a restart. To use it on another machine, set ASC_LICENSE_KEY there.")
          : "It could not be saved on this machine. To keep it after a restart, set it in " + whereByHand;

      return text(
        [
          result.subscription
            ? // Deliberately says nothing about replacing a trial key. Most
              // subscribers never trialled at all (every live subscription has
              // a null trial_fingerprint), and telling those people their trial
              // key was swapped out describes a key they never had.
              "You already subscribed, so this is your paid license key, not a trial."
            : result.already_started
              ? `Trial already running: ${result.days_remaining} day(s) left.`
              : `Pro trial started. ${result.days_remaining} day(s), no card, nothing to cancel.`,
          "",
          `License key: ${result.key}`,
          persistence,
          skipped.length ? `Left untouched: ${skipped.join(", ")}` : "",
          "",
          `All ${TOOL_COUNT} tools are unlocked in this session right now. Retry what you were doing.`,
          result.subscription
            ? "Stored: a one-way hash of your Issuer ID against your subscription, so nobody else can " +
              "fetch this key with your email. Policy at https://asc-mcp-license.remewdy.workers.dev/privacy"
            : "Stored: your email, a one-way hash of your Issuer ID, the trial key with its start and " +
              "end dates, and the tool you started from. Your email is used to send the key, one " +
              "reminder shortly before the trial ends and one note after it; each has an unsubscribe " +
              "link, or reply stop. Delete everything at https://asc-mcp-license.remewdy.workers.dev/delete , " +
              "policy at https://asc-mcp-license.remewdy.workers.dev/privacy",
          result.subscription || !result.checkout_url
            ? ""
            : `When the trial ends, Pro is ${PRO_PRICE}: ${result.checkout_url}`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  );

  tool(
    "list_apps",
    "List all apps in your App Store Connect account with name, bundle ID, SKU and App ID.",
    { limit: z.number().optional().describe("Max apps to return (default 50, max 200)") },
    safe((args) => listApps(client, args)),
  );

  tool(
    "app_details",
    "Get detailed info about an app: recent versions with release state and copyright, and the newest version's App Review contact (name, phone, email, demo account), so another app can reuse the account's real answers.",
    { app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID (use list_apps to find it)") },
    safe((args) => appDetails(client, args)),
  );

  tool(
    "review_status",
    "Check the current App Store review status - in review, waiting, approved, or rejected.",
    { app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID") },
    safe(async (args) => {
      // A trial started in this session leaves the status empty (asc_start_trial
      // clears it), so fill it before deciding whether the trial note applies.
      const key = process.env.ASC_LICENSE_KEY;
      if (key && !lastLicenseStatus()) await validateLicense(key).catch(() => undefined);
      return reviewStatus(client, args, lastLicenseStatus);
    }),
  );

  // --- Pro tools (gated) ---

  tool(
    "list_reviews",
    "List customer reviews for an app. Filter by rating. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      rating: z.number().min(1).max(5).optional().describe("Filter by star rating (1-5)"),
      limit: z.number().optional().describe("Max reviews (default 20, max 100)"),
      sort: z.enum(["newest", "oldest", "rating_high", "rating_low"]).optional()
        .describe("Sort order (default: newest)"),
    },
    safe((args) => listReviews(client, args, tier)),
  );

  tool(
    "sales_report",
    "Download sales/downloads summary. Shows units, proceeds, territory. Pro feature.",
    {
      vendor_number: z.string().optional()
        .describe("Vendor number (8-9 digits) from App Store Connect > Sales and Trends. Omit to be told where to find it."),
      frequency: z.enum(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]).optional()
        .describe("Report frequency (default: DAILY)"),
      report_date: z.string().optional()
        .describe("Date in YYYY-MM-DD (daily) or YYYY-MM (monthly). Default: yesterday."),
    },
    safe((args) => salesReport(client, args, tier)),
  );

  // --- Intelligence tools (Pro) ---

  tool(
    "release_preflight",
    "Pre-submission audit: metadata, screenshots, build, price, contact, products, and whether the support, privacy and terms links actually load. With project_path, also privacy manifests, required-reason APIs, listed SDKs and purpose strings, read locally. Every rule ends in PASS, WARN, FAIL or UNKNOWN, and any UNKNOWN withholds the clean verdict; project files are checked only with project_path. Fix each FAIL with the tool it names, then re-run. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      project_path: z.string().optional().describe("Local folder of the app's Xcode project. Optional. Read only, nothing from it is executed or sent anywhere. Omit to audit the App Store Connect record alone."),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Audit one platform. Default: every platform with a version in progress."),
    },
    safe((args) => releasePreflight(client, args, tier)),
  );

  tool(
    "daily_briefing",
    "Morning briefing across all apps: version status, recent reviews, rejections, action items. One call for full situational awareness. Pro feature.",
    { days: z.number().optional().describe("Look back N days for reviews (default 3)") },
    safe((args) => dailyBriefing(client, args, tier)),
  );

  tool(
    "release_notes",
    "Extract git commits since last tag and return structured data for writing App Store 'What's New' text. Categorizes changes and provides writing guidelines. Pro feature.",
    {
      project_path: z.string().optional().describe("Path to git project (default: current directory)"),
      since_tag: z.string().optional().describe("Git tag to diff from (default: latest tag)"),
      max_commits: z.number().optional().describe("Max commits to include (default 50, at most 500)"),
    },
    safe((args) => releaseNotes(args, tier)),
  );

  tool(
    "keyword_insights",
    "Analyze your app's keywords against search competition. Shows difficulty, competing apps, and budget usage. Uses iTunes Search API. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      extra_keywords: z.string().optional().describe("Extra comma-separated keywords to analyze beyond current metadata"),
    },
    safe((args) => keywordInsights(client, args, tier)),
  );

  tool(
    "competitor_snapshot",
    "Look up any app on the App Store: ratings, reviews, version, price, category, release notes. Search by name or App Store ID. Pro feature.",
    {
      query: z.string().describe('App name (e.g. "Medisafe") or numeric App Store ID'),
      country: z.string().optional().describe("Two-letter country code (default: us)"),
    },
    safe((args) => competitorSnapshot(args, tier)),
  );

  tool(
    "metadata_diff",
    "Compare metadata between your live and pending app versions. Shows what changed in descriptions, keywords, and release notes across locales. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
    },
    safe((args) => metadataDiff(client, args, tier)),
  );

  // --- Sampling-powered tools (Pro) ---
  server.registerTool(
    "triage_reviews",
    {
      ...toolMeta("triage_reviews"),
      description:
        "Pull recent App Store reviews and use MCP Sampling to cluster them into 3 to 5 themes with counts, representative quotes, and action buckets (bug, missing_feature, pricing, ux, content). Sampling uses your own MCP client's model, so there is no extra cost from this server. Pro feature.",
      inputSchema: strictArgs({
        app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
        rating: z.number().min(1).max(5).optional().describe("Filter by star rating (1 to 5). Omit for all."),
        limit: z.number().min(1).max(30).optional().describe("Max reviews (default 30, hard cap 30)"),
        days: z.number().min(1).max(90).optional().describe("Look-back window in days (default 30)"),
      }),
    },
    async (args) => {
      try {
        const result = await triageReviews(server, client, args, tier);
        return {
          content: [{ type: "text" as const, text: formatTriageForAgent(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: await explainErrorLive(err) }], isError: true };
      }
    },
  );

  server.registerTool(
    "draft_review_response",
    {
      ...toolMeta("draft_review_response"),
      description:
        "Draft a public reply to a single App Store review via MCP Sampling, in the review's locale. Uses Elicitation (if your client supports it) to ask for tone. NEVER auto-posts. Always returns a draft that you must post via App Store Connect yourself. Pro feature.",
      inputSchema: strictArgs({
        app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
        review_id: z.string().min(1).describe("Customer review ID (from list_reviews)"),
        tone: z.enum(["apologetic", "factual", "promotional", "curious"]).optional()
          .describe("Tone; if omitted and the client supports Elicitation, the user will be asked interactively."),
        include_support_link: z.boolean().optional()
          .describe("Mention that users can reach support (no phone/email, per Apple guideline 1.2)."),
        context_note: z.string().max(500).optional()
          .describe("Optional context to weave in (e.g. 'fix ships in v2.5')."),
      }),
    },
    async (args) => {
      try {
        const result = await draftReviewResponse(server, client, args, tier);
        return {
          content: [{ type: "text" as const, text: formatDraftForAgent(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: await explainErrorLive(err) }], isError: true };
      }
    },
  );

  // --- Control / write tools (Pro, gated) ---

  tool(
    "update_version_metadata",
    "Edit App Store metadata on the editable version: description, keywords, what's-new, promotional text, marketing/support/privacy-policy URLs, plus app name and subtitle. Validates Apple character limits before writing. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Which version, needed only when this app has versions in progress on more than one platform."),
      locale: z.string().optional().describe("Locale to edit (e.g. en-US). Default: first/primary locale."),
      description: z.string().optional().describe("App description (max 4000 chars)"),
      keywords: z.string().optional().describe("Comma-separated keywords (max 100 chars total)"),
      whats_new: z.string().optional().describe("What's New / release notes (max 4000 chars)"),
      promotional_text: z.string().optional().describe("Promotional text (max 170 chars)"),
      marketing_url: z.string().optional().describe("Marketing URL"),
      support_url: z.string().optional().describe("Support URL"),
      name: z.string().optional().describe("App name (max 30 chars)"),
      subtitle: z.string().optional().describe("App subtitle (max 30 chars)"),
      privacy_policy_url: z.string().optional().describe("Privacy policy URL (shown on the App Store listing)"),
    },
    safe((args) => updateVersionMetadata(client, args, tier)),
  );

  tool(
    "create_version",
    "Create a new editable App Store version to prepare your next release. Needs confirm:true, because Apple only allows deleting an app's very first version, so this cannot be undone. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      version_string: z.string().describe("Version number, e.g. 2.5.0"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Platform (default IOS)"),
      copyright: z.string().optional().describe("Copyright line, e.g. 2026 Your Company"),
      confirm: z.boolean().optional().describe("Required. Creating a version on a live app record cannot be undone."),
    },
    safe((args) => createVersion(client, args, tier)),
  );

  tool(
    "submit_for_review",
    "Submit the editable version to Apple App Review. First submits any READY_TO_SUBMIT in-app purchases/subscriptions, then the version. If the app's FIRST in-app purchase is detected (which Apple requires be bundled with the version in the website), it ABORTS without submitting and returns the manual steps, so nothing is orphaned. Outward-facing action: requires confirm:true. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Platform (default IOS)"),
      confirm: z.boolean().optional().describe("Must be true to actually submit to App Review."),
    },
    safe((args) => submitForReview(client, args, tier)),
  );

  tool(
    "cancel_submission",
    "Withdraw the app's submission that is waiting for or in App Review, so the version is editable again (swap the build, fix metadata) and can be resubmitted. Outward-facing: requires confirm:true. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Needed only when more than one platform has a submission open"),
      confirm: z.boolean().optional().describe("Must be true to actually withdraw the submission."),
    },
    safe((args) => cancelSubmission(client, args, tier)),
  );

  tool(
    "list_builds",
    "List recent builds for an app with processing state (VALID = ready to use). Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      limit: z.number().optional().describe("Max builds (default 10, max 50)"),
    },
    safe((args) => listBuilds(client, args, tier)),
  );

  tool(
    "wait_for_build",
    "Poll until an uploaded build finishes processing (VALID), so the ship flow is one call. Pass build_number (the CFBundleVersion upload_binary names) right after an upload: Apple lists a new upload only after a few minutes, so the newest listed build can be an older one. Blocks for up to 30 minutes by default; if you should not hold the session that long, call list_builds yourself instead. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      build_number: z.string().optional().describe("The build's CFBundleVersion, e.g. \"2\". Waits for that build to be listed and processed. Omit to take the newest listed build."),
      max_wait_seconds: z.number().optional().describe("Max seconds to wait (default 1800, cap 3600)"),
      poll_seconds: z.number().optional().describe("Seconds between polls (default 30, min 10)"),
    },
    safe((args) => waitForBuild(client, args, tier)),
  );

  tool(
    "attach_build",
    "Attach a build to the editable version (defaults to the newest processed build). Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Which version, needed only when this app has versions in progress on more than one platform."),
      build_id: z.string().optional().describe("Specific build ID (from list_builds). Omit for newest VALID build."),
    },
    safe((args) => attachBuild(client, args, tier)),
  );

  tool(
    "upload_screenshots",
    "Upload screenshots to a version localization for a device display type (e.g. APP_IPHONE_67). Handles Apple's reserve/upload/commit flow, refuses pixel sizes the display type does not accept, and reports Apple's processing state. replace:true (with confirm:true) clears the set first. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Which version, needed only when this app has versions in progress on more than one platform."),
      display_type: z.string().describe("Device display type, e.g. APP_IPHONE_67, APP_IPHONE_65, APP_IPAD_PRO_3GEN_129"),
      files: z.array(z.string()).describe("Absolute paths to PNG/JPEG screenshot files, in order"),
      locale: z.string().optional().describe("Locale (e.g. en-US). Default: first/primary locale."),
      replace: z.boolean().optional().describe("Delete the screenshots already in this display type's set before uploading. Needs confirm:true."),
      confirm: z.boolean().optional().describe("Required with replace:true, because it deletes live listing screenshots."),
    },
    safe((args) => uploadScreenshots(client, args, tier)),
  );

  tool(
    "release_version",
    "Release an approved version (state PENDING_DEVELOPER_RELEASE) to the public App Store. Outward-facing: requires confirm:true. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      confirm: z.boolean().optional().describe("Must be true to actually release."),
    },
    safe((args) => releaseVersion(client, args, tier)),
  );

  tool(
    "manage_phased_release",
    "Control the 7-day phased rollout: start, pause, resume, or complete (release to 100%). Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      action: z.enum(["start", "pause", "resume", "complete"]).describe("Phased release action"),
      confirm: z.boolean().optional().describe("Required. These change how a live version reaches the public; complete is irreversible."),
    },
    safe((args) => managePhasedRelease(client, args, tier)),
  );

  tool(
    "list_beta_groups",
    "List TestFlight beta groups for an app. Pro feature.",
    { app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID") },
    safe((args) => listBetaGroups(client, args, tier)),
  );

  tool(
    "assign_build_to_group",
    "Assign a build to a TestFlight beta group so testers can install it (defaults to newest processed build). Needs confirm:true: Apple notifies every tester immediately and the notification cannot be recalled. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      group_id: z.string().describe("Beta group ID (from list_beta_groups)"),
      build_id: z.string().optional().describe("Specific build ID. Omit for newest VALID build."),
      confirm: z.boolean().optional().describe("Required. Every tester in the group is notified immediately."),
    },
    safe((args) => assignBuildToGroup(client, args, tier)),
  );

  tool(
    "invite_beta_tester",
    "Add a tester to a beta group. External group: invites any email. Internal group: adds an App Store Connect user on the account, matched by email. Needs confirm:true: Apple emails a real person from your account and it cannot be recalled. Pro feature.",
    {
      group_id: z.string().describe("Beta group ID (from list_beta_groups)"),
      email: z.string().describe("Tester email address"),
      first_name: z.string().optional().describe("Tester first name"),
      last_name: z.string().optional().describe("Tester last name"),
      confirm: z.boolean().optional().describe("Required. Sends a real email to this address, immediately."),
    },
    safe((args) => inviteBetaTester(client, args, tier)),
  );

  tool(
    "create_beta_group",
    "Create a TestFlight beta group (internal = your own App Store Connect users, external = email invitees). Idempotent by name: a group with that name on the app is returned, not duplicated. Without confirm:true it only checks and says what it would create. Add testers with invite_beta_tester (internal groups take App Store Connect users on the account). Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      name: z.string().describe("Group name, e.g. Internal"),
      internal: z.boolean().describe("true for an internal group, false for external. No default: they are different products."),
      has_access_to_all_builds: z.boolean().optional().describe("Give the group every build automatically. Omit to leave Apple's default."),
      confirm: z.boolean().optional().describe("Required to create. Without it the tool only previews."),
    },
    safe((args) => createBetaGroup(client, args, tier)),
  );

  tool(
    "set_beta_test_info",
    "Set TestFlight test information: beta app info (feedback email, description, marketing URL, privacy policy URL), the build's What to Test, and the Beta App Review contact. Every value is an input, none is invented. Creates or updates per locale. Without confirm:true it only previews. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      locale: z.string().optional().describe("Locale such as en-US. Omit to use the app's primary locale."),
      feedback_email: z.string().optional().describe("Where testers send feedback"),
      description: z.string().optional().describe("Beta app description shown in TestFlight"),
      marketing_url: z.string().optional().describe("https URL with information about the app"),
      privacy_policy_url: z.string().optional().describe("https URL of the privacy policy"),
      whats_new: z.string().optional().describe("What to Test for one build. Needs build_id."),
      build_id: z.string().optional().describe("Build ID for whats_new (from list_builds)"),
      review_contact_first_name: z.string().optional().describe("Beta App Review contact first name"),
      review_contact_last_name: z.string().optional().describe("Beta App Review contact last name"),
      review_contact_email: z.string().optional().describe("Beta App Review contact email"),
      review_contact_phone: z.string().optional().describe("Beta App Review contact phone, with country code"),
      review_notes: z.string().optional().describe("Notes for Beta App Review"),
      confirm: z.boolean().optional().describe("Required to write. Without it the tool only previews."),
    },
    safe((args) => setBetaTestInfo(client, args, tier)),
  );

  tool(
    "build_and_archive",
    "Build, archive, and export a signed .ipa via xcodebuild (requires Xcode on this Mac). Needs a scheme and an ExportOptions.plist. Projects generated by xcodegen or tuist must be generated first: pass pre_build. Runs no other command of its own, but building runs the project's own build scripts and generator hooks, so build only projects you trust. Returns the .ipa this export produced. Pro feature.",
    {
      project_path: z.string().describe("Path to .xcodeproj or .xcworkspace"),
      scheme: z.string().describe("Xcode scheme to build"),
      export_options_plist: z.string().describe("Path to ExportOptions.plist (method app-store-connect)"),
      workspace: z.boolean().optional().describe("Set true if project_path is a .xcworkspace"),
      configuration: z.string().optional().describe("Build configuration (default Release)"),
      output_dir: z.string().optional().describe("Output directory (default ./build). Each export goes into its own export-<timestamp> folder inside it."),
      pre_build: z.enum(PRE_BUILD_NAMES).optional().describe(`Generator to run first in the project's folder: ${PRE_BUILD_NAMES.map((n) => `"${n}" runs ${PRE_BUILD_COMMANDS[n].join(" ")}`).join(", ")}. Required for generated projects.`),
      pre_build_command: z.array(z.string()).optional().describe("Removed. Use pre_build. Any value other than one of pre_build's exact commands is refused and nothing runs."),
    },
    safe((args) => buildAndArchive(args, tier)),
  );

  tool(
    "upload_binary",
    "Upload a signed .ipa to App Store Connect via altool, using your API key. Outward-facing: requires confirm:true. Pro feature.",
    {
      ipa_path: z.string().describe("Absolute path to the .ipa to upload"),
      platform: z.string().optional().describe("Platform: ios, macos, or tvos (default ios)"),
      confirm: z.boolean().optional().describe("Must be true to actually upload."),
    },
    safe((args) => uploadBinary({ keyId: config.keyId, issuerId: config.issuerId }, args, tier)),
  );

  tool(
    "set_age_rating",
    "Set the app's age-rating content declarations (Apple computes 4+/9+/13+/16+/18+; the reply lists every value written, including defaults for keys you did not pass). Pass a declarations map, e.g. { medicalOrTreatmentInformation: \"INFREQUENT_OR_MILD\" }. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      declarations: z
        .record(z.string(), z.union([z.string(), z.boolean()]))
        .describe("Map of declaration key to value. Frequency keys take NONE/INFREQUENT_OR_MILD/FREQUENT_OR_INTENSE (also INFREQUENT/FREQUENT for the few keys Apple uses those on); capability keys take true/false."),
    },
    safe((args) => setAgeRating(client, args, tier)),
  );

  tool(
    "set_privacy_nutrition",
    "Configure the App Privacy nutrition label. Apple does not expose this via API; returns the exact steps + deep link. Pass data_not_collected:true for the 'Data Not Collected' path. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      data_not_collected: z.boolean().optional().describe("Set true if the app collects no data at all."),
    },
    safe((args) => setPrivacyNutrition(args, tier)),
  );

  tool(
    "set_eu_trader_status",
    "Declare EU Digital Services Act trader status. Not API-addressable; returns the exact steps + deep link. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
    },
    safe((args) => setEUTraderStatus(args, tier)),
  );

  tool(
    "create_subscription",
    "Create (idempotently) an auto-renewable subscription inside a group, with USA price and an optional free trial. Sets territory availability automatically. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      group_reference_name: z.string().describe("Subscription group reference name (created if absent)"),
      group_display_name: z.string().describe("Customer-facing group name"),
      product_id: z.string().describe("Subscription product ID, e.g. com.app.plus.monthly"),
      reference_name: z.string().describe("Internal reference name"),
      display_name: z.string().describe("Customer-facing name (max 30 chars)"),
      description: z.string().describe("Customer-facing description (max 45 chars)"),
      period: z.enum(["ONE_WEEK", "ONE_MONTH", "TWO_MONTHS", "THREE_MONTHS", "SIX_MONTHS", "ONE_YEAR"]).describe("Billing period"),
      price_usd: z.number().describe("USA price in dollars, e.g. 4.99"),
      free_trial: z
        .enum(["THREE_DAYS", "ONE_WEEK", "TWO_WEEKS", "ONE_MONTH", "TWO_MONTHS", "THREE_MONTHS", "SIX_MONTHS", "ONE_YEAR"])
        .optional()
        .describe("Free-trial length. Omit for no trial."),
      locale: z.string().optional().describe("Localization locale (default en-US)"),
      group_level: z.number().optional().describe("Rank within the group (1 = top tier; default 1). Higher-value plans get a lower number."),
      family_sharable: z.boolean().optional().describe("Allow Family Sharing of this subscription (default false)."),
      review_note: z.string().optional().describe("Notes for App Review: how to reach the paywall, test instructions"),
      confirm: z.boolean().optional().describe("Required. This creates a real product on your App Store Connect account."),
    },
    safe((args) => createSubscription(client, args, tier)),
  );

  tool(
    "create_iap",
    "Create (idempotently) a one-time in-app purchase (non-consumable or consumable) with USA price. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      product_id: z.string().describe("IAP product ID, e.g. com.app.lifetime"),
      reference_name: z.string().describe("Internal reference name"),
      display_name: z.string().describe("Customer-facing name (max 30 chars)"),
      description: z.string().describe("Customer-facing description (max 45 chars)"),
      type: z.enum(["NON_CONSUMABLE", "CONSUMABLE"]).describe("Purchase type"),
      price_usd: z.number().describe("USA price in dollars, e.g. 59.99"),
      locale: z.string().optional().describe("Localization locale (default en-US)"),
      family_sharable: z.boolean().optional().describe("Allow Family Sharing of this purchase (default false)."),
      review_note: z.string().optional().describe("Notes for App Review: how to reach the paywall, test instructions"),
      confirm: z.boolean().optional().describe("Required. This creates a real product on your App Store Connect account."),
    },
    safe((args) => createIAP(client, args, tier)),
  );

  tool(
    "set_iap_review_screenshot",
    "Upload the App Review screenshot a subscription or in-app purchase needs to leave MISSING_METADATA. Resolves the product by product_id automatically. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      product_id: z.string().describe("Product ID of the subscription or IAP"),
      file: z.string().describe("Absolute path to a PNG/JPEG review screenshot"),
    },
    safe((args) => setIapReviewScreenshot(client, args, tier)),
  );

  tool(
    "set_app_metadata",
    "Set submission-required app basics: primary/secondary category (appCategory ids like HEALTH_AND_FITNESS), copyright, content-rights declaration, and export compliance (encryption). Each applied only if provided. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Which version, needed only when this app has versions in progress on more than one platform."),
      primary_category: z.string().optional().describe("Primary appCategory id, e.g. HEALTH_AND_FITNESS"),
      secondary_category: z.string().optional().describe("Secondary appCategory id"),
      copyright: z.string().optional().describe("Copyright line, e.g. 2026 Povilas Konopackas"),
      content_rights: z
        .enum(["DOES_NOT_USE_THIRD_PARTY_CONTENT", "USES_THIRD_PARTY_CONTENT"])
        .optional()
        .describe("Content-rights declaration"),
      uses_non_exempt_encryption: z
        .boolean()
        .optional()
        .describe("Export compliance: true if the app uses non-exempt encryption (most apps: false)"),
    },
    safe((args) => setAppMetadata(client, args, tier)),
  );

  tool(
    "set_app_price",
    "Set the app's base price by creating its price schedule (USA base, auto-equalized). price_usd: 0 for free. Required before submission. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      price_usd: z.number().describe("0 for a free app, or a USA price tier in dollars"),
      confirm: z.boolean().optional().describe("Needed only to change a price this app already has: it applies to everyone buying from now on."),
    },
    safe((args) => setAppPrice(client, args, tier)),
  );

  tool(
    "set_review_contact",
    "Set the App Review contact and optional demo account on the editable version. Required before submission. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      platform: z.enum(["IOS", "MAC_OS", "TV_OS", "VISION_OS"]).optional().describe("Which version, needed only when this app has versions in progress on more than one platform."),
      first_name: z.string().describe("Contact first name"),
      last_name: z.string().describe("Contact last name"),
      phone: z.string().describe("Contact phone (with country code)"),
      email: z.string().describe("Contact email"),
      notes: z.string().optional().describe("Notes for App Review (how to test, etc.)"),
      demo_account_name: z.string().optional().describe("Demo account username, if the app needs a login"),
      demo_account_password: z.string().optional().describe("Demo account password"),
      demo_account_required: z
        .boolean()
        .optional()
        .describe("Pass false to declare that no demo account is needed. Omit to leave the existing setting alone; passing demo_account_name sets it to true."),
    },
    safe((args) => setReviewContact(client, args, tier)),
  );

  tool(
    "set_app_availability",
    "Set the app's country/region availability. Requires an explicit choice: a territories list, or all_territories:true (optionally with except_territories), or [] to take the app off sale worldwide. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      territories: z
        .array(z.string())
        .optional()
        .describe('Territory ids to enable, e.g. ["USA","GBR"]; everywhere else is turned off. Pass [] to take the app off sale worldwide. Omit only if you pass all_territories.'),
      all_territories: z
        .boolean()
        .optional()
        .describe("Put the app on sale in every App Store territory. Required when territories is omitted, so an app_id alone can never widen where an app is sold."),
      except_territories: z
        .array(z.string())
        .optional()
        .describe('With all_territories:true, leave these out, e.g. ["CHN"] (mainland China needs an ICP filing, an AIGC declaration and a security assessment).'),
      available_in_new_territories: z
        .boolean()
        .optional()
        .describe("Auto-include future new territories (default true)"),
      confirm: z.boolean().optional().describe("Needed to turn territories off on an app that already has availability set: it stops sales there at once."),
    },
    safe((args) => setAppAvailability(client, args, tier)),
  );

  tool(
    "register_bundle_id",
    "Register an explicit bundle id (App ID) in the Apple Developer account, the first step for a brand-new app before its app record and signing profile, and turn on its capabilities (push notifications, iCloud, Sign in with Apple and the rest). Idempotent: an existing identifier is returned, not an error, and capabilities already on are left alone. Without confirm:true it only checks and says what it would do. Pro feature.",
    {
      identifier: z.string().describe("Explicit reverse-DNS bundle id, e.g. app.example.ios (no wildcard)"),
      name: z.string().describe("Portal name: letters, digits and spaces only"),
      platform: z.enum(["IOS", "MAC_OS", "UNIVERSAL"]).optional().describe("Default IOS"),
      capabilities: z.array(z.string()).optional().describe("Apple capability types to turn on, e.g. [\"PUSH_NOTIFICATIONS\", \"ICLOUD\", \"APPLE_ID_AUTH\"]. Works on a new or an existing bundle id. In-App Purchase is already on for every explicit id."),
      confirm: z.boolean().optional().describe("Required to write. Registers the identifier and/or turns on the capabilities on your Apple Developer account."),
    },
    safe((args) => registerBundleId(client, args, tier)),
  );

  tool(
    "setup_app_store_signing",
    "Prepare App Store binary signing without the cloud-signing permission many API keys lack: downloads the app's IOS_APP_STORE provisioning profiles (app + extensions), installs them, and writes a manual-signing ExportOptions.plist for build_and_archive. If the app has no App Store profile yet it creates one (confirm:true) from the account's distribution certificates. Needs an Apple Distribution certificate already in the keychain. Pro feature.",
    {
      app_id: z.string().regex(/^\d+$/, "App ID must be numeric").describe("App Store Connect app ID"),
      output_plist: z.string().optional().describe("Where to write ExportOptions.plist (default ./ExportOptions.plist)"),
      confirm: z.boolean().optional().describe("Needed only when the app has no usable App Store profile (none yet, or Apple invalidated it after a capability or certificate change): confirm:true creates a fresh one on your Apple Developer account."),
    },
    safe((args) => setupAppStoreSigning(client, args, tier)),
  );

}

function dispatchCli(argv: string[]): number | null {
  const cmd = argv[2];
  if (!cmd) return null;
  if (cmd === "install-skill") return installSkill();
  if (cmd === "uninstall-skill") return uninstallSkill();
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(SERVER_VERSION);
    return 0;
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(`asc-mcp ${SERVER_VERSION}

Usage:
  asc-mcp                  Run as an MCP server on stdio (for Claude Desktop/Code).
  asc-mcp init             Auto-detect your .p8 and print a paste-ready MCP config.
  asc-mcp init --write     Same, but write the config into your client file directly.
                           Non-interactive (an agent, a pipe): pass what cannot be
                           asked for, e.g. --issuer <uuid> [--config <path>]
                           [--key-path <p8>] [--key-id <id>] [--license <key>].
  asc-mcp doctor           Diagnose setup: key, Issuer ID, live connection, license.
  asc-mcp install-skill    Install the asc-review-triage Claude Skill.
  asc-mcp uninstall-skill  Remove the asc-review-triage Claude Skill.
  asc-mcp version          Print version.
  asc-mcp help             This help.`);
    return 0;
  }
  // A typo must not silently start the server. `asc-mcp int` used to fall
  // through to bootstrap(), which sits on stdio waiting for a JSON-RPC frame
  // that a human at a terminal is never going to send, and reads as a hang.
  // Flags are left alone: only a bare word can be a mistyped command.
  if (!cmd.startsWith("-")) {
    console.error(`asc-mcp: unknown command "${cmd}". Run \`asc-mcp help\` for the list.`);
    return 1;
  }
  return null;
}

if (process.argv[2] === "init") {
  runInit(parseInitArgs(process.argv))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("init failed:", err);
      process.exit(1);
    });
} else if (process.argv[2] === "doctor") {
  runDoctor()
    .then((report) => {
      console.log(formatDoctor(report));
      process.exit(report.healthy ? 0 : 1);
    })
    .catch((err) => {
      console.error("doctor failed:", err);
      process.exit(1);
    });
} else {
  const cliResult = dispatchCli(process.argv);
  if (cliResult !== null) {
    process.exit(cliResult);
  }
  bootstrap();
}

function bootstrap() {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
