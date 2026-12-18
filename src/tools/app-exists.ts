import type { ASCClient } from "../client.js";

/**
 * Apple answers a list filtered by a bogus app id with an empty list, and a
 * bogus app's reviews with 403, so "nothing here" can mean "no such app". Each
 * tool that reads an empty list checks which, so it never sends someone to
 * create a beta group, re-upload a build or chase a key role for an app that
 * does not exist (found 18 Dec on list_beta_groups, wait_for_build,
 * cancel_submission, list_reviews and triage_reviews).
 */
export async function appExists(client: ASCClient, appId: string): Promise<boolean> {
  return client
    .get(`/v1/apps/${appId}`, { "fields[apps]": "name" })
    .then(() => true)
    .catch(() => false);
}

export function appNotFound(appId: string): string {
  return `No app with id ${appId} in this account.\n\nNext: the AI calls list_apps to get the right app_id, then retries.`;
}
