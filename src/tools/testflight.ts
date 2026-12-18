import { ASCAPIError, type ASCClient } from "../client.js";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";
import { INTERNAL_TESTER_MANUAL } from "./testflight-setup.js";
import { appExists, appNotFound } from "./app-exists.js";

interface GroupAttrs {
  name: string;
  isInternalGroup: boolean;
  hasAccessToAllBuilds?: boolean;
}
interface BuildAttrs {
  version: string;
  processingState: string;
}

/** List the app's TestFlight beta groups. */
export async function listBetaGroups(
  client: ASCClient,
  args: { app_id: string },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Listing beta groups", "list_beta_groups");
  if (gate) return gate;

  const res = await client.get<GroupAttrs>("/v1/betaGroups", {
    "filter[app]": args.app_id,
    "fields[betaGroups]": "name,isInternalGroup",
    limit: "50",
  });
  const groups = Array.isArray(res.data) ? res.data : [res.data];
  if (!groups.length) {
    if (!(await appExists(client, args.app_id))) return appNotFound(args.app_id);
    return "No beta groups for this app. The AI calls create_beta_group (internal: true for your own team, false for outside testers; confirm:true to create), then list_beta_groups again.";
  }
  return (
    "Beta groups:\n" +
    groups
      .map((g) => `- ${g.attributes.name} [${g.id}]${g.attributes.isInternalGroup ? " (internal)" : ""}`)
      .join("\n")
  );
}

/**
 * What to say when the group already gets every build. It claims nothing about one build: Apple adds a build only
 * once it is VALID, and a build missing export compliance still does not reach testers.
 */
function allBuildsGroupNote(groupId: string): string {
  return (
    `Nothing to assign: group ${groupId} is an internal group with access to all builds. Apple adds every build to it ` +
    "on its own once processing finishes, so a manual add is refused and not needed.\n\n" +
    "Next: the AI calls list_builds to check the build is VALID (wait_for_build if it is still processing). " +
    "Its testers then install it from the TestFlight app. If they still do not see it, the build is waiting on " +
    "export compliance: the AI calls set_app_metadata with uses_non_exempt_encryption."
  );
}

/** Assign a build to a TestFlight beta group so testers can install it. */
export async function assignBuildToGroup(
  client: ASCClient,
  args: { app_id: string; group_id: string; build_id?: string; confirm?: boolean },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Assigning a build to TestFlight", "assign_build_to_group");
  if (gate) return gate;

  // Asking a human to approve a send to a group that does not exist wastes the one
  // question this tool gets to ask.
  let group: { attributes?: GroupAttrs } | undefined;
  try {
    const g = await client.get<GroupAttrs>(`/v1/betaGroups/${args.group_id}`, {
      "fields[betaGroups]": "name,isInternalGroup,hasAccessToAllBuilds",
    });
    group = Array.isArray(g.data) ? undefined : g.data;
  } catch (err) {
    if (err instanceof ASCAPIError && err.status === 404) return `Error: no beta group with id ${args.group_id}.\n\nNext: the AI calls list_beta_groups with the app id, then retries with a group id from it.`;
    throw err;
  }

  // An internal group with access to all builds gets every build on its own and Apple refuses a manual add.
  // Answer before the confirm prompt: that prompt would warn about a notification this call can never send.
  if (group?.attributes?.isInternalGroup && group.attributes.hasAccessToAllBuilds) {
    return allBuildsGroupNote(args.group_id);
  }

  // Real people get a push notification the moment this lands, and it cannot be
  // recalled. Worse without build_id: the tool picks the newest VALID build,
  // which may be a throwaway the developer uploaded to test something, and
  // ships it to every tester in the group.
  if (!args.confirm) {
    return (
      `This makes ${args.build_id ? `build ${args.build_id}` : "the newest processed build"} available to every ` +
      `tester in group ${args.group_id}. Apple notifies them immediately and the notification cannot be recalled.\n\n` +
      (args.build_id
        ? ""
        : "No build_id was given, so the newest VALID build would be used. Check it with list_builds first if you are not sure which that is.\n\n") +
      "Re-run with confirm: true to proceed."
    );
  }

  let buildId = args.build_id;
  let buildVersion = buildId ?? "";
  if (!buildId) {
    const res = await client.get<BuildAttrs>("/v1/builds", {
      "filter[app]": args.app_id,
      "filter[processingState]": "VALID",
      sort: "-uploadedDate",
      "fields[builds]": "version",
      limit: "1",
    });
    const builds = Array.isArray(res.data) ? res.data : [res.data];
    const newest = builds[0];
    if (!newest) {
      return "No processed (VALID) build available yet, so nothing was assigned. If one was just uploaded, the AI calls wait_for_build, then assign_build_to_group again. If list_builds shows none, the AI uploads one with upload_binary first.";
    }
    buildId = newest.id;
    buildVersion = newest.attributes.version;
  }

  try {
    await client.post(`/v1/betaGroups/${args.group_id}/relationships/builds`, {
      data: [{ type: "builds", id: buildId }],
    });
  } catch (err) {
    // Fallback when the group read above did not carry hasAccessToAllBuilds: Apple answers the manual add with
    // 422 "Cannot add internal group to a build." Nothing is wrong and nothing needs fixing.
    if (err instanceof ASCAPIError && err.status === 422 && /internal group/i.test(err.body)) {
      return allBuildsGroupNote(args.group_id);
    }
    throw err;
  }
  return `Assigned build ${buildVersion} [${buildId}] to beta group ${args.group_id}. Testers can now install it.`;
}

