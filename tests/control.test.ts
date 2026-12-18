import { listApps } from "../src/tools/list-apps.js";
import { dailyBriefing } from "../src/tools/daily-briefing.js";
import { waitForBuild } from "../src/tools/builds.js";
import { ascGuide } from "../src/tools/guide.js";
import { setAppPrice } from "../src/tools/submission.js";
import { describe, it, expect } from "vitest";
import { requirePro } from "../src/gate.js";
import { ASCAPIError } from "../src/client.js";
import { listBuilds } from "../src/tools/builds.js";
import { createIAP } from "../src/tools/iap.js";
import { setAppAvailability } from "../src/tools/availability.js";
import { discoverPrivateKey, keyIdFromPath } from "../src/setup.js";
import { updateVersionMetadata } from "../src/tools/update-version-metadata.js";
import { createVersion, submitForReview, cancelSubmission } from "../src/tools/version-control.js";
import { listBuilds, attachBuild } from "../src/tools/builds.js";
import { uploadScreenshots } from "../src/tools/screenshots.js";
import { releaseVersion, managePhasedRelease } from "../src/tools/release-control.js";
import { listBetaGroups, assignBuildToGroup, inviteBetaTester } from "../src/tools/testflight.js";
import { buildAndArchive, uploadBinary } from "../src/tools/local-build.js";
import { setAgeRating } from "../src/tools/age-rating.js";
import { setPrivacyNutrition } from "../src/tools/privacy.js";
import { setEUTraderStatus } from "../src/tools/eu-trader.js";
import { createSubscription, createIAP } from "../src/tools/iap.js";
import { setIapReviewScreenshot } from "../src/tools/review-screenshot.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stubClient = {} as never;

describe("requirePro gate", () => {
  it("blocks free tier with an upgrade message", () => {
    const msg = requirePro("free", "Editing metadata");
    expect(msg).toContain("requires Pro");
    expect(msg).toContain("Editing metadata");
  });
  it("lets pro through (null)", () => {
    expect(requirePro("pro", "Anything")).toBeNull();
  });
});

describe("control tools refuse on free tier before any API call", () => {
  it("update_version_metadata", async () => {
    const r = await updateVersionMetadata(stubClient, { app_id: "1", description: "x" }, "free");
    expect(r).toContain("requires Pro");
  });
  it("create_version", async () => {
    const r = await createVersion(stubClient, { app_id: "1", version_string: "2.0" }, "free");
    expect(r).toContain("requires Pro");
  });
  it("submit_for_review", async () => {
    const r = await submitForReview(stubClient, { app_id: "1", confirm: true }, "free");
    expect(r).toContain("requires Pro");
  });
});

