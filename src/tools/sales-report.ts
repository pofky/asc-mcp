import type { ASCClient } from "../client.js";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";

export const salesReportDefinition = {
  name: "sales_report",
  description:
    "Download a sales/downloads summary report for a date range. Shows units sold, proceeds, and territory breakdown. Pro feature - requires license key.",
  inputSchema: {
    type: "object" as const,
    properties: {
      vendor_number: {
        type: "string",
        description:
          "Your vendor number, 8 to 9 digits, from App Store Connect > Sales and Trends (or Payments and Financial Reports > Vendor ID). Omit it and the tool tells you where to look.",
      },
      frequency: {
        type: "string",
        enum: ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"],
        description: "Report frequency (default: DAILY).",
      },
      report_date: {
        type: "string",
        description:
          "Report date in YYYY-MM-DD format. For WEEKLY reports, use any date in the desired week. For MONTHLY, use YYYY-MM. Default: yesterday.",
      },
    },
    required: [],
  },
};

/**
 * Leads with "No sales report available", which the preview gate counts as an
 * empty reply (nothing to show, not charged), unlike the client's own 404
 * string that did not match it.
 */
function noReport(reportDate: string, frequency: string, why: string): string {
  return (
    `No sales report available for ${reportDate} (${frequency}): ${why}. ` +
    "Apple publishes daily reports 1 to 2 days late, and only for days with sales. " +
    "The AI calls sales_report again with an earlier report_date, or with frequency WEEKLY or MONTHLY (report_date as YYYY-MM for MONTHLY)."
  );
}

export async function salesReport(
  client: ASCClient,
  args: { vendor_number?: string; frequency?: string; report_date?: string },
  tier: Tier,
): Promise<string> {
  // An agent cannot discover the vendor number: it is only shown in the ASC
  // website. Say where it is instead of failing schema validation, which used to
  // surface as a raw zod dump.
  if (!args.vendor_number) {
    return (
      "Need your vendor number first. Find it in App Store Connect > Sales and Trends, " +
      "top-left account picker (or Payments and Financial Reports > Vendor ID). " +
      "It is 8 to 9 digits, the same for every app in the account, and worth saving: " +
      "https://appstoreconnect.apple.com/trends\n\n" +
      "Then call sales_report again with vendor_number set."
    );
  }

  const gate = requirePro(tier, "Sales reports", "sales_report");
  if (gate) return gate;

  const frequency = args.frequency || "DAILY";
  const reportDate =
    args.report_date || getYesterday();
  // Apple answers a future date with a 500 that reads as an outage, so a retry
  // never helps (found 18 Dec). Compared as text: YYYY-MM-DD and YYYY-MM both
  // sort correctly against today's date in UTC.
  const today = new Date().toISOString().slice(0, reportDate.length);
  if (/^\d{4}-\d{2}(-\d{2})?$/.test(reportDate) && reportDate >= today) {
    return (
      `Error: ${reportDate} has no report yet. Apple publishes a day's report 1 to 2 days after it ends.\n\n` +
      "Next: the AI calls sales_report again with an earlier report_date, or without it for yesterday."
    );
  }

  let tsv: string;
  try {
    tsv = await client.getReport({
      reportType: "SALES",
      reportSubType: "SUMMARY",
      frequency,
      vendorNumber: args.vendor_number,
      reportDate,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Invalid vendor number")) {
      return "Invalid vendor number: Apple did not accept it, so no report was fetched.\n\nNext: the human finds the right one in App Store Connect > Sales and Trends, top-left account picker (or Payments and Financial Reports > Vendor ID), then the AI calls sales_report again with vendor_number set.";
    }
    if (msg.includes("404")) {
      return noReport(reportDate, frequency, "Apple answered 404");
    }
    return `Error fetching sales report: ${msg}. The AI calls sales_report again; if it repeats, it calls asc_setup_check to test the API key.`;
  }

  if (tsv.startsWith("No report")) {
    return noReport(reportDate, frequency, "Apple has none for that period");
  }

  // Parse TSV into structured summary
  const lines = tsv.trim().split("\n");
  if (lines.length < 2) {
    return noReport(reportDate, frequency, "the report came back with no data rows");
  }

  const headers = lines[0].split("\t");
  const rows = lines.slice(1).map((line) => {
    const values = line.split("\t");
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      row[h.trim()] = values[i]?.trim() || "";
    });
    return row;
  });

  // Aggregate by title
  const byTitle = new Map<
    string,
    { units: number; proceeds: number; currency: string }
  >();

  for (const row of rows) {
    const title = row["Title"] || row["Product Type Identifier"] || "Unknown";
    const units = parseFloat(row["Units"] || "0");
    const proceeds = parseFloat(row["Developer Proceeds"] || "0");
    const currency = row["Currency of Proceeds"] || "USD";

    const existing = byTitle.get(title) || { units: 0, proceeds: 0, currency };
    existing.units += units;
    existing.proceeds += proceeds;
    byTitle.set(title, existing);
  }

  let totalUnits = 0;
  let totalProceeds = 0;

  let result = `## Sales Report - ${frequency} - ${reportDate}\n\n`;
  result += `| App | Units | Proceeds |\n`;
  result += `|-----|------:|--------:|\n`;

  for (const [title, data] of byTitle) {
    result += `| ${title} | ${data.units} | ${data.proceeds.toFixed(2)} ${data.currency} |\n`;
    totalUnits += data.units;
    totalProceeds += data.proceeds;
  }

  result += `| **Total** | **${totalUnits}** | **${totalProceeds.toFixed(2)}** |\n\n`;
  result += `*${rows.length} rows in raw report.*\n`;

  return result;
}

function getYesterday(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toISOString().split("T")[0];
}
