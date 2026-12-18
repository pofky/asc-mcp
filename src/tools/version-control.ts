import { ASCAPIError, type ASCClient } from "../client.js";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";
import { pickEditableVersion } from "../editable.js";
import { appExists, appNotFound } from "./app-exists.js";

interface VersionAttrs {
  versionString: string;
  appStoreState: string;
  platform: string;
}

type Platform = "IOS" | "MAC_OS" | "TV_OS" | "VISION_OS";


/**
 * Apple does not let the API bundle an app's FIRST in-app purchases with the
 * version (the API has no shared submission for them). Rather than submit the
 * version alone and orphan the products, return the exact website steps.
 */
function firstIapGuidance(appId: string, products: string[]): string {
  return (
    "Not submitted. Your app's first in-app purchases must be submitted TOGETHER with the app " +
    "version, which Apple only supports in the App Store Connect website (not the API). " +
    "Submitting the version alone would orphan the products, so this stopped instead.\n\n" +
    `Finish in the website (one time):\n` +
    `1. Open https://appstoreconnect.apple.com/apps/${appId}/appstore\n` +
    `2. Open the editable version (1.0).\n` +
    `3. In the "In-App Purchases and Subscriptions" section, select: ${products.join(", ")}.\n` +
    `4. Click "Add for Review", then "Submit for Review" - version + products go together.\n\n` +
    "After this first release is live, future IAPs can be submitted via the API."
  );
}

/** Create a new editable App Store version (the "next version" you edit + submit). */
export async function createVersion(
  client: ASCClient,
  args: { app_id: string; version_string: string; platform?: Platform; copyright?: string; confirm?: boolean },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Creating a new version", "create_version");
  if (gate) return gate;

  // Creating a version is not undoable. Apple only allows deleting the FIRST
  // version of a platform ("Only the first version of any platform can be
  // deleted", 409 STATE_ERROR), so a version created by mistake on a live app
  // is permanent: the best anyone can do is rename it. It also occupies the one
  // editable slot an app gets, so a stray one blocks the next real release
  // until someone notices. Found by calling every tool on a live app to see
  // what happens, which created a 99.9.9 on a shipping app that could not then
  // be removed.
  // Checked before the preview, so the preview never offers confirm for a call
  // that can only fail (found 18 Dec: "abc" on a nonexistent app was offered).
  if (!/^\d+(\.\d+){0,2}$/.test(args.version_string.trim())) {
    return (
      `Error: "${args.version_string}" is not a version number. Apple takes one to three numbers joined by dots, like 2, 2.1 or 2.1.3, and it must be higher than the live version.\n\n` +
      "Next: the AI reads the live version with app_details, then calls create_version again with the next number."
    );
  }
  if (!(await appExists(client, args.app_id))) return appNotFound(args.app_id);

  if (!args.confirm) {
    return (
      `This creates version ${args.version_string} on app ${args.app_id}, on the real App Store Connect record.\n\n` +
      "Apple only allows deleting the first version an app ever had, so this cannot be undone: a version " +
      "created here can be renamed but not removed, and it takes the single editable slot until it ships " +
      "or is replaced.\n\n" +
      "Check the intended number with app_details, then re-run with confirm: true."
    );
  }

  const attributes: Record<string, string> = {
    platform: args.platform ?? "IOS",
    versionString: args.version_string,
  };
  if (args.copyright) attributes.copyright = args.copyright;

  let res;
  try {
    res = await client.post<VersionAttrs>("/v1/appStoreVersions", {
      data: {
        type: "appStoreVersions",
        attributes,
        relationships: {
          app: { data: { type: "apps", id: args.app_id } },
        },
      },
    });
  } catch (err) {
    // Apple answers 409 for two very different situations here and an agent
    // needs to know which: the number is taken, or there is already an open
    // version to edit.
    if (!(err instanceof ASCAPIError) || err.status !== 409) throw err;
    const duplicate = /DUPLICATE|previously used/i.test(err.body);
    const badState = /current state/i.test(err.body);
    if (duplicate && badState) {
      return (
        `Cannot create version ${args.version_string}: that number was already used, and this app already has a ` +
        `version open for editing. Edit the open one with update_version_metadata, or pick a higher version number.`
      );
    }
    if (duplicate) {
      return `Version ${args.version_string} was already used for this app. Pick a higher version number.`;
    }
    if (badState) {
      return (
        "Cannot create a new version while the current one is still open or in review. " +
        "Check it with review_status, then edit that version instead of creating another."
      );
    }
    throw err;
  }
  const created = res && !Array.isArray(res.data) ? res.data : null;
  return (
    `Created version ${args.version_string} (${attributes.platform}).` +
    (created ? ` Version ID: ${created.id}` : "") +
    `\n\nEdit it with update_version_metadata, attach a build, then submit_for_review.`
  );
}

/**
 * Submit the app's editable version to App Review via the reviewSubmissions API.
 * Three steps: open a submission, add the version as an item, mark it submitted.
 */