describe("every control tool refuses on free tier before any API call", () => {
  const f = "free" as const;
  it("list_builds", async () => expect(await listBuilds(stubClient, { app_id: "1" }, f)).toContain("requires Pro"));
  it("attach_build", async () => expect(await attachBuild(stubClient, { app_id: "1" }, f)).toContain("requires Pro"));
  it("upload_screenshots", async () =>
    expect(await uploadScreenshots(stubClient, { app_id: "1", display_type: "APP_IPHONE_67", files: ["/x.png"] }, f)).toContain("requires Pro"));
  it("release_version", async () => expect(await releaseVersion(stubClient, { app_id: "1", confirm: true }, f)).toContain("requires Pro"));
  it("manage_phased_release", async () =>
    expect(await managePhasedRelease(stubClient, { app_id: "1", action: "start" }, f)).toContain("requires Pro"));
  it("list_beta_groups", async () => expect(await listBetaGroups(stubClient, { app_id: "1" }, f)).toContain("requires Pro"));
  it("assign_build_to_group", async () =>
    expect(await assignBuildToGroup(stubClient, { app_id: "1", group_id: "g" }, f)).toContain("requires Pro"));
  it("invite_beta_tester", async () =>
    expect(await inviteBetaTester(stubClient, { group_id: "g", email: "a@b.com" }, f)).toContain("requires Pro"));
  it("build_and_archive", async () =>
    expect(await buildAndArchive({ project_path: "/x", scheme: "S", export_options_plist: "/p" }, f)).toContain("requires Pro"));
  it("upload_binary", async () =>
    expect(await uploadBinary({ keyId: "k", issuerId: "i" }, { ipa_path: "/x.ipa", confirm: true }, f)).toContain("requires Pro"));
  it("set_age_rating", async () =>
    expect(await setAgeRating(stubClient, { app_id: "1", declarations: { gambling: false } }, f)).toContain("requires Pro"));
  it("set_privacy_nutrition", async () =>
    expect(await setPrivacyNutrition({ app_id: "1", data_not_collected: true }, f)).toContain("requires Pro"));
  it("set_eu_trader_status", async () =>
    expect(await setEUTraderStatus({ app_id: "1" }, f)).toContain("requires Pro"));
  it("create_subscription", async () =>
    expect(
      await createSubscription(
        stubClient,
        { app_id: "1", group_reference_name: "G", group_display_name: "G", product_id: "p", reference_name: "r", display_name: "d", description: "x", period: "ONE_MONTH", price_usd: 4.99 },
        f,
      ),
    ).toContain("requires Pro"));
  it("create_iap", async () =>
    expect(
      await createIAP(
        stubClient,
        { app_id: "1", product_id: "p", reference_name: "r", display_name: "d", description: "x", type: "NON_CONSUMABLE", price_usd: 59.99 },
        f,
      ),
    ).toContain("requires Pro"));
  it("set_iap_review_screenshot", async () =>
    expect(await setIapReviewScreenshot(stubClient, { app_id: "1", product_id: "p", file: "/x.png" }, f)).toContain("requires Pro"));
});

describe("new tools validate before any API call (pro tier)", () => {
  it("set_age_rating rejects an unknown declaration key", async () =>
    expect(await setAgeRating(stubClient, { app_id: "1", declarations: { bogusKey: "NONE" } }, "pro")).toContain("unknown declaration key"));
  it("set_age_rating rejects a bad frequency value", async () =>
    expect(await setAgeRating(stubClient, { app_id: "1", declarations: { medicalOrTreatmentInformation: "SOMETIMES" } }, "pro")).toContain("invalid age-rating"));
  it("set_privacy_nutrition (data not collected) returns the deep-link steps", async () => {
    const r = await setPrivacyNutrition({ app_id: "42", data_not_collected: true }, "pro");
    expect(r).toContain("Data Not Collected");
    expect(r).toContain("/apps/42/distribution/privacy");
  });
  it("set_eu_trader_status returns the deep-link steps", async () => {
    const r = await setEUTraderStatus({ app_id: "42" }, "pro");
    expect(r).toContain("Trader Status");
    expect(r).toContain("/apps/42/");
  });
  it("create_subscription rejects an over-limit display name", async () =>
    expect(
      await createSubscription(
        stubClient,
        { app_id: "1", group_reference_name: "G", group_display_name: "G", product_id: "p", reference_name: "r", display_name: "x".repeat(31), description: "x", period: "ONE_MONTH", price_usd: 4.99 },
        "pro",
      ),
    ).toContain("display_name too long"));
  it("set_iap_review_screenshot reports a missing file", async () =>
    expect(await setIapReviewScreenshot(stubClient, { app_id: "1", product_id: "p", file: "/nope-xyz.png" }, "pro")).toContain("Error: file not found"));
  it("create_iap rejects an over-limit description", async () =>
    expect(
      await createIAP(
        stubClient,
        { app_id: "1", product_id: "p", reference_name: "r", display_name: "d", description: "x".repeat(46), type: "NON_CONSUMABLE", price_usd: 59.99 },
        "pro",
      ),
    ).toContain("description too long"));
});

