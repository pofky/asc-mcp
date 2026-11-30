import type { ASCClient } from "../client.js";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";

interface AppAttributes {
  name: string;
  bundleId: string;
}

interface VersionAttributes {
  versionString: string;
  platform: string;
  appStoreState: string;
  createdDate: string;
}

interface ReviewAttributes {
  rating: number;
  title: string;
  body: string;
  reviewerNickname: string;
  territory: string;
  createdDate: string;
}

export const dailyBriefingDefinition = {
  name: "daily_briefing",
  description:
    "Get a morning briefing across all your apps: review status, recent customer reviews, and version states. One call for full situational awareness. Pro license adds review details.",
  inputSchema: {
    type: "object" as const,
    properties: {
      days: {
        type: "number",
        description:
          "Look back N days for reviews (default 3). Only affects review section.",
      },
    },
    required: [] as string[],
  },
};

export async function dailyBriefing(
  client: ASCClient,
  args: { days?: number },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Daily briefing", "daily_briefing");
  if (gate) return gate;

  if (args.days !== undefined && !(args.days >= 1 && args.days <= 90)) return "Error: days must be between 1 and 90.\n\nNext: the AI calls daily_briefing again with days from 1 to 90, or without days.";
  const lookbackDays = args.days ?? 3;
  const now = new Date();
  const today = now.toISOString().split("T")[0];

  let result = `## Daily Briefing - ${today}\n\n`;

  // 1. List all apps
  const appsResponse = await client.get<AppAttributes>("/v1/apps", {
    "fields[apps]": "name,bundleId",
    limit: "50",
  });

  const apps = Array.isArray(appsResponse.data)
    ? appsResponse.data
    : [appsResponse.data];

  if (apps.length === 0) {
    return result + "No apps found in your account. Either this API key belongs to a different team than the app, or no app record exists yet. Apps cannot be created through the API: the human creates the app in App Store Connect > Apps > + > New App, or makes an API key in the right team. Then the AI calls list_apps again.\n";
  }

  result += `**${apps.length} app${apps.length > 1 ? "s" : ""}** in your account\n\n`;

  // 2. For each app, get version status and recent reviews
  for (const app of apps) {
    const appName = app.attributes.name;
    const appId = app.id;

    result += `### ${appName}\n`;

    // Get latest versions
    try {
      const versionsResponse = await client.get<VersionAttributes>(
        `/v1/apps/${appId}/appStoreVersions`,
        {
          "fields[appStoreVersions]":
            "versionString,platform,appStoreState,createdDate",
          limit: "3",
        },
      );

      const versions = Array.isArray(versionsResponse.data)
        ? versionsResponse.data
        : [versionsResponse.data];

      if (versions.length > 0) {
        const latest = versions[0];
        const state = formatState(latest.attributes.appStoreState);
        result += `- **Latest**: v${latest.attributes.versionString} (${latest.attributes.platform}) - ${state}\n`;

        // Flag anything in review
        const reviewStates = [
          "WAITING_FOR_REVIEW",
          "IN_REVIEW",
          "PENDING_APPLE_RELEASE",
          "PENDING_DEVELOPER_RELEASE",
        ];
        const inReview = versions.filter((v) =>
          reviewStates.includes(v.attributes.appStoreState),
        );
        if (inReview.length > 0) {
          for (const v of inReview) {
            result += v.attributes.appStoreState === "PENDING_DEVELOPER_RELEASE"
              ? `- **Action needed**: v${v.attributes.versionString} is approved and waiting for you. release_version puts it on the store.\n`
              : `- **With Apple**: v${v.attributes.versionString} is ${formatState(v.attributes.appStoreState)}. Nothing for you to do.\n`;
          }
        }

        // Flag rejections
        const rejected = versions.filter((v) =>
          ["REJECTED", "METADATA_REJECTED"].includes(
            v.attributes.appStoreState,
          ),
        );
        if (rejected.length > 0) {
          for (const v of rejected) {
            result += `- **Action needed**: v${v.attributes.versionString} was rejected. Read the reasons in App Store Connect, because Apple's API does not give them.\n`;
          }
        }
        for (const v of versions.filter((x) => x.attributes.appStoreState === "DEVELOPER_REJECTED")) {
          result += `- v${v.attributes.versionString} is withdrawn from review. submit_for_review sends it again when it is ready.\n`;
        }
      }
    } catch (err) {
      result += `- Could not fetch version info (${reason(err)}). The AI calls app_details with app_id ${appId} to retry.\n`;
    }

    // Recent reviews. Not conditional on the tier: the gate above is the one
    // place that decides who gets a briefing, and a previewed call that got
    // this far is owed the whole of it, not a briefing with the reviews cut.
    {
      try {
        const reviewsResponse = await client.get<ReviewAttributes>(
          `/v1/apps/${appId}/customerReviews`,
          {
            "fields[customerReviews]":
              "rating,title,body,reviewerNickname,territory,createdDate",
            sort: "-createdDate",
            limit: "20",
          },
        );

        const allReviews = Array.isArray(reviewsResponse.data)
          ? reviewsResponse.data
          : [reviewsResponse.data];

        // Filter to recent
        const cutoff = new Date(now);
        cutoff.setDate(cutoff.getDate() - lookbackDays);
        const recentReviews = allReviews.filter(
          (r) => new Date(r.attributes.createdDate) >= cutoff,
        );

        if (recentReviews.length > 0) {
          const avgRating =
            recentReviews.reduce((sum, r) => sum + r.attributes.rating, 0) /
            recentReviews.length;
          const lowRatings = recentReviews.filter(
            (r) => r.attributes.rating <= 2,
          );

          result += `- **Reviews** (last ${lookbackDays}d): ${recentReviews.length} new, avg ${avgRating.toFixed(1)} stars\n`;

          if (lowRatings.length > 0) {
            result += `- **Attention**: ${lowRatings.length} review${lowRatings.length > 1 ? "s" : ""} with 1-2 stars:\n`;
            for (const r of lowRatings.slice(0, 3)) {
              const stars = "★".repeat(r.attributes.rating) + "☆".repeat(5 - r.attributes.rating);
              result += `  - ${stars} "${r.attributes.title}" (${r.attributes.territory})\n`;
            }
          }
        } else {
          result += `- No new reviews in the last ${lookbackDays} days\n`;
        }
      } catch (err) {
        result += `- Could not fetch reviews (${reason(err)}). The AI calls list_reviews with app_id ${appId} to retry.\n`;
      }
    }

    result += "\n";
  }

  return result;
}

