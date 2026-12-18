/** review_status names the attached build and each product's review state (test-app friction row 25). */
import { describe, it, expect } from "vitest";
import { reviewStatus, trialReleaseNote, resetTrialReleaseNote } from "../src/tools/review-status.js";

type Product = { productId: string; state: string };

function client(opts: { state: string; build?: string; iaps?: Product[] | Error; subs?: Product[] }) {
  return {
    get: async (path: string) => {
      if (path === "/v1/apps/1/appStoreVersions")
        return {
          data: [{
            id: "v1",
            attributes: { versionString: "1.0", platform: "IOS", appStoreState: opts.state, createdDate: "2026-11-18T00:00:00Z" },
            relationships: { build: { data: opts.build ? { type: "builds", id: "b6" } : null } },
          }],
          included: opts.build ? [{ type: "builds", id: "b6", attributes: { version: opts.build, processingState: "VALID" } }] : [],
        };
      if (path === "/v1/apps/1/inAppPurchasesV2") {
        if (opts.iaps instanceof Error) throw opts.iaps;
        return { data: (opts.iaps ?? []).map((p, i) => ({ id: `i${i}`, attributes: p })) };
      }
      if (path === "/v1/apps/1/subscriptionGroups")
        return { data: [], included: (opts.subs ?? []).map((p, i) => ({ type: "subscriptions", id: `s${i}`, attributes: p })) };
      throw new Error("unexpected " + path);
    },
  };
}

describe("review_status", () => {
  it("shows the attached build and that every product went with the version", async () => {
    const out = await reviewStatus(client({
      state: "WAITING_FOR_REVIEW",
      build: "6",
      iaps: [{ productId: "tip.small", state: "WAITING_FOR_REVIEW" }, { productId: "tip.large", state: "WAITING_FOR_REVIEW" }],
    }) as never, { app_id: "1" });
    expect(out).toContain("**Build**: 6 attached");
    expect(out).toContain("- tip.small (in-app purchase): WAITING_FOR_REVIEW");
    expect(out).toContain("All 2 product(s) went to review with this version.");
    expect(out).not.toContain("Not in this review");
  });

  it("warns when the version is in review but a product was left behind", async () => {
    const out = await reviewStatus(client({
      state: "WAITING_FOR_REVIEW",
      build: "6",
      iaps: [{ productId: "tip.small", state: "READY_TO_SUBMIT" }],
      subs: [{ productId: "pro.monthly", state: "WAITING_FOR_REVIEW" }],
    }) as never, { app_id: "1" });
    expect(out).toContain("**Not in this review**: tip.small.");
    expect(out).toContain("cancel_submission");
    expect(out).toContain("- pro.monthly (subscription): WAITING_FOR_REVIEW");
  });

  it("says no build is attached instead of staying silent", async () => {
    const out = await reviewStatus(client({ state: "PREPARE_FOR_SUBMISSION" }) as never, { app_id: "1" });
    expect(out).toContain("**Build**: none attached");
    expect(out).toContain("attach_build");
  });

  it("never reports 'no products' when the product list could not be read", async () => {
    const out = await reviewStatus(client({ state: "WAITING_FOR_REVIEW", build: "6", iaps: new Error("500") }) as never, { app_id: "1" });
    expect(out).toContain("Could not read in-app purchases just now");
    expect(out).not.toContain("went to review with this version");
  });

  it("adds no product section for an app that sells nothing", async () => {
    const out = await reviewStatus(client({ state: "READY_FOR_SALE", build: "3" }) as never, { app_id: "1" });
    expect(out).not.toContain("In-app purchases and subscriptions");
  });
});

describe("review_status on a trial key", () => {
  const trial = { valid: true, tier: "pro" as const, trial: true, expires: "2026-12-25T10:00:00.000Z" };
  const now = new Date("2026-12-20T10:00:00.000Z");

  it("says once, while the release is with Apple, when the trial ends and the price", () => {
    resetTrialReleaseNote();
    const note = trialReleaseNote("WAITING_FOR_REVIEW", trial, now);
    expect(note).toContain("This release is on your free trial, which ends Fri, 25 Dec 2026 (5 days left).");
    expect(note).toContain("release_version needs Pro");
    expect(note).toContain("/go?tool=review_status");
    expect(trialReleaseNote("IN_REVIEW", trial, now)).toBe("");
  });

  it("tells an approved release waiting on the developer to go out before the trial ends", () => {
    resetTrialReleaseNote();
    expect(trialReleaseNote("PENDING_DEVELOPER_RELEASE", trial, now)).toContain("release it before then");
  });

  it("says nothing to a paid key, a free user, or a version not sent to Apple", () => {
    resetTrialReleaseNote();
    expect(trialReleaseNote("WAITING_FOR_REVIEW", { valid: true, tier: "pro" }, now)).toBe("");
    expect(trialReleaseNote("WAITING_FOR_REVIEW", null, now)).toBe("");
    expect(trialReleaseNote("PREPARE_FOR_SUBMISSION", trial, now)).toBe("");
    expect(trialReleaseNote(undefined, trial, now)).toBe("");
  });

  it("is appended to the review_status reply", async () => {
    resetTrialReleaseNote();
    const out = await reviewStatus(client({ state: "IN_REVIEW", build: "6" }) as never, { app_id: "1" }, () => ({ ...trial, expires: new Date(Date.now() + 3 * 86_400_000).toISOString() }));
    expect(out).toContain("This release is on your free trial");
    resetTrialReleaseNote();
    const paid = await reviewStatus(client({ state: "IN_REVIEW", build: "6" }) as never, { app_id: "1" }, () => ({ valid: true, tier: "pro" }));
    expect(paid).not.toContain("free trial");
  });
});

describe("formatReviewState", () => {
  it("never shows a raw Apple state code for a documented state", async () => {
    const { formatReviewState } = await import("../src/tools/review-status.js");
    // Apple's AppStoreVersionState enum, App Store Connect API reference.
    const documented = [
      "ACCEPTED", "DEVELOPER_REMOVED_FROM_SALE", "DEVELOPER_REJECTED", "IN_REVIEW", "INVALID_BINARY",
      "METADATA_REJECTED", "PENDING_APPLE_RELEASE", "PENDING_CONTRACT", "PENDING_DEVELOPER_RELEASE",
      "PREPARE_FOR_SUBMISSION", "PROCESSING_FOR_APP_STORE", "READY_FOR_DISTRIBUTION", "READY_FOR_REVIEW",
      "READY_FOR_SALE", "REJECTED", "REMOVED_FROM_SALE", "REPLACED_WITH_NEW_VERSION",
      "WAITING_FOR_EXPORT_COMPLIANCE", "WAITING_FOR_REVIEW", "NOT_APPLICABLE",
    ];
    for (const state of documented) expect(formatReviewState(state)).not.toBe(state);
  });
});
