import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Tier } from "../types.js";
import { requirePro } from "../gate.js";

/** Run a binary with arg array (no shell), capture output, with a timeout. */
function run(
  cmd: string,
  cmdArgs: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      cmdArgs,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs ?? 20 * 60_000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = `${stdout || ""}${stderr || ""}`;
        resolve({ ok: !err, out });
      },
    );
  });
}

/** The CFBundleVersion inside an .ipa, or null when it cannot be read. Used to tell wait_for_build which build to wait for. */
async function ipaBuildNumber(ipaPath: string): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "asc-ipa-"));
  try {
    const unzip = await run("unzip", ["-o", "-q", ipaPath, "Payload/*.app/Info.plist", "-d", dir], { timeoutMs: 60_000 });
    if (!unzip.ok || !existsSync(join(dir, "Payload"))) return null;
    const app = readdirSync(join(dir, "Payload")).find((f) => f.endsWith(".app"));
    if (!app) return null;
    const plist = await run("plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", join(dir, "Payload", app, "Info.plist")], { timeoutMs: 30_000 });
    const value = plist.out.trim();
    return plist.ok && /^\d+(\.\d+){0,2}$/.test(value) ? value : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The only commands build_and_archive runs before archiving, keyed by the
 * `pre_build` choice. Fixed argv, never built from model input: a model-chosen
 * command list ran any program as the developer (PRD 0008).
 */
export const PRE_BUILD_COMMANDS = {
  xcodegen: ["xcodegen", "generate"],
  tuist: ["tuist", "generate", "--no-open"],
} as const satisfies Record<string, readonly string[]>;

export type PreBuild = keyof typeof PRE_BUILD_COMMANDS;

/** The `pre_build` choices, for the tool schema. */
export const PRE_BUILD_NAMES = Object.keys(PRE_BUILD_COMMANDS) as [PreBuild, ...PreBuild[]];

/** "\"xcodegen\" (xcodegen generate) or \"tuist\" (tuist generate --no-open)", from the table. */
const PRE_BUILD_CHOICES = PRE_BUILD_NAMES.map((n) => `"${n}" (${PRE_BUILD_COMMANDS[n].join(" ")})`).join(" or ");

/**
 * The environment the generator runs with: PATH without relative or empty
 * entries. The generator runs in the project folder, so a PATH holding "." would
 * let a file named xcodegen inside the project being built run instead.
 */
export function preBuildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const path = (env.PATH ?? "").split(":").filter((p) => p.startsWith("/")).join(":");
  return { ...env, PATH: path };
}

/** The `pre_build` choice an old-style `pre_build_command` equals exactly, or null. */
function preBuildFromLegacy(argv: unknown): PreBuild | null {
  if (!Array.isArray(argv)) return null;
  for (const [name, fixed] of Object.entries(PRE_BUILD_COMMANDS)) {
    if (argv.length === fixed.length && argv.every((a, i) => a === fixed[i])) return name as PreBuild;
  }
  return null;
}

function tail(s: string, n = 1200): string {
  return s.length > n ? "..." + s.slice(-n) : s;
}

/**
 * Archive and export a signed .ipa via xcodebuild. Requires Xcode on the
 * user's Mac. Needs a scheme and an ExportOptions.plist (method app-store-connect).
 */
