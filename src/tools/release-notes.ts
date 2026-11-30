import { execFileSync } from "child_process";
import { statSync } from "fs";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";

const WHATS_NEW_MAX = 4000;
const DEFAULT_MAX_COMMITS = 50;
// Upper bound on one call's output; a release rarely spans more commits than this.
const MAX_COMMITS_CEILING = 500;
// since_tag comes from the model, which may be relaying text it read in a review
// or a README. A ref name that cannot start with "-" cannot be read as a git option.
// git runs without a shell, so the characters git itself gives meaning to are
// allowed: "+" for a build tag like v1.2.3+45, and "~", "^", "@{...}" for a
// revision such as HEAD~1. Refusing those broke calls that had always worked.
const SAFE_TAG = /^[A-Za-z0-9][A-Za-z0-9._\/+~^@{}-]{0,99}$/;

/** Runs git with an argument vector. No shell, so no argument is ever parsed as one. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function clampMaxCommits(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value) || value < 1) return DEFAULT_MAX_COMMITS;
  return Math.min(value, MAX_COMMITS_CEILING);
}

export const releaseNotesDefinition = {
  name: "release_notes",
  description:
    "Extract git commits since the last tag and return them in a structured format for writing App Store 'What's New' release notes. The AI agent uses this output to draft user-facing release notes. Also validates against Apple's 4000-character limit.",
  inputSchema: {
    type: "object" as const,
    properties: {
      project_path: {
        type: "string",
        description:
          "Path to the git project directory. If omitted, uses the current working directory.",
      },
      since_tag: {
        type: "string",
        description:
          "Git tag to compare from (e.g. 'v1.0.0'). If omitted, uses the latest tag automatically.",
      },
      max_commits: {
        type: "number",
        description: "Maximum number of commits to include (default 50, at most 500).",
      },
    },
    required: [] as string[],
  },
};

export async function releaseNotes(args: {
  project_path?: string;
  since_tag?: string;
  max_commits?: number;
}, tier: Tier): Promise<string> {
  const gate = requirePro(tier, "Release notes generation", "release_notes");
  if (gate) return gate;
  const cwd = args.project_path || process.cwd();
  if (!isDirectory(cwd)) {
    return `Error: project_path is not a directory: ${cwd}\n\nNext: the AI calls release_notes again with project_path set to the app's git project folder.`;
  }
  const maxCommits = clampMaxCommits(args.max_commits);

  if (args.since_tag && !SAFE_TAG.test(args.since_tag)) {
    return "Error: since_tag must be a git tag or revision (letters, digits and . _ / - + ~ ^ @ { }, starting with a letter or digit).\n\nNext: the AI calls release_notes again with a tag that exists, or without since_tag to use the latest tag.";
  }

  // Check if this is a git repo
  try {
    git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    return `Error: not a git repository (${cwd}).\n\nNext: the AI calls release_notes again with project_path set to the app's git project folder.`;
  }

  // Find the base tag to diff from
  let sinceTag = args.since_tag || "";
  if (!sinceTag) {
    try {
      sinceTag = git(cwd, ["describe", "--tags", "--abbrev=0", "HEAD"]).trim();
    } catch {
      // No tags exist, use first commit
      sinceTag = "";
    }
  }

  // Get commits
  const logArgs = ["log", "--oneline", "--no-merges", `--max-count=${maxCommits}`];
  if (sinceTag) logArgs.push(`${sinceTag}..HEAD`);

  let commits: string;
  try {
    commits = git(cwd, logArgs).trim();
  } catch {
    return args.since_tag
      ? `Error: could not read git log. since_tag "${args.since_tag}" may not exist in ${cwd}.\n\nNext: the AI calls release_notes again with a tag that exists, or without since_tag to use the latest tag.`
      : `Error: could not read git log in ${cwd}.\n\nNext: the AI calls release_notes again with project_path set to the app's git project folder.`;
  }

  if (!commits) {
    return sinceTag
      ? `No new commits since tag '${sinceTag}'. The AI calls release_notes again with an older since_tag, or the human writes the What's New text and the AI saves it with update_version_metadata (whats_new).`
      : "No commits found in this repository.";
  }

  const commitLines = commits.split("\n");

  // Categorize commits by conventional commit type
  const categories: Record<string, string[]> = {
    features: [],
    fixes: [],
    improvements: [],
    other: [],
  };

  for (const line of commitLines) {
    // Remove the hash prefix
    const message = line.replace(/^[a-f0-9]+ /, "");
    const lower = message.toLowerCase();

    if (lower.startsWith("feat") || lower.startsWith("add")) {
      categories.features.push(message);
    } else if (
      lower.startsWith("fix") ||
      lower.startsWith("bug") ||
      lower.startsWith("patch")
    ) {
      categories.fixes.push(message);
    } else if (
      lower.startsWith("refactor") ||
      lower.startsWith("perf") ||
      lower.startsWith("improve") ||
      lower.startsWith("update") ||
      lower.startsWith("enhance")
    ) {
      categories.improvements.push(message);
    } else {
      categories.other.push(message);
    }
  }

  // Build structured output
  let result = `## Git History for Release Notes\n\n`;
  result += `**Since**: ${sinceTag || "(beginning of history)"}\n`;
  result += `**Commits**: ${commitLines.length}\n`;
  result += `**Character limit**: ${WHATS_NEW_MAX} chars for "What's New"\n\n`;

  if (categories.features.length > 0) {
    result += `### New Features (${categories.features.length})\n`;
    for (const c of categories.features) {
      result += `- ${c}\n`;
    }
    result += "\n";
  }

  if (categories.fixes.length > 0) {
    result += `### Bug Fixes (${categories.fixes.length})\n`;
    for (const c of categories.fixes) {
      result += `- ${c}\n`;
    }
    result += "\n";
  }

  if (categories.improvements.length > 0) {
    result += `### Improvements (${categories.improvements.length})\n`;
    for (const c of categories.improvements) {
      result += `- ${c}\n`;
    }
    result += "\n";
  }

  if (categories.other.length > 0) {
    result += `### Other Changes (${categories.other.length})\n`;
    for (const c of categories.other) {
      result += `- ${c}\n`;
    }
    result += "\n";
  }

  result += `---\n`;
  result += `**Instructions for the AI agent**: Use the commit list above to write user-facing "What's New" text for the App Store. Guidelines:\n`;
  result += `- Write for end users, not developers (no commit hashes, no technical jargon)\n`;
  result += `- Lead with the most impactful change\n`;
  result += `- Keep it under ${WHATS_NEW_MAX} characters\n`;
  result += `- Use short bullet points\n`;
  result += `- Do not mention internal refactors or build changes unless they affect the user\n`;

  return result;
}
