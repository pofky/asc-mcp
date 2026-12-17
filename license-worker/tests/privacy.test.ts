import { describe, it, expect } from "vitest";
import worker from "../src/index.js";

// What the privacy page says about email must match what the mail provider does:
// Brevo records opens (and may record clicks), and we read those records.
async function privacyPage(): Promise<string> {
  const res = await worker.fetch(
    new Request("https://worker.test/privacy"),
    {} as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  return res.text();
}

describe("/privacy email tracking disclosure", () => {
  it("makes no unqualified 'no third-party trackers' claim", async () => {
    const page = await privacyPage();
    expect(page).not.toContain("no third-party trackers</li>");
    expect(page).toContain("Email is different: see Email delivery.");
  });

  it("discloses open and click records, their use and legal basis", async () => {
    const page = await privacyPage();
    expect(page).toContain("when it was opened");
    expect(page).toContain("it was clicked");
    expect(page).toContain("per message");
    expect(page).toContain("Delivery, open and click records held by our email provider");
  });

  it("shows the same date to readers and to search engines", async () => {
    const page = await privacyPage();
    const visible = /Last updated: ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(page)?.[1];
    const machine = /"dateModified":"(\d{4}-\d{2}-\d{2})"/.exec(page)?.[1];
    expect(visible).toBeDefined();
    expect(machine).toBeDefined();
    expect(new Date(`${visible} UTC`).toISOString().slice(0, 10)).toBe(machine);
  });
});