export async function buildAndArchive(
  args: {
    project_path: string;
    scheme: string;
    export_options_plist: string;
    workspace?: boolean;
    configuration?: string;
    output_dir?: string;
    /**
     * Generator to run before archiving, in the project's folder: "xcodegen"
     * runs `xcodegen generate`, "tuist" runs `tuist generate --no-open`.
     * Generated projects must be regenerated after any project.yml or
     * Project.swift change, or xcodebuild builds a stale project.
     */
    pre_build?: PreBuild;
    /**
     * Restricted in 1.14.1. Accepted only when it equals one of the fixed
     * PRE_BUILD_COMMANDS exactly; anything else is refused before anything runs.
     */
    pre_build_command?: string[];
  },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Building and archiving", "build_and_archive");
  if (gate) return gate;

  // Decide the pre-build step before running anything at all.
  let preBuild: PreBuild | undefined = args.pre_build;
  if (preBuild !== undefined && !(PRE_BUILD_NAMES as string[]).includes(preBuild)) {
    return (
      `Error: pre_build must be ${PRE_BUILD_CHOICES}, not ${JSON.stringify(preBuild)}. Nothing was run or built.\n\n` +
      "Next: the AI calls build_and_archive again with one of those pre_build values, or without pre_build for a project file kept on disk."
    );
  }
  const legacyGiven = args.pre_build_command !== undefined && !(Array.isArray(args.pre_build_command) && args.pre_build_command.length === 0);
  if (legacyGiven) {
    const legacy = preBuildFromLegacy(args.pre_build_command);
    if (!legacy || (preBuild && preBuild !== legacy)) {
      return (
        `Error: build_and_archive no longer runs a free-form pre_build_command (${JSON.stringify(args.pre_build_command)}). Nothing was run or built.\n\n` +
        `It runs only a project generator, chosen with pre_build: ${PRE_BUILD_CHOICES}. ` +
        "Any other step (pod install, swift package resolve, a script) is for the human to run in a terminal they control.\n\n" +
        "Next: the AI calls build_and_archive again with pre_build instead of pre_build_command, or the human runs the step first and the AI calls build_and_archive without it."
      );
    }
    preBuild = legacy;
  }
  const preArgv: readonly string[] | null = preBuild ? PRE_BUILD_COMMANDS[preBuild] : null;

  const xcodebuild = await run("xcrun", ["-f", "xcodebuild"]);
  if (!xcodebuild.ok) {
    return "Error: xcodebuild not found, so nothing was built.\n\nNext: the human installs Xcode and runs `xcode-select --install`, then the AI calls build_and_archive again.";
  }
  if (!existsSync(args.project_path)) {
    return (
      `Error: project not found: ${args.project_path}. Nothing was built.\n\n` +
      "Next: the AI calls build_and_archive again with project_path set to the full path of the .xcodeproj, or of the .xcworkspace together with workspace: true."
    );
  }
  if (!existsSync(args.export_options_plist)) {
    return (
      `Error: ExportOptions.plist not found: ${args.export_options_plist}. Nothing was built.\n\n` +
      "Next: the AI calls setup_app_store_signing to create one, then calls build_and_archive again with export_options_plist set to the path it prints."
    );
  }

  if (preArgv) {
    const [cmd, ...rest] = preArgv;
    const pre = await run(cmd, rest, { cwd: dirname(args.project_path), env: preBuildEnv() });
    if (!pre.ok) {
      return (
        `Error: the pre-build command (${preArgv.join(" ")}) failed, so nothing was archived:\n${tail(pre.out)}\n\n` +
        "Next: the human fixes the project definition or installs the tool, then the AI calls build_and_archive again."
      );
    }
  }

  const outDir = args.output_dir || join(process.cwd(), "build");
  const archivePath = join(outDir, `${args.scheme}.xcarchive`);
  const projectFlag = args.workspace ? "-workspace" : "-project";

  const archive = await run("xcodebuild", [
    "archive",
    projectFlag, args.project_path,
    "-scheme", args.scheme,
    "-configuration", args.configuration || "Release",
    "-archivePath", archivePath,
    "-destination", "generic/platform=iOS",
    "-allowProvisioningUpdates",
  ]);
  if (!archive.ok) {
    return (
      `Error: archive failed, so no .ipa was made:\n${tail(archive.out)}\n\n` +
      "Next: if the log mentions signing or provisioning, the AI calls setup_app_store_signing and then build_and_archive again. " +
      "If it shows a code or build error, the human fixes it in Xcode, then the AI calls build_and_archive again."
    );
  }

  // Export into a folder made for this run, so the .ipa we return is the one
  // this export produced and never an older build left in output_dir.
  const exportDir = join(outDir, `export-${Date.now()}`);
  const exportStarted = Date.now() - 1000;
  // -allowProvisioningUpdates is harmless with the manual signing that
  // setup_app_store_signing writes (Xcode ignores it), and helps automatic signing.
  const exported = await run("xcodebuild", [
    "-exportArchive",
    "-archivePath", archivePath,
    "-exportOptionsPlist", args.export_options_plist,
    "-exportPath", exportDir,
    "-allowProvisioningUpdates",
  ]);
  if (!exported.ok) {
    return (
      `Error: export failed. The archive was built but no .ipa was made:\n${tail(exported.out)}\n\n` +
      "Next: this is usually a signing mismatch. The AI calls setup_app_store_signing to regenerate ExportOptions.plist, then build_and_archive again with the path it prints."
    );
  }

  const ipas = existsSync(exportDir)
    ? readdirSync(exportDir)
        .filter((f) => f.endsWith(".ipa"))
        .map((f) => ({ f, mtime: statSync(join(exportDir, f)).mtimeMs }))
        .filter((x) => x.mtime >= exportStarted)
        .sort((a, b) => b.mtime - a.mtime)
    : [];
  if (!ipas.length) return `Error: export reported success but produced no .ipa in ${exportDir}.\n\nNext: the AI calls setup_app_store_signing to regenerate ExportOptions.plist, then build_and_archive again.`;
  const ipa = ipas[0].f;
  return (
    `Built and exported ${ipa}\n` +
    `Path: ${join(exportDir, ipa)}\n` +
    (preArgv
      ? `Ran ${preArgv.join(" ")} before building.\n`
      : `Note: build_and_archive builds the project file as it is on disk. A generated project must be generated first (pass pre_build: ${PRE_BUILD_CHOICES}), or the build is stale.\n`) +
    "Upload it with upload_binary (confirm:true)."
  );
}

