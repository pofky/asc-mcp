/**
 * metadata_diff picks the pair to compare. A live app with a release history
 * and nothing in preparation (the common case: 7 of the operator's 13 apps on
 * 30 Nov 2026) used to compare the live version with itself and answer "only
 * one version".
 */
import { describe, it, expect } from "vitest";
import { metadataDiff } from "../src/tools/metadata-diff.js";
import type { ASCClient } from "../src/client.js";

type V = { id: string; versionString: string; appStoreState: string; platform?: string; createdDate?: string };

function account(versions: V[], locs: Record<string, Record<string, string>>): { client: ASCClient; paths: string[] } {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    if (path.endsWith("/appStoreVersions")) {
      return {
        data: versions.map((v) => ({
          id: v.id,
          type: "appStoreVersions",
          attributes: { versionString: v.versionString, appStoreState: v.appStoreState, platform: v.platform ?? "IOS", createdDate: v.createdDate },
        })),
      };
    }
    const m = path.match(/appStoreVersions\/([^/]+)\/appStoreVersionLocalizations/);
    if (m) return { data: [{ id: `loc-${m[1]}`, type: "appStoreVersionLocalizations", attributes: { locale: "en-US", ...locs[m[1]] } }] };
    return { data: [] };
  };
  return { client: { get, getAll: get } as unknown as ASCClient, paths };
}

describe("metadata_diff chooses what to compare", () => {
  it("live app, nothing being prepared: newest against the one before it", async () => {
    const { client } = account(
      [
        { id: "v12", versionString: "1.2", appStoreState: "READY_FOR_SALE", createdDate: "2026-11-10T00:00:00Z" },
        { id: "v11", versionString: "1.1", appStoreState: "REPLACED_WITH_NEW_VERSION", createdDate: "2026-11-03T00:00:00Z" },
        { id: "v10", versionString: "1.0", appStoreState: "REPLACED_WITH_NEW_VERSION", createdDate: "2026-10-12T00:00:00Z" },
      ],
      { v12: { whatsNew: "Faster sync" }, v11: { whatsNew: "Dark mode" } },
    );
    const out = await metadataDiff(client, { app_id: "1" }, "pro");
    expect(out).not.toContain("only one version");
    expect(out).toContain("v1.1 (REPLACED_WITH_NEW_VERSION) -> v1.2 (READY_FOR_SALE)");
    expect(out).toContain("No version is being prepared");
  });

  it("orders by creation date, not by Apple's list order", async () => {
    const { client } = account(
      [
        { id: "v10", versionString: "1.0", appStoreState: "REPLACED_WITH_NEW_VERSION", createdDate: "2026-10-12T00:00:00Z" },
        { id: "v12", versionString: "1.2", appStoreState: "READY_FOR_SALE", createdDate: "2026-11-10T00:00:00Z" },
        { id: "v11", versionString: "1.1", appStoreState: "REPLACED_WITH_NEW_VERSION", createdDate: "2026-11-03T00:00:00Z" },
      ],
      {},
    );
    expect(await metadataDiff(client, { app_id: "1" }, "pro")).toContain("v1.1 (REPLACED_WITH_NEW_VERSION) -> v1.2 (READY_FOR_SALE)");
  });

  it("a version in preparation is still compared with the live one", async () => {
    const { client } = account(
      [
        { id: "v13", versionString: "1.3", appStoreState: "PREPARE_FOR_SUBMISSION", createdDate: "2026-11-20T00:00:00Z" },
        { id: "v12", versionString: "1.2", appStoreState: "READY_FOR_SALE", createdDate: "2026-11-10T00:00:00Z" },
        { id: "v11", versionString: "1.1", appStoreState: "REPLACED_WITH_NEW_VERSION", createdDate: "2026-11-03T00:00:00Z" },
      ],
      {},
    );
    const out = await metadataDiff(client, { app_id: "1" }, "pro");
    expect(out).toContain("v1.2 (READY_FOR_SALE) -> v1.3 (PREPARE_FOR_SUBMISSION)");
    expect(out).not.toContain("No version is being prepared");
  });

  it("never pairs versions from two platforms", async () => {
    const { client } = account(
      [
        { id: "mac", versionString: "2.0", appStoreState: "READY_FOR_SALE", platform: "MAC_OS", createdDate: "2026-11-10T00:00:00Z" },
        { id: "ios", versionString: "1.0", appStoreState: "READY_FOR_SALE", platform: "IOS", createdDate: "2026-11-01T00:00:00Z" },
      ],
      {},
    );
    expect(await metadataDiff(client, { app_id: "1" }, "pro")).toBe("This app has only one version, so there is nothing to compare yet.");
  });
});