describe("outward-facing control tools require confirm on pro", () => {
  it("release_version refuses without confirm", async () =>
    expect(await releaseVersion(stubClient, { app_id: "1" }, "pro")).toContain("confirm: true"));
  it("upload_binary refuses without confirm", async () =>
    expect(await uploadBinary({ keyId: "k", issuerId: "i" }, { ipa_path: "package.json" }, "pro")).toContain("confirm: true"));
  it("upload_binary names a missing .ipa before asking to confirm", async () =>
    expect(await uploadBinary({ keyId: "k", issuerId: "i" }, { ipa_path: "/x.ipa" }, "pro")).toContain("IPA not found"));
});

describe("input validation before any API/shell call (pro tier)", () => {
  it("invite_beta_tester rejects bad email", async () =>
    expect(await inviteBetaTester(stubClient, { group_id: "g", email: "not-an-email" }, "pro")).toContain("not a valid email"));
  it("upload_screenshots reports missing files", async () =>
    expect(await uploadScreenshots(stubClient, { app_id: "1", display_type: "APP_IPHONE_67", files: ["/nope-xyz.png"] }, "pro")).toContain("not found"));
  it("build_and_archive reports missing project (after xcodebuild check)", async () => {
    const r = await buildAndArchive({ project_path: "/nope-xyz.xcodeproj", scheme: "S", export_options_plist: "/p" }, "pro");
    // Either xcodebuild is absent, or the project path is reported missing.
    expect(r === null || /not found|xcodebuild/.test(r)).toBe(true);
  });
});

describe("submit_for_review requires explicit confirm", () => {
  it("refuses without confirm even on pro", async () => {
    const r = await submitForReview(stubClient, { app_id: "1" }, "pro");
    expect(r).toContain("confirm: true");
  });
});

describe("cancel_submission", () => {
  function client(states: string[]) {
    const patched: Array<{ path: string; body: unknown }> = [];
    const c = {
      get: async () => ({ data: states.map((state, i) => ({ id: `sub${i}`, attributes: { state, platform: "IOS" } })) }),
      patch: async (path: string, body: unknown) => { patched.push({ path, body }); return {}; },
    } as never;
    return { c, patched };
  }
  it("says so when nothing is open", async () => {
    const { c, patched } = client([]);
    expect(await cancelSubmission(c, { app_id: "1", confirm: true }, "pro")).toContain("nothing to withdraw");
    expect(patched).toHaveLength(0);
  });
  it("previews without confirm and warns about first IAPs", async () => {
    const { c, patched } = client(["WAITING_FOR_REVIEW"]);
    const r = await cancelSubmission(c, { app_id: "1" }, "pro");
    expect(r).toContain("confirm: true");
    expect(r).toContain("first in-app purchases");
    expect(patched).toHaveLength(0);
  });
  it("cancels the open submission with confirm", async () => {
    const { c, patched } = client(["WAITING_FOR_REVIEW"]);
    const r = await cancelSubmission(c, { app_id: "1", confirm: true }, "pro");
    expect(r).toContain("Withdrew");
    expect(patched).toEqual([{ path: "/v1/reviewSubmissions/sub0", body: { data: { type: "reviewSubmissions", id: "sub0", attributes: { canceled: true } } } }]);
  });
});

describe("update_version_metadata validates character limits before writing", () => {
  it("rejects over-limit subtitle without touching the client", async () => {
    const r = await updateVersionMetadata(
      stubClient,
      { app_id: "1", subtitle: "x".repeat(31) },
      "pro",
    );
    expect(r).toContain("over Apple's character limits");
    expect(r).toContain("subtitle");
  });
});

describe("discoverPrivateKey", () => {
  it("returns null when dir absent", () => {
    expect(discoverPrivateKey(join(tmpdir(), "definitely-not-here-xyz"))).toBeNull();
  });
  it("parses Key ID from AuthKey filename", () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-key-"));
    writeFileSync(join(dir, "AuthKey_ABCDE12345.p8"), "stub");
    const found = discoverPrivateKey(dir);
    expect(found?.keyId).toBe("ABCDE12345");
    expect(found?.path).toContain("AuthKey_ABCDE12345.p8");
  });
});