export async function submitForReview(
  client: ASCClient,
  args: { app_id: string; platform?: Platform; confirm?: boolean },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Submitting for review", "submit_for_review");
  if (gate) return gate;

  if (!args.confirm) {
    return (
      "This submits your app to Apple App Review (a real, outward-facing action).\n" +
      "Re-run with confirm: true to proceed."
    );
  }

  // Find the editable version to submit.
  const versionsRes = await client.get<VersionAttrs>(
    `/v1/apps/${args.app_id}/appStoreVersions`,
    { "fields[appStoreVersions]": "versionString,appStoreState,platform", limit: "5" },
  );
  const versions = Array.isArray(versionsRes.data) ? versionsRes.data : [versionsRes.data];
  const { version: target, refusal } = pickEditableVersion(versions, args.platform);
  if (refusal) return refusal;
  if (!target) {
    return "No editable version to submit. Create one with create_version and attach a build first.";
  }
  // The review submission's platform has to be the version's own. A Mac-only app
  // with no platform argument used to open an iOS submission around its Mac version.
  const platform = (target.attributes.platform ?? args.platform ?? "IOS") as Platform;

  // 0. Submit READY_TO_SUBMIT in-app purchases / subscriptions FIRST, before we
  // open the version review. These are NOT reviewSubmission items: IAPs use
  // /v1/inAppPurchaseSubmissions, subscriptions use /v1/subscriptionSubmissions.
  // Doing them first lets us fail safely: an app's FIRST in-app purchases must be
  // bundled with the version in the ASC website (Apple does not support that via
  // the API). If we hit that, we abort WITHOUT submitting the version alone, so
  // the products are never orphaned.
  const productItems: string[] = [];
  // Apple words the first-product block two ways: the documented code, and (after a
  // withdrawn submission) "has no pending version for submission".
  const FIRST_IAP_BLOCK = /MUST_BE_SUBMITTED_ON_VERSION|no pending version for submission/;

  const iapRes = await client.get<{ productId: string; state: string }>(
    `/v1/apps/${args.app_id}/inAppPurchasesV2`,
    { "fields[inAppPurchases]": "productId,state", limit: "100" },
  );
  const grpRes = await client.get<Record<string, never>>(
    `/v1/apps/${args.app_id}/subscriptionGroups`,
    { include: "subscriptions", limit: "25" },
  );
  const subItems = ((grpRes as { included?: Array<{ type: string; id: string; attributes: { productId: string; state: string } }> }).included ?? [])
    .filter((x) => x.type === "subscriptions");

  const pendingIaps = (Array.isArray(iapRes.data) ? iapRes.data : [iapRes.data])
    .filter(Boolean)
    .filter((i) => i.attributes.state === "READY_TO_SUBMIT");
  const pendingSubs = subItems.filter((s) => s.attributes.state === "READY_TO_SUBMIT");

  const submitProduct = async (path: string, relKey: string, relType: string, id: string, label: string) => {
    try {
      await client.post(path, {
        data: { type: path.split("/")[2], relationships: { [relKey]: { data: { type: relType, id } } } },
      });
      productItems.push(label);
      return null;
    } catch (err) {
      if (err instanceof ASCAPIError && FIRST_IAP_BLOCK.test(err.body)) return "first-iap-block";
      // Any other failure used to be skipped silently, and the version then went
      // to review without products its UI offers (a 3.1.1 rejection). A product
      // that is READY_TO_SUBMIT and could not be sent stops the submission.
      failedProducts.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const failedProducts: string[] = [];

  for (const iap of pendingIaps) {
    const r = await submitProduct("/v1/inAppPurchaseSubmissions", "inAppPurchaseV2", "inAppPurchases", iap.id, iap.attributes.productId);
    if (r === "first-iap-block") return firstIapGuidance(args.app_id, [...pendingIaps, ...pendingSubs].map((p) => p.attributes.productId));
  }
  for (const s of pendingSubs) {
    const r = await submitProduct("/v1/subscriptionSubmissions", "subscription", "subscriptions", s.id, s.attributes.productId);
    if (r === "first-iap-block") return firstIapGuidance(args.app_id, [...pendingIaps, ...pendingSubs].map((p) => p.attributes.productId));
  }

  if (failedProducts.length) {
    const neverSent = [...pendingIaps, ...pendingSubs]
      .map((p) => p.attributes.productId)
      .filter((id) => !productItems.includes(id));
    return (
      firstIapGuidance(args.app_id, neverSent) +
      `\n\nVersion ${target.attributes.versionString} was NOT submitted, because these products are ready to submit and Apple refused them through the API:\n` +
      failedProducts.map((f) => `- ${f}`).join("\n") +
      (productItems.length ? `\nAlready sent to review: ${productItems.join(", ")}.` : "")
    );
  }

  // 1. Open a review submission for the app.
  const subRes = await client.post<{ state: string }>("/v1/reviewSubmissions", {
    data: {
      type: "reviewSubmissions",
      attributes: { platform },
      relationships: { app: { data: { type: "apps", id: args.app_id } } },
    },
  });
  const submission = subRes && !Array.isArray(subRes.data) ? subRes.data : null;
  if (!submission) {
    return (
      `Could not open a review submission (Apple returned no submission), so version ${target.attributes.versionString} was not submitted.` +
      (productItems.length ? ` These products were already sent to review: ${productItems.join(", ")}.` : "") +
      " The AI calls review_status to see where the version stands, then calls submit_for_review again with confirm: true." +
      " If it fails again, the human submits in App Store Connect > the app > Distribution."
    );
  }

  // Steps 2 and 3 used to run bare. A failure in either left an open
  // reviewSubmission on the account with no items and nobody told about it,
  // which Apple's UI shows as a pending submission and which blocks the next
  // attempt. Clean it up, and if the cleanup itself fails, hand back the id so
  // it can be cancelled in the website rather than hunted for.
  const abandon = async (why: string): Promise<string> => {
    try {
      await client.del(`/v1/reviewSubmissions/${submission.id}`);
      return `${why}\n\nThe empty review submission that was opened has been cleaned up. Nothing was submitted.`;
    } catch {
      return (
        `${why}\n\nAn empty review submission was left open and could not be removed automatically. ` +
        `Cancel submission ${submission.id} in App Store Connect > your app > the pending submission, ` +
        `then try again.`
      );
    }
  };

  // 2. Add the version as a submission item.
  try {
    await client.post("/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: {
          reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
          appStoreVersion: { data: { type: "appStoreVersions", id: target.id } },
        },
      },
    });
  } catch (err) {
    return abandon(
      `Could not add version ${target.attributes.versionString} to the review submission: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 3. Mark it submitted.
  try {
    await client.patch(`/v1/reviewSubmissions/${submission.id}`, {
      data: {
        type: "reviewSubmissions",
        id: submission.id,
        attributes: { submitted: true },
      },
    });
  } catch (err) {
    return abandon(
      `The version was attached but the submission could not be sent: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return (
    `Submitted version ${target.attributes.versionString} to App Review.\n` +
    `Submission ID: ${submission.id}\n` +
    (productItems.length ? `Included ${productItems.length} product(s): ${productItems.join(", ")}\n` : "") +
    "Typical review time: 24-48 hours. Track with review_status."
  );
}

/** Review submission states that can still be withdrawn by the developer. */
const OPEN_SUBMISSION_STATES = ["WAITING_FOR_REVIEW", "IN_REVIEW", "UNRESOLVED_ISSUES"];

/**
 * Withdraw the app's open review submission, so the version becomes editable
 * again (to swap the build, fix metadata) and can be resubmitted. Apple's API
 * does this with PATCH /v1/reviewSubmissions/{id} canceled:true.
 */
export async function cancelSubmission(
  client: ASCClient,
  args: { app_id: string; platform?: Platform; confirm?: boolean },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Withdrawing a review submission", "cancel_submission");
  if (gate) return gate;

  const res = await client.get<{ state: string; platform: string; submittedDate?: string }>("/v1/reviewSubmissions", {
    "filter[app]": args.app_id,
    "filter[state]": OPEN_SUBMISSION_STATES.join(","),
    ...(args.platform ? { "filter[platform]": args.platform } : {}),
    limit: "10",
  });
  const open = (Array.isArray(res.data) ? res.data : [res.data]).filter(Boolean);
  if (open.length === 0) {
    if (!(await appExists(client, args.app_id))) return appNotFound(args.app_id);
    return "There is no submission waiting for or in review, so there is nothing to withdraw. review_status shows where the version stands.";
  }
  if (open.length > 1 && !args.platform) {
    return (
      `${open.length} submissions are open (${open.map((s) => `${s.attributes.platform} ${s.attributes.state}`).join(", ")}). ` +
      "Nothing was changed. Pass platform to choose one."
    );
  }
  const sub = open[0]!;
  const what = `the ${sub.attributes.platform} submission (${sub.attributes.state})`;
  if (!args.confirm) {
    return (
      `This withdraws ${what} from App Review. The version becomes editable again and goes to the back of the queue ` +
      "when it is resubmitted. If the submission carried the app's first in-app purchases, they must be added to the " +
      "version again in the website before resubmitting. Re-run with confirm: true to proceed."
    );
  }
  await client.patch(`/v1/reviewSubmissions/${sub.id}`, {
    data: { type: "reviewSubmissions", id: sub.id, attributes: { canceled: true } },
  });
  return (
    `Withdrew ${what}. Apple takes a minute to move the version back to an editable state ` +
    "(review_status shows Developer Rejected). Then attach_build, fix what you need, and submit_for_review again. " +
    "If this app has never had an in-app purchase approved, add the products to the version in the website and submit there."
  );
}
