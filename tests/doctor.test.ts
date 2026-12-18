import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runDoctor, formatDoctor, trialDaysLeft } from "../src/doctor.js";
import { clearLicenseCache } from "../src/license.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";

const SAVED = { ...process.env };

/** A real P-256 key in Apple's .p8 format (PKCS#8 PEM), made fresh per run. */
const P8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

describe("runDoctor", () => {
  beforeEach(() => {
    delete process.env.ASC_KEY_ID;
    delete process.env.ASC_ISSUER_ID;
    delete process.env.ASC_PRIVATE_KEY_PATH;
    delete process.env.ASC_LICENSE_KEY;
  });
  afterEach(() => {
    process.env = { ...SAVED };
    clearLicenseCache();
    vi.restoreAllMocks();
  });

  it("fails clearly when nothing is configured, and never throws", async () => {
    // Point discovery at a definitely-missing path so no real key is found.
    process.env.ASC_PRIVATE_KEY_PATH = "/nonexistent/AuthKey_ABC0000000.p8";
    const report = await runDoctor();
    expect(report.healthy).toBe(false);
    const text = formatDoctor(report);
    expect(text).toContain("Issuer ID");
    expect(text).toContain("Not ready yet");
    // Every failing check carries an actionable fix.
    for (const c of report.checks) {
      if (c.status === "fail") expect(c.fix, `${c.name} needs a fix`).toBeTruthy();
    }
  });

  /**
   * The Claude Desktop bundle and the plugin hand over a key chosen in a file
   * picker: ASC_PRIVATE_KEY_PATH with no ASC_KEY_ID. The server reads the Key ID
   * from the filename and works; through 1.14.1 this check did not, so a
   * working install was told "Not ready yet" and that the trial had to wait.
   */
  it("reads the Key ID from a key file outside the standard folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-doctor-picked-"));
    const picked = join(dir, "AuthKey_ABC0000000.p8");
    writeFileSync(picked, P8);
    process.env.ASC_PRIVATE_KEY_PATH = picked;
    const report = await runDoctor();
    const keyId = report.checks.find((c) => c.name === "Key ID");
    expect(keyId?.status).toBe("ok");
    expect(report.checks.find((c) => c.name === "API key file (.p8)")?.status).toBe("ok");
  });

  it("fails a key file that is not a private key, instead of an OpenSSL error blamed on the network", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-doctor-corrupt-"));
    const bad = join(dir, "AuthKey_ABC0000000.p8");
    writeFileSync(bad, "not a key");
    process.env.ASC_PRIVATE_KEY_PATH = bad;
    process.env.ASC_ISSUER_ID = "69a6de70-03db-47e3-e053-5b8c7c11a4d1";
    const report = await runDoctor();
    const file = report.checks.find((c) => c.name === "API key file (.p8)");
    expect(file?.status).toBe("fail");
    expect(file?.detail).toContain("not a readable .p8");
    expect(report.checks.find((c) => c.name === "Live connection")?.status).toBe("warn");
  });

  it("names a malformed Issuer ID and Key ID instead of passing them to Apple", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asc-doctor-format-"));
    const key = join(dir, "AuthKey_ABC0000000.p8");
    writeFileSync(key, P8);
    process.env.ASC_PRIVATE_KEY_PATH = key;
    process.env.ASC_KEY_ID = "short";
    process.env.ASC_ISSUER_ID = "notauuid";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const report = await runDoctor();
    expect(report.checks.find((c) => c.name === "Key ID")?.status).toBe("fail");
    const issuer = report.checks.find((c) => c.name === "Issuer ID");
    expect(issuer?.status).toBe("fail");
    expect(issuer?.fix).toContain("UUID");
    expect(report.checks.find((c) => c.name === "Live connection")?.status).toBe("warn");
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("api.appstoreconnect.apple.com"))).toBe(false);
  });

  it("skips the live connection when credentials are incomplete", async () => {
    process.env.ASC_PRIVATE_KEY_PATH = "/nonexistent/AuthKey_ABC0000000.p8";
    const report = await runDoctor();
    const live = report.checks.find((c) => c.name === "Live connection");
    expect(live?.status).toBe("warn");
  });

  it("reports free tier when no license key is set", async () => {
    process.env.ASC_PRIVATE_KEY_PATH = "/nonexistent/AuthKey_ABC0000000.p8";
    const report = await runDoctor();
    const lic = report.checks.find((c) => c.name === "License");
    expect(lic?.status).toBe("warn");
    expect(lic?.detail.toLowerCase()).toContain("free");
  });

  /**
   * A finished trial is not a broken key. The old copy sent that person to look
   * up a license that is working exactly as designed, and hid the two things
   * they need at that moment: the price and the link.
   */
  it("says the trial ended, rather than blaming the key", async () => {
    process.env.ASC_LICENSE_KEY = "ASC-EXPIRED-0000-0000-0000";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ valid: false, tier: "free", reason: "trial_expired" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const text = formatDoctor(await runDoctor());
    expect(text).toContain("free trial has ended");
    expect(text).toContain("$9/month");
    expect(text).not.toContain("did not validate as Pro");
  });

  /**
   * A declined renewal is not a broken key either. Row 41 on 7 September 2026:
   * the card was refused for insufficient funds, Polar revoked the
   * subscription, and doctor told a customer who had been paying since August
   * that a key "did not validate", sending them to re-check something that was
   * never wrong.
   */
  it("names a declined renewal instead of blaming the key", async () => {
    process.env.ASC_LICENSE_KEY = "ASC-REVOKED-0000-0000-0000";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ valid: false, tier: "free", reason: "revoked" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const text = formatDoctor(await runDoctor());
    expect(text).toContain("renewal payment that did not go through");
    expect(text).not.toContain("did not validate as Pro");
  });

  /**
   * The trial clock. A live trial validates as Pro, and the line used to say
   * only "all tools unlocked", so the one number a trial user needs was the one
   * thing the product never told them. Six trials expired in 2026 and none
   * converted.
   */
  const proTrial = (expires: string) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ valid: true, tier: "pro", trial: true, expires }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

  it("counts the days left on a trial instead of just saying Pro", async () => {
    process.env.ASC_LICENSE_KEY = "ASC-AAAAA-BBBBB-CCCCC-DDDDD";
    proTrial(inDays(5));
    const report = await runDoctor();
    const lic = report.checks.find((c) => c.name === "License");
    expect(lic?.status).toBe("ok");
    expect(lic?.detail).toContain("5 days left");
  });

  it("warns and names the price in the last two days, while the key still works", async () => {
    process.env.ASC_LICENSE_KEY = "ASC-AAAAA-BBBBB-CCCCC-DDDDD";
    proTrial(inDays(1));
    const report = await runDoctor();
    const lic = report.checks.find((c) => c.name === "License");
    expect(lic?.status).toBe("warn");
    expect(lic?.detail).toContain("1 day left");
    expect(lic?.fix).toContain("$9/month");
    // A trial nearly up is a warning, never a failure: the key is fine, and a
    // fail here would read as "your license is broken" two days early.
    expect(report.checks.every((c) => c.name !== "License" || c.status !== "fail")).toBe(true);
  });

  it("says a subscription is Pro without inventing a countdown", async () => {
    process.env.ASC_LICENSE_KEY = "ASC-AAAAA-BBBBB-CCCCC-DDDDD";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ valid: true, tier: "pro", expires: inDays(28) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const lic = (await runDoctor()).checks.find((c) => c.name === "License");
    expect(lic?.status).toBe("ok");
    expect(lic?.detail).toBe("Pro: all tools unlocked.");
  });
});

describe("trialDaysLeft", () => {
  const now = new Date("2026-09-03T12:00:00.000Z");

  it("rounds a partial day up, because the key does still work", () => {
    expect(trialDaysLeft("2026-09-03T18:00:00.000Z", now)).toBe(1);
  });

  it("floors at zero rather than counting backwards", () => {
    expect(trialDaysLeft("2026-09-01T12:00:00.000Z", now)).toBe(0);
  });

  it("returns null for anything it cannot count, so no line is shown", () => {
    expect(trialDaysLeft(undefined, now)).toBeNull();
    expect(trialDaysLeft("whenever", now)).toBeNull();
  });
});