// The MCPB bundle hands us a path the user chose with a native file picker, so
// it is almost never in the standard directory and ASC_KEY_ID is never set.
// Without deriving it from the filename, every such install fails with "missing
// credentials" while holding a file whose name contains the missing value.
describe("keyIdFromPath", () => {
  it("derives the Key ID from a path outside the standard directory", () => {
    expect(keyIdFromPath("/Users/x/Downloads/AuthKey_ABCDE12345.p8")).toBe("ABCDE12345");
  });
  it("handles Windows separators", () => {
    expect(keyIdFromPath("C:\\Users\\x\\Desktop\\AuthKey_ABCDE12345.p8")).toBe("ABCDE12345");
  });
  it("is case-insensitive on the prefix but preserves the Key ID", () => {
    expect(keyIdFromPath("/tmp/authkey_abcde12345.p8")).toBe("abcde12345");
  });
  it("returns null for a renamed key, rather than guessing", () => {
    expect(keyIdFromPath("/tmp/my-apple-key.p8")).toBeNull();
    expect(keyIdFromPath("/tmp/AuthKey_TOOSHORT.p8")).toBeNull();
    expect(keyIdFromPath("")).toBeNull();
  });
});

// Apple returns 409 both for "wrong state" and for "you sent a bad value".
// Telling someone to check their version state when Apple rejected their phone
// number format sends them chasing the wrong thing (found by a live sweep).
describe("ASCAPIError 409 hints", () => {
  const attrBody = JSON.stringify({
    errors: [
      {
        code: "ENTITY_ERROR.ATTRIBUTE.INVALID",
        detail: "The phone number must be in a valid format.",
        source: { pointer: "/data/attributes/contactPhone" },
      },
    ],
  });
  const stateBody = JSON.stringify({
    errors: [{ code: "STATE_ERROR", detail: "The field 'name' can not be modified in the current state" }],
  });

  it("names the rejected field instead of blaming the version state", () => {
    const err = new ASCAPIError(409, "/v1/appStoreReviewDetails", attrBody);
    expect(err.message).toContain("contactPhone");
    expect(err.message).not.toContain("PREPARE_FOR_SUBMISSION");
  });

  it("still explains a genuine state conflict", () => {
    const err = new ASCAPIError(409, "/v1/appInfoLocalizations/x", stateBody);
    expect(err.message).toContain("State conflict");
  });
});

// Found by a live sweep of every write path: these all used to throw a raw API
// error or a TypeError at the caller instead of explaining the problem.
describe("write-path failure messages", () => {
  const stub = (post: () => Promise<unknown>, get?: () => Promise<unknown>) =>
    ({ post, get: get ?? (async () => ({ data: [] })), patch: async () => ({}) }) as never;

  it("create_version explains a version number that was already used", async () => {
    const body = JSON.stringify({
      errors: [{ code: "ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE", detail: "The version number has been previously used." }],
    });
    const out = await createVersion(
      stub(async () => {
        throw new ASCAPIError(409, "/v1/appStoreVersions", body);
      }),
      { app_id: "1", version_string: "1.0", confirm: true },
      "pro",
    );
    expect(out).toContain("already used");
    expect(out).toContain("higher version number");
  });

  it("create_version explains a version that is still open, separately", async () => {
    const body = JSON.stringify({
      errors: [{ code: "ENTITY_ERROR.RELATIONSHIP.INVALID", detail: "You cannot create a new version of the App in the current state." }],
    });
    const out = await createVersion(
      stub(async () => {
        throw new ASCAPIError(409, "/v1/appStoreVersions", body);
      }),
      { app_id: "1", version_string: "2.0", confirm: true },
      "pro",
    );
    expect(out).toContain("still open or in review");
    expect(out).not.toContain("already used");
  });

  it("list_builds distinguishes an empty app from a wrong app_id", async () => {
    const noApp = await listBuilds(
      {
        get: async (path: string) => {
          if (path === "/v1/builds") return { data: [] };
          throw new ASCAPIError(404, path, "{}");
        },
      } as never,
      { app_id: "999" },
      "pro",
    );
    expect(noApp).toContain("No app with id 999");

    const emptyApp = await listBuilds(
      { get: async (path: string) => (path === "/v1/builds" ? { data: [] } : { data: { id: "1" } }) } as never,
      { app_id: "1" },
      "pro",
    );
    expect(emptyApp).toContain("No builds found for this app");
  });

  it("create_iap names the missing arguments instead of throwing", async () => {
    const out = await createIAP({} as never, { app_id: "1" } as never, "pro");
    expect(out).toContain("product_id");
    expect(out).toContain("display_name");
  });
});