/** Invite an external tester by email and add them to a beta group. */
interface UserAttrs { username: string; firstName?: string; lastName?: string; roles?: string[] }

/** Adds an App Store Connect user to an internal group (POST /v1/betaTesters with the group). */
async function addInternalTester(
  client: ASCClient,
  args: { group_id: string; email: string; confirm?: boolean },
): Promise<string> {
  let users: { id: string; attributes: UserAttrs }[];
  try {
    users = (await client.getAll<UserAttrs>("/v1/users", { limit: "200", "fields[users]": "username,firstName,lastName,roles" })).data as never;
  } catch (err) {
    if (err instanceof ASCAPIError && (err.status === 403 || err.status === 401)) {
      return `Group ${args.group_id} is internal, and this API key cannot read the account's users (Apple said ${err.status}), so nothing was added. An Admin key can. ${INTERNAL_TESTER_MANUAL}`;
    }
    throw err;
  }
  const want = args.email.trim().toLowerCase();
  const user = users.find((u) => u.attributes.username?.toLowerCase() === want);
  if (!user) {
    const names = users.map((u) => `${u.attributes.firstName ?? ""} ${u.attributes.lastName ?? ""}`.trim()).filter(Boolean);
    return (
      `${args.email} is not a user on this App Store Connect account, so it cannot join internal group ${args.group_id}; nothing was sent. ` +
      `Internal testers must be account users (${names.length} on the account${names.length ? ": " + names.join(", ") : ""}). ` +
      "Next: the AI calls invite_beta_tester again with one of their emails, or the human adds the person in Users and Access first, or uses an external group."
    );
  }
  const name = `${user.attributes.firstName ?? ""} ${user.attributes.lastName ?? ""}`.trim();
  if (!args.confirm) {
    return `This adds ${name || args.email} (${args.email}), a user on the account, to internal group ${args.group_id}. Apple may email them that a build is ready. Re-run with confirm: true.`;
  }
  try {
    await client.post("/v1/betaTesters", {
      data: {
        type: "betaTesters",
        attributes: { email: user.attributes.username, firstName: user.attributes.firstName ?? "", lastName: user.attributes.lastName ?? "" },
        relationships: { betaGroups: { data: [{ type: "betaGroups", id: args.group_id }] } },
      },
    });
  } catch (err) {
    if (err instanceof ASCAPIError && err.status === 409) {
      return `${name || args.email} is already a tester in internal group ${args.group_id} (Apple said 409). Nothing changed.`;
    }
    throw err;
  }
  return `Added ${name || args.email} to internal group ${args.group_id}. They install builds from the TestFlight app on a device signed in with that Apple Account.`;
}

export async function inviteBetaTester(
  client: ASCClient,
  args: { group_id: string; email: string; first_name?: string; last_name?: string; confirm?: boolean },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Inviting a beta tester", "invite_beta_tester");
  if (gate) return gate;

  // Validate before asking to confirm. Prompting someone to approve sending to
  // "not-an-email" wastes the one question this tool gets to ask, and the whole
  // point of the prompt is to put a real address in front of a human.
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(args.email)) {
    return `"${args.email}" is not a valid email.`;
  }

  // Asking a human to approve a send to a group that does not exist wastes the one
  // question this tool gets to ask.
  try {
    const g = await client.get<GroupAttrs>(`/v1/betaGroups/${args.group_id}`, { "fields[betaGroups]": "name,isInternalGroup" });
    // An internal group takes App Store Connect users only. Match the email to
    // a user on the account before asking to confirm, and use their own name.
    if (!Array.isArray(g.data) && g.data?.attributes?.isInternalGroup) {
      return addInternalTester(client, args);
    }
  } catch (err) {
    if (err instanceof ASCAPIError && err.status === 404) return `Error: no beta group with id ${args.group_id}.\n\nNext: the AI calls list_beta_groups with the app id, then retries with a group id from it.`;
    throw err;
  }

  // Apple emails a real human the instant this succeeds, from the developer's
  // own account, and there is no recall. An address read out of conversation
  // context is exactly the kind of thing an agent gets subtly wrong.
  if (!args.confirm) {
    return (
      `This sends a TestFlight invitation email from your developer account to ${args.email}, immediately ` +
      `and irrevocably.\n\nCheck the address is right, then re-run with confirm: true.`
    );
  }

  await client.post("/v1/betaTesters", {
    data: {
      type: "betaTesters",
      attributes: {
        email: args.email,
        firstName: args.first_name ?? "",
        lastName: args.last_name ?? "",
      },
      relationships: {
        betaGroups: { data: [{ type: "betaGroups", id: args.group_id }] },
      },
    },
  });
  return `Invited ${args.email} to beta group ${args.group_id}. Apple emails them a TestFlight invite.`;
}