/** One line of why a fetch failed, for a briefing that goes on without it. */
function reason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.split("\n")[0].slice(0, 200) || "no reason given";
}

function formatState(state: string): string {
  const stateMap: Record<string, string> = {
    IN_REVIEW: "In Review",
    WAITING_FOR_REVIEW: "Waiting for Review",
    PENDING_APPLE_RELEASE: "Approved - Pending Release",
    PENDING_DEVELOPER_RELEASE: "Approved - Your Release",
    READY_FOR_SALE: "Live",
    REJECTED: "Rejected",
    DEVELOPER_REJECTED: "Withdrawn by you",
    INVALID_BINARY: "Invalid Binary",
    PROCESSING_FOR_APP_STORE: "Processing",
    WAITING_FOR_EXPORT_COMPLIANCE: "Waiting for Export Compliance",
    DEVELOPER_REMOVED_FROM_SALE: "Removed from Sale",
    REMOVED_FROM_SALE: "Removed from Sale",
    REPLACED_WITH_NEW_VERSION: "Replaced",
    PENDING_CONTRACT: "Pending Contract",
    METADATA_REJECTED: "Metadata Rejected",
    PREPARE_FOR_SUBMISSION: "Preparing",
    READY_FOR_REVIEW: "Ready for Review",
  };
  return stateMap[state] || state;
}
