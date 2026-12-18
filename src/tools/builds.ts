import type { ASCClient } from "../client.js";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";
import { pickEditableVersion } from "../editable.js";
import { appExists, appNotFound } from "./app-exists.js";

interface BuildAttrs {
  version: string;
  processingState: string;
  uploadedDate: string;
  expired: boolean;
}
interface VersionAttrs {
  versionString: string;
  appStoreState: string;
  platform: string;
}

/** List recent builds for an app with their processing state. */
export async function listBuilds(
  client: ASCClient,
  args: { app_id: string; limit?: number },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Listing builds", "list_builds");
  if (gate) return gate;

  if (args.limit !== undefined && !(args.limit >= 1)) return "Error: limit must be between 1 and 50.\n\nNext: the AI calls list_builds again with limit from 1 to 50, or without limit.";
  const res = await client.get<BuildAttrs>("/v1/builds", {
    "filter[app]": args.app_id,
    sort: "-uploadedDate",
    "fields[builds]": "version,processingState,uploadedDate,expired",
    limit: String(Math.min(args.limit ?? 10, 50)),
  });
  const builds = Array.isArray(res.data) ? res.data : [res.data];
  if (!builds.length) {
    // filter[app] with a bogus id returns an empty list, not a 404, so "no
    // builds" would send someone off to re-upload a build for an app that does
    // not exist. Check which of the two it is.
    return (await appExists(client, args.app_id))
      ? "No builds found for this app. Upload one with upload_binary (or Xcode/Transporter) first."
      : appNotFound(args.app_id);
  }
  const lines = builds.map((b) => {
    const a = b.attributes;
    const flag = a.expired ? " (expired)" : "";
    return `- Build ${a.version} [${b.id}]: ${a.processingState}${flag}, uploaded ${a.uploadedDate?.slice(0, 10) ?? "?"}`;
  });
  return `Builds for app ${args.app_id}:\n${lines.join("\n")}`;
}

/**
 * Poll until the newest build for an app finishes processing (state VALID),
 * so the ship flow can be one call instead of manual polling. Bounded by
 * max_wait_seconds; returns as soon as a VALID build appears or it times out.
 */
export async function waitForBuild(
  client: ASCClient,
  args: { app_id: string; build_number?: string; max_wait_seconds?: number; poll_seconds?: number },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Waiting for a build", "wait_for_build");
  const wanted = args.build_number?.trim();
  if (wanted !== undefined && !/^\d+(\.\d+){0,2}$/.test(wanted)) return "Error: build_number is the CFBundleVersion, digits and up to two dots (for example 2 or 1.0.3).\n\nNext: the AI calls wait_for_build again with build_number set that way, or without it.";
  if (gate) return gate;

  if (args.max_wait_seconds !== undefined && !(args.max_wait_seconds > 0)) return "Error: max_wait_seconds must be more than 0.\n\nNext: the AI calls wait_for_build again with max_wait_seconds above 0, or without it.";
  const maxWait = Math.min(args.max_wait_seconds ?? 1800, 3600) * 1000;
  const poll = Math.max(args.poll_seconds ?? 30, 10) * 1000;
  const start = Date.now();
  let last = "";

  while (Date.now() - start < maxWait) {
    const res = await client.get<BuildAttrs>("/v1/builds", {
      "filter[app]": args.app_id,
      sort: "-uploadedDate",
      "fields[builds]": "version,processingState",
      limit: "1",
      ...(wanted ? { "filter[version]": wanted } : {}),
    });
    const builds = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
    const newest = builds[0];
    if (!newest) {
      if (!last && !(await appExists(client, args.app_id))) return appNotFound(args.app_id);
      last = wanted ? `build ${wanted} not listed yet` : "no builds yet";
    } else {
      last = `${newest.attributes.version}: ${newest.attributes.processingState}`;
      if (newest.attributes.processingState === "VALID") {
        if (wanted) return `Build ${newest.attributes.version} is VALID and ready [${newest.id}]. Attach it with attach_build, build_id ${newest.id}.`;
        return (
          `Newest listed build ${newest.attributes.version} is VALID [${newest.id}]. ` +
          "Apple lists a new upload only a few minutes after it is sent, so if you just ran upload_binary this can be an older build: " +
          "the AI calls wait_for_build again with build_number set to the uploaded CFBundleVersion. Otherwise attach it with attach_build, build_id " + newest.id + "."
        );
      }
      if (newest.attributes.processingState === "FAILED" || newest.attributes.processingState === "INVALID") {
        return (
          `Build ${newest.attributes.version} processing ${newest.attributes.processingState}: Apple rejected this binary, so it cannot be attached or submitted. ` +
          "The human reads the reason in Apple's email to the account holder or in App Store Connect > the app > TestFlight, and fixes it in Xcode. " +
          "Then the AI runs build_and_archive and upload_binary with a higher build number (CFBundleVersion), and wait_for_build again."
        );
      }
    }
    // Never sleep past the deadline: a 1-second limit took 10 seconds (18 Dec).
    const left = maxWait - (Date.now() - start);
    if (left <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(poll, left)));
  }
  return (
    `Timed out after ${Math.round(maxWait / 1000)}s waiting for a VALID build. Last seen: ${last}. ` +
    (last === "no builds yet" || last.endsWith("not listed yet")
      ? `Apple has no ${wanted ? `build ${wanted}` : "build"} for this app, so the upload did not reach Apple or is not listed yet. The AI calls list_builds once; if it is still missing, the AI runs upload_binary again.`
      : "Apple is still processing it (this can take over 30 minutes). The AI calls wait_for_build again, or list_builds to check once.")
  );
}

/**
 * Attach a build to the editable App Store version. If no build_id is given,
 * picks the newest VALID (processed) build automatically.
 */
export async function attachBuild(
  client: ASCClient,
  args: { app_id: string; build_id?: string; platform?: string },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Attaching a build", "attach_build");
  if (gate) return gate;

  // Find the editable version.
  const versionsRes = await client.get<VersionAttrs>(
    `/v1/apps/${args.app_id}/appStoreVersions`,
    { "fields[appStoreVersions]": "versionString,appStoreState,platform", limit: "5" },
  );
  const versions = Array.isArray(versionsRes.data) ? versionsRes.data : [versionsRes.data];
  const { version, refusal } = pickEditableVersion(versions, args.platform);
  if (refusal) return refusal;
  if (!version) {
    return "No editable version to attach a build to. Create one with create_version first.";
  }

  // Resolve build: explicit id, else newest processed (VALID) build.
  let buildId = args.build_id;
  let buildVersion = buildId ?? "";
  if (!buildId) {
    const res = await client.get<BuildAttrs>("/v1/builds", {
      "filter[app]": args.app_id,
      "filter[processingState]": "VALID",
      ...(args.platform ? { "filter[preReleaseVersion.platform]": args.platform } : {}),
      sort: "-uploadedDate",
      "fields[builds]": "version",
      limit: "1",
    });
    const builds = Array.isArray(res.data) ? res.data : [res.data];
    const newest = builds[0];
    if (!newest) {
      return "No processed (VALID) build available yet. If one was just uploaded, the AI calls wait_for_build, then attach_build again. If list_builds shows none, the AI uploads one with upload_binary first.";
    }
    buildId = newest.id;
    buildVersion = newest.attributes.version;
  }

  await client.patch(`/v1/appStoreVersions/${version.id}/relationships/build`, {
    data: { type: "builds", id: buildId },
  });

  return (
    `Attached build ${buildVersion} [${buildId}] to version ${version.attributes.versionString}.\n` +
    "Run release_preflight, then submit_for_review."
  );
}