/**
 * Upload a signed .ipa to App Store Connect via xcrun altool, authenticating
 * with the same API key. Outward-facing: requires confirm:true.
 */
export async function uploadBinary(
  config: { keyId: string; issuerId: string },
  args: { ipa_path: string; platform?: string; confirm?: boolean },
  tier: Tier,
): Promise<string> {
  const gate = requirePro(tier, "Uploading a binary", "upload_binary");
  if (gate) return gate;
  // Check the file before asking to confirm: approving an upload of a path
  // that does not exist only wastes the human's yes.
  if (!existsSync(args.ipa_path)) {
    return `Error: IPA not found: ${args.ipa_path}. Nothing was uploaded.\n\nNext: the AI runs build_and_archive first, then calls upload_binary with ipa_path set to the .ipa path it prints.`;
  }
  if (!args.confirm) {
    return "This uploads a binary to App Store Connect (outward-facing). Re-run with confirm: true.";
  }

  const altool = await run("xcrun", ["-f", "altool"]);
  if (!altool.ok) return "Error: altool not found, so nothing was uploaded.\n\nNext: the human installs Xcode or its command line tools (xcode-select --install), then the AI calls upload_binary again.";

  const platform = args.platform || "ios";
  const result = await run("xcrun", [
    "altool",
    "--upload-app",
    "-f", args.ipa_path,
    "-t", platform,
    "--apiKey", config.keyId,
    "--apiIssuer", config.issuerId,
  ]);
  if (!result.ok) {
    return (
      `Error: upload failed, so Apple has no new build:\n${tail(result.out)}\n\n` +
      "Next: if the log says the bundle version was already used, the human raises the build number (CFBundleVersion) where the project defines it: in Xcode, in the project file, in a build setting such as CURRENT_PROJECT_VERSION (for a generated project, in project.yml or Project.swift, then regenerate), or in Info.plist. Then the AI runs build_and_archive and upload_binary again. " +
      "Otherwise the AI calls upload_binary again with confirm: true."
    );
  }
  const buildNumber = await ipaBuildNumber(args.ipa_path);
  return (
    `Binary uploaded${buildNumber ? ` (build ${buildNumber})` : ""}. Apple is now processing it (usually 5 to 30 min).\n` +
    (buildNumber
      ? `Run wait_for_build with build_number "${buildNumber}" (Apple lists a new upload only after a few minutes, so without it the newest listed build can be an older one), then attach_build with the build id it returns.`
      : "Run wait_for_build with build_number set to this upload's CFBundleVersion (Apple lists a new upload only after a few minutes, so without it the newest listed build can be an older one), then attach_build with the build id it returns.")
  );
}
