import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseInitArgs } from "../src/setup.js";

/**
 * The documented install path is a coding agent running
 * `npx @pofky/asc-mcp init --write`, and an agent has no terminal. Until
 * 2026-08-31 that case printed one line of advice and wrote nothing, even when
 * the .p8 had been found and ASC_ISSUER_ID was already set, so the user ended
 * up with no server block and a failure that looked like the package.
 *
 * These drive the built CLI with stdin piped, which is the only way to
 * reproduce a non-TTY run honestly.
 */
describe("init in a non-interactive shell", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  function scratch(): string {
    const d = mkdtempSync(join(tmpdir(), "asc-init-"));
    dirs.push(d);
    return d;
  }

  /** Run the compiled CLI with stdin piped, so process.stdin.isTTY is false. */
  function runInit(home: string, env: Record<string, string>, args: string[] = []) {
    try {
      return execFileSync(process.execPath, [join(process.cwd(), "dist/index.js"), "init", ...args], {
        cwd: home,
        env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
        input: "",
        encoding: "utf-8",
      });
    } catch (err) {
      // A run that cannot finish exits non-zero on purpose. Its output is
      // exactly what this suite is asserting about, so keep it.
      return String((err as { stdout?: string }).stdout ?? "");
    }
  }

  const KEY_ENV = {
    ASC_KEY_ID: "ABCDE12345",
    ASC_PRIVATE_KEY_PATH: "/keys/AuthKey_ABCDE12345.p8",
  };

  it("prints a complete, paste-ready block when everything is known", () => {
    const out = runInit(scratch(), { ...KEY_ENV, ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555" });
    const block = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    expect(block.mcpServers["asc-mcp"].env).toEqual({
      ASC_KEY_ID: "ABCDE12345",
      ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555",
      ASC_PRIVATE_KEY_PATH: "/keys/AuthKey_ABCDE12345.p8",
    });
  });

  it("writes the block into the one config that exists", () => {
    const home = scratch();
    const path = join(home, ".claude.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: "x" } } }));

    runInit(home, { ...KEY_ENV, ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555" }, ["--write"]);

    const cfg = JSON.parse(readFileSync(path, "utf-8"));
    expect(cfg.mcpServers["asc-mcp"].env.ASC_ISSUER_ID).toBe("11111111-2222-4333-8444-555555555555");
    expect(cfg.mcpServers.other).toEqual({ command: "x" });
    expect(existsSync(`${path}.bak`)).toBe(true);
  });

  it("writes where --config points, even with no config there yet", () => {
    const home = scratch();
    const path = join(home, "picked.json");

    runInit(home, { ...KEY_ENV, ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555" }, ["--write", "--config", path]);

    const cfg = JSON.parse(readFileSync(path, "utf-8"));
    expect(cfg.mcpServers["asc-mcp"].env.ASC_ISSUER_ID).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("still prints the block when the chosen config is not valid JSON", () => {
    const home = scratch();
    const path = join(home, "broken.json");
    writeFileSync(path, "{not json");

    const out = runInit(home, { ...KEY_ENV, ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555" }, ["--write", "--config", path]);

    // The file is left alone, the user is told why, and the block they need is
    // printed, instead of "wrote" being assumed and nothing being shown.
    expect(readFileSync(path, "utf-8")).toBe("{not json");
    expect(out).toContain("Could not parse");
    expect(out).toContain("paste the block printed below");
    expect(out).toContain("Paste this into your client's MCP config");
    const block = JSON.parse(out.slice(out.indexOf("{\n"), out.lastIndexOf("}") + 1));
    expect(block.mcpServers["asc-mcp"].env.ASC_ISSUER_ID).toBe("11111111-2222-4333-8444-555555555555");
    expect(out).not.toContain("Restart your MCP client, then run");
  });

  it("takes the Issuer ID from a flag, so nothing has to be in the environment", () => {
    const out = runInit(scratch(), KEY_ENV, ["--issuer", "66666666-7777-4888-9999-aaaaaaaaaaaa"]);
    expect(out).toContain('"ASC_ISSUER_ID": "66666666-7777-4888-9999-aaaaaaaaaaaa"');
  });

  it("refuses an Issuer ID that is not a UUID and writes nothing", () => {
    const home = scratch();
    writeFileSync(join(home, ".claude.json"), "{}");
    const out = runInit(home, KEY_ENV, ["--write", "--issuer", "notauuid"]);
    expect(out).toContain('"notauuid" is not an Issuer ID');
    expect(out).toContain("Nothing was written");
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf-8"))).toEqual({});
  });

  it("names what is missing instead of inventing it", () => {
    const out = runInit(scratch(), {});
    expect(out).toContain("Still needed");
    expect(out).toContain("--issuer");
    // Nothing paste-ready, because a config with a guessed Issuer ID is worse
    // than no config at all: it fails at Apple's auth with a confusing error.
    expect(out).not.toContain("mcpServers");
  });

  it("refuses to choose when several client configs exist", () => {
    const home = scratch();
    writeFileSync(join(home, ".claude.json"), "{}");
    writeFileSync(join(home, ".mcp.json"), "{}");

    const out = runInit(home, { ...KEY_ENV, ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555" }, ["--write"]);

    expect(out).toContain("More than one client config exists");
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf-8"))).toEqual({});
  });
});

describe("parseInitArgs", () => {
  it("reads every value the interactive flow would ask for", () => {
    expect(
      parseInitArgs([
        "node", "asc-mcp", "init", "--write",
        "--issuer", "u", "--key-id", "K", "--key-path", "/p.p8",
        "--license", "ASC-1", "--config", "/c.json",
      ]),
    ).toEqual({
      write: true, issuerId: "u", keyId: "K", keyPath: "/p.p8",
      licenseKey: "ASC-1", configPath: "/c.json",
    });
  });

  it("does not swallow the next flag as a value", () => {
    const opts = parseInitArgs(["node", "asc-mcp", "init", "--issuer", "--write"]);
    expect(opts.issuerId).toBeUndefined();
    expect(opts.write).toBe(true);
  });
});

describe("unknown CLI command", () => {
  /**
   * A typo used to fall through to the MCP server, which then sat on stdio
   * waiting for a JSON-RPC frame no human is going to type. From a terminal
   * that is indistinguishable from a hang.
   */
  it("says so instead of starting the server", () => {
    let stdout = "";
    let stderr = "";
    let code = 0;
    try {
      stdout = execFileSync(process.execPath, [join(process.cwd(), "dist/index.js"), "int"], {
        encoding: "utf-8",
        input: "",
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      code = e.status ?? 0;
      stdout = String(e.stdout ?? "");
      stderr = String(e.stderr ?? "");
    }
    expect(code).toBe(1);
    expect(stderr + stdout).toContain('unknown command "int"');
  });
});