// Taking an app off sale everywhere is the required first step before the
// website lets you remove an app record, and an empty territory list used to
// fall through to "all territories on", i.e. the exact opposite.
describe("set_app_availability territory semantics", () => {
  function stubClient(existing: boolean) {
    const rows = ["USA", "GBR", "JPN"].map((t, i) => ({
      id: `row${i}`,
      attributes: { available: true },
      relationships: { territory: { data: { id: t } } },
    }));
    const patched: Array<{ path: string; available: boolean }> = [];
    const client = {
      getAll: async () => ({ data: ["USA", "GBR", "JPN"].map((id) => ({ id })) }),
      get: async (path: string) => {
        if (path.includes("appAvailabilityV2")) {
          if (!existing) throw new ASCAPIError(404, path, "{}");
          return { data: { id: "avail1", attributes: { availableInNewTerritories: true } } };
        }
        return { data: rows };
      },
      patch: async (path: string, body: { data: { attributes: { available: boolean } } }) => {
        patched.push({ path, available: body.data.attributes.available });
        return {};
      },
      post: async () => ({}),
    } as never;
    return { client, patched };
  }

  it("turns every territory off when given an empty array", async () => {
    const { client, patched } = stubClient(true);
    const out = await setAppAvailability(client, { app_id: "1", territories: [], confirm: true }, "pro");
    expect(patched.every((p) => p.available === false)).toBe(true);
    expect(patched).toHaveLength(3);
    expect(out).toContain("0 of 3");
    expect(out).toContain("Remove App");
  });

  /**
   * An app_id on its own used to mean "on sale in all 175 territories". Calling
   * the tool to see what it does then quietly widened where a deliberately
   * limited app was sold, and that is not a reversible read.
   */
  it.each([[[], "every territory"], [["USA"], "keeping USA"]])("asks before turning territories off on an app already set up: %j", async (territories, says) => {
    const { client, patched } = stubClient(true);
    const out = await setAppAvailability(client, { app_id: "1", territories: territories as string[] }, "pro");
    expect(patched).toHaveLength(0);
    expect(out).toContain(says);
    expect(out).toContain("Nothing was changed");
  });

  it("does not ask when nothing that is on gets turned off", async () => {
    const { client } = stubClient(true);
    const out = await setAppAvailability(client, { app_id: "1", territories: ["USA", "GBR", "JPN"] }, "pro");
    expect(out).not.toMatch(/nothing was changed/i);
  });

  it("refuses a territory code Apple does not know, rather than turning the rest off", async () => {
    const { client, patched } = stubClient(true);
    const out = await setAppAvailability(client, { app_id: "1", territories: ["USA", "usa"], confirm: true }, "pro");
    expect(out).toContain("Error: nothing was changed: usa is not a territory");
    expect(patched).toHaveLength(0);
  });

  it("does not ask on first setup, when there is nothing to lose", async () => {
    const { client } = stubClient(false);
    const out = await setAppAvailability(client, { app_id: "1", territories: ["USA"] }, "pro");
    expect(out).not.toMatch(/nothing was changed/i);
  });

  it("refuses to touch availability without an explicit instruction", async () => {
    const { client, patched } = stubClient(true);
    const out = await setAppAvailability(client, { app_id: "1" }, "pro");
    expect(patched).toHaveLength(0);
    expect(out).toContain("Refusing");
    expect(out).toContain("all_territories");
  });

  it("means all territories when all_territories is passed explicitly", async () => {
    const { client, patched } = stubClient(true);
    const out = await setAppAvailability(client, { app_id: "1", all_territories: true }, "pro");
    expect(patched).toHaveLength(0); // already all on, nothing to change
    expect(out).toContain("3 of 3");
  });

  it("sells everywhere except the listed territories", async () => {
    const { client, patched } = stubClient(true);
    const unconfirmed = await setAppAvailability(client, { app_id: "1", all_territories: true, except_territories: ["JPN"] }, "pro");
    expect(unconfirmed).toContain("Nothing was changed");
    const out = await setAppAvailability(client, { app_id: "1", all_territories: true, except_territories: ["JPN"], confirm: true }, "pro");
    expect(patched).toEqual([{ path: "/v1/territoryAvailabilities/row2", available: false }]);
    expect(out).toContain("2 of 3");
  });

  it("rejects an unknown excepted territory and except with a list", async () => {
    const { client, patched } = stubClient(true);
    expect(await setAppAvailability(client, { app_id: "1", all_territories: true, except_territories: ["XXX"] }, "pro")).toContain("XXX is not a territory");
    expect(await setAppAvailability(client, { app_id: "1", territories: ["USA"], except_territories: ["JPN"] }, "pro")).toContain("Error: nothing was changed");
    expect(patched).toHaveLength(0);
  });

  it("patches the v1 territoryAvailabilities path, not v2", async () => {
    const { client, patched } = stubClient(true);
    await setAppAvailability(client, { app_id: "1", territories: ["USA"], confirm: true }, "pro");
    expect(patched.length).toBeGreaterThan(0);
    expect(patched.every((p) => p.path.startsWith("/v1/territoryAvailabilities/"))).toBe(true);
  });
});

