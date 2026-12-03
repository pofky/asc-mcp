/**
 * A reply the tool itself reports as failed ("Error: ...", "No app with id ...")
 * reaches the client with isError: true and a Next: line, the same as a thrown
 * error. Before 1.14.1 over forty such replies went out as ordinary answers.
 * Driven over the wire against the built server, Pro and free.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { previewReplyKind } from "../src/gate.js";

const ENTRY = join(__dirname, "..", "dist", "index.js");

let server: Server | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  server?.close();
});

async function connect(license: "none" | "pro"): Promise<Client> {
  server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ valid: true, tier: "pro" }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const home = mkdtempSync(join(tmpdir(), "asc-failflag-"));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    ASC_KEY_ID: "x",
    ASC_ISSUER_ID: "x",
    ASC_PRIVATE_KEY_PATH: "/dev/null",
    ASC_LICENSE_API_URL: `http://127.0.0.1:${port}`,
  };
  if (license === "pro") env.ASC_LICENSE_KEY = "ASC-PAID";
  client = new Client({ name: "t", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: "ignore" }));
  return client;
}

function fixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "asc-failflag-repo-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "a");
  git("add", "a.txt");
  git("commit", "-q", "-m", "fix: the fixture commit");
  return repo;
}

type Reply = { isError?: boolean; content: { text: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })) as unknown as Reply;

describe("failed replies are flagged as errors over the wire", () => {
  beforeAll(() => {
    if (!existsSync(ENTRY)) throw new Error("dist/index.js is missing. Run `npm run build` first.");
  });

  it("Pro: a failed reply has isError and a Next: line; a good reply has neither", async () => {
    const c = await connect("pro");
    for (const [name, args] of [
      ["release_notes", { project_path: "/nonexistent-asc-dir" }],
      ["release_notes", { project_path: tmpdir() + "/../" }],
      ["release_notes", { project_path: fixtureRepo(), since_tag: "-bad" }],
      ["list_apps", { limit: 0 }],
      ["daily_briefing", { days: 0 }],
      ["upload_binary", { ipa_path: "/nonexistent-asc.ipa" }],
      ["build_and_archive", { project_path: "/nonexistent-asc.xcodeproj", scheme: "X", export_options_plist: "/nonexistent.plist" }],
      ["set_iap_review_screenshot", { app_id: "1", product_id: "p", file: "/nonexistent-asc.png" }],
      ["upload_screenshots", { app_id: "1", display_type: "APP_IPHONE_67", files: ["/nonexistent-asc.png"] }],
      ["register_bundle_id", { identifier: "bad id", name: "X" }],
      ["register_bundle_id", { identifier: "app.example.x", name: "X", capabilities: ["NOPE"] }],
      ["set_app_price", { app_id: "1", price_usd: -1 }],
    ] as const) {
      const r = await call(c, name, args);
      expect(r.isError, `${name} ${JSON.stringify(args)}: ${r.content[0].text}`).toBe(true);
      expect(r.content[0].text).toMatch(/^Error: /);
      expect(r.content[0].text).toContain("\n\nNext: ");
    }
    const ok = await call(c, "release_notes", { project_path: fixtureRepo(), max_commits: 1 });
    expect(ok.isError).toBeFalsy();
    expect(ok.content[0].text).toContain("the fixture commit");
  }, 40_000);

  it("free: a failed preview reply is flagged and does not spend a preview call", async () => {
    const c = await connect("none");
    const bad = await call(c, "release_notes", { project_path: "/nonexistent-asc-dir" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).not.toContain("Pro calls left");
    const good = await call(c, "release_notes", { project_path: fixtureRepo(), max_commits: 1 });
    expect(good.isError).toBeFalsy();
    expect(good.content[0].text).toContain("4 of 5 Pro calls left");
  }, 40_000);
});

describe("every reply the gate counts as failed names the next step", () => {
  it.each([
    "Error: limit must be between 1 and 200.\n\nNext: x",
    "No app with id 1 in this account.\n\nNext: x",
    "Invalid vendor number: Apple did not accept it, so no report was fetched.\n\nNext: x",
    "Could not fetch localizations for v1.0: boom\n\nNext: x",
  ])("%s", (text) => expect(previewReplyKind(text)).toBe("failed"));
});

describe("setup mode", () => {
  it("a refused asc_connect is flagged as an error", async () => {
    const home = mkdtempSync(join(tmpdir(), "asc-failflag-setup-"));
    client = new Client({ name: "t", version: "1" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home }, stderr: "ignore" }),
    );
    const r = await call(client, "asc_connect", { issuer_id: "not-a-uuid" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Nothing was changed");
  }, 20_000);
});

describe("asc_start_trial", () => {
  it("a trial the license server could not start is flagged, and a bad email names the next step", async () => {
    // Free tier (no key), and a license server that refuses the trial request
    // the way the real one refuses a malformed address.
    server = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/trial") {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "bad_request", message: "A valid email is required so we can send you the key." }));
        } else res.end(JSON.stringify({ valid: false, tier: "free" }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const home = mkdtempSync(join(tmpdir(), "asc-failflag-trial-"));
    client = new Client({ name: "t", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [ENTRY],
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          USERPROFILE: home,
          ASC_KEY_ID: "x",
          ASC_ISSUER_ID: "x",
          ASC_PRIVATE_KEY_PATH: "/dev/null",
          ASC_LICENSE_API_URL: `http://127.0.0.1:${port}`,
        },
        stderr: "ignore",
      }),
    );
    const r = await call(client, "asc_start_trial", { email: "not-an-email" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("A valid email is required");
    expect(r.content[0].text).toMatch(/Next: ask the user for their email address/);
  }, 20_000);
});
