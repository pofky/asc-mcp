import { describe, it, expect } from "vitest";
import worker from "../src/index.js";

// What the privacy page says about email must match what the mail provider does:
// Brevo records delivery per message, and counts opens and clicks unlinked to
// the address since 18 Dec 2026 (per person before that).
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
    expect(page).toContain("counts that a message was opened");
    expect(page).toContain("counts clicks");
    expect(page).toContain("delivered or bounced, and we read that per message");
    expect(page).toContain("Delivery, open and click records held by our email provider");
  });

  // Brevo's "anonymous email tracking" was switched on 18 Dec 2026 (operator,
  // Brevo > Transactional emails > Tracking). The page must not claim we can
  // still see who opened what, and must own the per-person records before it.
  it("says opens and clicks are anonymous now, and that older mail was tracked per person", async () => {
    const page = await privacyPage();
    expect(page).toContain("anonymous tracking is on");
    expect(page).toContain("Brevo does not show us whether you opened a message");
    expect(page).toContain("still receive the image request and the link redirect");
    expect(page).toContain("Messages sent before that date were tracked per person");
    expect(page).not.toContain("We can see them per message");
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