/**
 * Creating a version writes to a real App Store Connect record and cannot be
 * undone: Apple answers 409 "Only the first version of any platform can be
 * deleted". A sweep that called every tool on a live app left a permanent
 * 99.9.9 on a shipping app, which is what added this gate.
 */
describe("create_version will not write without confirmation", () => {
  const neverCalled = {
    post: async () => {
      throw new Error("create_version wrote to the API without confirm");
    },
    get: async () => ({ data: [] }),
    patch: async () => ({}),
  } as never;

  it("explains the irreversibility and writes nothing", async () => {
    const out = await createVersion(neverCalled, { app_id: "6761487030", version_string: "9.9.9" }, "pro");
    expect(out).toContain("cannot be undone");
    expect(out).toContain("confirm: true");
    expect(out).toContain("9.9.9");
  });

  it("proceeds once confirmed", async () => {
    let posted = false;
    const client = {
      post: async () => {
        posted = true;
        return { data: { id: "v1", attributes: { versionString: "9.9.9", appStoreState: "PREPARE_FOR_SUBMISSION", platform: "IOS" } } };
      },
      get: async () => ({ data: [] }),
      patch: async () => ({}),
    } as never;
    const out = await createVersion(client, { app_id: "1", version_string: "9.9.9", confirm: true }, "pro");
    expect(posted).toBe(true);
    expect(out).toContain("Created version 9.9.9");
  });
});

