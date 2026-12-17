/**
 * POST /trial/submitted: a trial covers one release, so its first successful
 * submission to App Review starts the trial's last TRIAL_AFTER_SUBMIT_DAYS.
 * Against a real SQLite table built from `schema.sql`, with the worker's own SQL.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { TRIAL_AFTER_SUBMIT_DAYS, TRIAL_DAYS, trialExpiry, trialExpiryAfterSubmit } from "../src/logic.js";

type Env = Parameters<typeof worker.fetch>[1];

const DAY = 24 * 60 * 60 * 1000;
const START = new Date("2026-12-01T10:00:00.000Z");
const at = (days: number) => new Date(START.getTime() + days * DAY);

function d1(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = db.prepare(sql);
      return {
        bind(...a: unknown[]) {
          args = a;
          return this;
        },
        async all<T>() {
          return { results: stmt.all(...(args as never[])) as T[] };
        },
        async first<T>() {
          return (stmt.get(...(args as never[])) as T | undefined) ?? null;
        },
        async run() {
          stmt.run(...(args as never[]));
          return {};
        },
      };
    },
  };
}

let db: DatabaseSync;
let env: Env;

function insert(row: Record<string, string | number | null>) {
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO licenses (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
  ).run(...(Object.values(row) as never[]));
}

function trialRow(over: Record<string, string | number | null> = {}) {
  insert({
    key: "ASC-TRIAL",
    email: "dev@example.com",
    source: "trial",
    expires_at: trialExpiry(START),
    trial_fingerprint: "a".repeat(64),
    created_at: "2026-12-01 10:00:00",
    ...over,
  });
}

function stored(key = "ASC-TRIAL") {
  return db.prepare("SELECT expires_at, trial_submitted_at FROM licenses WHERE key = ?").get(key) as {
    expires_at: string;
    trial_submitted_at: string | null;
  };
}

async function submitted(body: unknown, when: Date) {
  vi.setSystemTime(when);
  const res = await worker.fetch(
    new Request("https://worker.test/trial/submitted", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
    { waitUntil() {} } as never,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf-8"));
  env = { DB: d1(db) } as unknown as Env;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("trialExpiryAfterSubmit", () => {
  it("pulls a far expiry in to the post-submit window", () => {
    const now = at(3);
    expect(trialExpiryAfterSubmit(trialExpiry(START), now)).toBe(
      new Date(now.getTime() + TRIAL_AFTER_SUBMIT_DAYS * DAY).toISOString(),
    );
  });

  it("never extends a trial that ends sooner", () => {
    const end = trialExpiry(START);
    expect(trialExpiryAfterSubmit(end, at(TRIAL_DAYS - 2))).toBe(end);
  });

  it("reads the space-separated SQLite shape", () => {
    expect(trialExpiryAfterSubmit("2026-12-02 10:00:00", at(0))).toBe("2026-12-02T10:00:00.000Z");
  });
});

describe("POST /trial/submitted", () => {
  it("ends the trial TRIAL_AFTER_SUBMIT_DAYS after the first submission", async () => {
    trialRow();
    const now = at(3);
    const res = await submitted({ key: "ASC-TRIAL" }, now);
    const expected = new Date(now.getTime() + TRIAL_AFTER_SUBMIT_DAYS * DAY).toISOString();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, expires: expected, days_remaining: TRIAL_AFTER_SUBMIT_DAYS });
    expect(String(res.body.checkout_url)).toContain("utm_content=trial_submitted");
    expect(stored()).toEqual({ expires_at: expected, trial_submitted_at: now.toISOString() });
    const intent = db.prepare("SELECT kind, tool, count FROM intent_events").all();
    expect(intent).toEqual([{ kind: "trial_submitted", tool: "submit_for_review", count: 1 }]);
  });

  it("keeps the first window on a resubmission after a rejection", async () => {
    trialRow();
    const first = await submitted({ key: "ASC-TRIAL" }, at(3));
    const second = await submitted({ key: "ASC-TRIAL" }, at(5));
    expect(second.body.expires).toBe(first.body.expires);
    expect(stored().trial_submitted_at).toBe(at(3).toISOString());
    expect(db.prepare("SELECT count FROM intent_events").get()).toEqual({ count: 1 });
  });

  it("does not lengthen a trial near its 30-day cap", async () => {
    trialRow();
    const res = await submitted({ key: "ASC-TRIAL" }, at(TRIAL_DAYS - 1));
    expect(res.body.expires).toBe(trialExpiry(START));
  });

  it("leaves a paid key alone", async () => {
    insert({ key: "ASC-PAID", email: "dev@example.com", source: "polar", expires_at: at(40).toISOString() });
    const res = await submitted({ key: "ASC-PAID" }, at(3));
    expect(res.body).toEqual({ ok: false, error: "not_trial" });
    expect(stored("ASC-PAID")).toEqual({ expires_at: at(40).toISOString(), trial_submitted_at: null });
  });

  it("answers an ended or unknown trial with ok false, not an error", async () => {
    trialRow();
    expect((await submitted({ key: "ASC-TRIAL" }, at(TRIAL_DAYS + 1))).body).toEqual({ ok: false, error: "not_trial" });
    expect((await submitted({ key: "ASC-NOPE" }, at(1))).body).toEqual({ ok: false, error: "not_trial" });
    expect(stored().trial_submitted_at).toBeNull();
  });

  it("refuses a malformed body with 400", async () => {
    expect((await submitted("not json", at(1))).status).toBe(400);
    expect((await submitted({ key: 7 }, at(1))).status).toBe(400);
  });

  it("degrades to ok false before the column is migrated", async () => {
    db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE licenses (id INTEGER PRIMARY KEY, key TEXT, tier TEXT DEFAULT 'pro', email TEXT, expires_at TEXT, active INTEGER DEFAULT 1, source TEXT)",
    );
    env = { DB: d1(db) } as unknown as Env;
    insert({ key: "ASC-TRIAL", source: "trial", expires_at: trialExpiry(START) });
    const res = await submitted({ key: "ASC-TRIAL" }, at(1));
    expect(res).toEqual({ status: 200, body: { ok: false, error: "unavailable" } });
  });
});