describe("set_app_price", () => {
  function stub(hasPrice: boolean) {
    const posts: string[] = [];
    const client = {
      get: async () => ({ data: hasPrice ? [{ id: "p" }] : [] }),
      getAll: async () => ({ data: [{ id: "free", attributes: { customerPrice: "0.0" } }, { id: "two", attributes: { customerPrice: "1.99" } }] }),
      post: async (path: string) => { posts.push(path); return {}; },
    } as never;
    return { client, posts };
  }
  it("sets a first price with no second call, which is the fix preflight names", async () => {
    const { client, posts } = stub(false);
    expect(await setAppPrice(client, { app_id: "1", price_usd: 1.99 }, "pro")).toContain("$1.99");
    expect(posts).toEqual(["/v1/appPriceSchedules"]);
  });
  it("asks before changing a price the app already has", async () => {
    const { client, posts } = stub(true);
    expect(await setAppPrice(client, { app_id: "1", price_usd: 0 }, "pro")).toContain("Nothing was changed");
    expect(posts).toHaveLength(0);
    await setAppPrice(client, { app_id: "1", price_usd: 0, confirm: true }, "pro");
    expect(posts).toHaveLength(1);
  });
  it.each([-5, Number.NaN])("refuses a price of %s", async (price_usd) => {
    const { client, posts } = stub(false);
    expect(await setAppPrice(client, { app_id: "1", price_usd }, "pro")).toContain("Error: refusing");
    expect(posts).toHaveLength(0);
  });
  it("names the nearest price point rather than charging it", async () => {
    const { client, posts } = stub(false);
    const out = await setAppPrice(client, { app_id: "1", price_usd: 1.5 }, "pro");
    expect(out).toContain("nearest is $1.99");
    expect(posts).toHaveLength(0);
  });
});

describe("creating a product takes a second call", () => {
  // The preview reads that the app exists, and writes nothing.
  const untouched = {
    get: async (path: string) => {
      if (path === "/v1/apps/1") return { data: { id: "1" } };
      throw new Error("must not reach Apple");
    },
  } as never;
  const iap = { app_id: "1", product_id: "com.a.life", reference_name: "r", display_name: "d", description: "x", type: "NON_CONSUMABLE", price_usd: 4.99 } as never;
  const sub = { app_id: "1", group_reference_name: "G", group_display_name: "G", product_id: "com.a.m", reference_name: "r", display_name: "d", description: "x", period: "ONE_MONTH", price_usd: 2.99 } as never;
  it("create_iap names what it would make, and touches nothing", async () => {
    const out = await createIAP(untouched, iap, "pro");
    expect(out).toContain("com.a.life at $4.99");
    expect(out).toContain("confirm: true");
  });
  it("create_subscription names what it would make, and touches nothing", async () => {
    const out = await createSubscription(untouched, sub, "pro");
    expect(out).toContain("com.a.m at $2.99");
    expect(out).toContain("confirm: true");
  });
  it("still reports a bad argument first", async () => {
    expect(await createIAP(untouched, { app_id: "1" } as never, "pro")).toContain("Missing required");
  });
  it("refuses a product ID Apple would refuse, before offering confirm", async () => {
    const out = await createIAP(untouched, { ...(iap as object), product_id: "a b" } as never, "pro");
    expect(out).toContain('"a b" is not a valid product ID');
    expect(out).not.toContain("confirm: true");
  });
});

describe("arguments that make no sense get said so", () => {
  const untouched = { get: async () => { throw new Error("must not reach Apple"); } } as never;
  it("list_apps limit 0", async () => expect(await listApps(untouched, { limit: 0 })).toMatch(/^Error: limit/));
  it("daily_briefing days 0", async () => expect(await dailyBriefing(untouched, { days: 0 }, "pro")).toMatch(/^Error: days/));
  it("wait_for_build max_wait_seconds -1", async () => expect(await waitForBuild(untouched, { app_id: "1", max_wait_seconds: -1 }, "pro")).toMatch(/^Error: max_wait/));
  it("asc_guide names the topics when asked for one that does not exist", async () => {
    const out = await ascGuide({ topic: "submit" } as never);
    expect(out).toContain('no playbook called "submit"');
    expect(out).toContain("first-app");
  });
});
