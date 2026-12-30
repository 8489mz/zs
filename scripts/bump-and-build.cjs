const fs = require("fs");
const path = require("path");
const https = require("https");
const { execSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PKG_PATHS = [
  path.join(ROOT, "package.json"),
  path.join(ROOT, "frontend/package.json"),
  path.join(ROOT, "backend/package.json"),
];
const PKG_REL_PATHS = [
  "package.json",
  "frontend/package.json",
  "backend/package.json",
];
const MANIFEST_PATH = path.join(ROOT, "releases/manifest-latest.json");
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function parseSemver(version) {
  if (typeof version !== "string" || !SEMVER_RE.test(version.trim()))
    return null;
  return version
    .trim()
    .split(".")
    .map((part) => parseInt(part, 10));
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function bumpPatchVersion(version) {
  const parts = parseSemver(version);
  if (!parts) {
    throw new Error(
      `Invalid semver version format: "${version}". Expected "x.y.z".`,
    );
  }
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function readVersion(filePath) {
  try {
    const content = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parseSemver(content.version) ? content.version.trim() : null;
  } catch {
    return null;
  }
}

function fetchLatestReleaseVersion() {
  const repo = process.env.ZS_OFFLINE_UPDATE_REPO || "8489mz/zsupdates";
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    try {
      const req = https.get(
        `https://api.github.com/repos/${repo}/releases/latest`,
        {
          headers: {
            "User-Agent": "zs-bump-and-build",
            Accept: "application/vnd.github+json",
          },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => {
            try {
              if (res.statusCode !== 200) return done(null);
              const tag = JSON.parse(body).tag_name;
              const version =
                typeof tag === "string" ? tag.replace(/^v/, "") : null;
              done(parseSemver(version) ? version : null);
            } catch {
              done(null);
            }
          });
        },
      );
      req.setTimeout(4000, () => {
        req.destroy();
        done(null);
      });
      req.on("error", () => done(null));
    } catch {
      done(null);
    }
  });
}

async function resolveNextVersion(explicitVersion) {
  if (explicitVersion) {
    if (!parseSemver(explicitVersion)) {
      throw new Error(
        `Invalid semver version format: "${explicitVersion}". Expected "x.y.z" (e.g. 1.1.46).`,
      );
    }
    return explicitVersion;
  }
  const candidates = PKG_PATHS.map(readVersion).filter(Boolean);
  const manifestVersion = readVersion(MANIFEST_PATH);
  if (manifestVersion) candidates.push(manifestVersion);
  const releaseVersion = await fetchLatestReleaseVersion();
  if (releaseVersion) candidates.push(releaseVersion);
  if (candidates.length === 0) return bumpPatchVersion("1.0.0");
  const highest = candidates.reduce((best, v) =>
    compareSemver(parseSemver(v), parseSemver(best)) > 0 ? v : best,
  );
  console.log(`📦 Highest known version : v${highest}`);
  return bumpPatchVersion(highest);
}

function updateJsonVersion(filePath, newVersion) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  const updated = raw.replace(
    /("version"\s*:\s*")[^"]*(")/,
    `$1${newVersion}$2`,
  );
  fs.writeFileSync(filePath, updated, "utf8");
}

function pushMainWithRebaseRetry() {
  try {
    execSync("git push origin main", { cwd: ROOT, stdio: "inherit" });
  } catch {
    console.warn(
      "\n[build:new] Direct push rejected (origin/main moved during build) — rebasing and retrying push...",
    );
    execSync("git pull --rebase --autostash origin main", {
      cwd: ROOT,
      stdio: "inherit",
    });
    execSync("git push origin main", { cwd: ROOT, stdio: "inherit" });
  }
}

async function main() {
  console.log("====================================================");
  console.log("[build:new] Starting Auto-Version Bump, EXE Build & OTA Publish...");
  console.log("====================================================\n");

  const args = process.argv.slice(2);
  const shouldPush = !args.includes("--no-push");
  const shouldPublishOta = !args.includes("--no-ota");
  const requirePasscode = args.includes("--passcode");
  const explicitVersion = args.find((arg) => !arg.startsWith("--")) || null;

  const originals = PKG_PATHS.map((filePath) =>
    fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null,
  );

  let nextVersion;
  try {
    nextVersion = await resolveNextVersion(explicitVersion);
    console.log(`Bumping to         : v${nextVersion}\n`);

    PKG_PATHS.forEach((filePath) => updateJsonVersion(filePath, nextVersion));
    console.log("Version updated in:");
    PKG_REL_PATHS.forEach((rel) => console.log(`   - ${rel}`));
    console.log("");

    console.log("Starting Electron build process...\n");
    execSync("npm --prefix frontend run build:exe", {
      cwd: ROOT,
      stdio: "inherit",
    });
  } catch (error) {
    PKG_PATHS.forEach((filePath, i) => {
      if (originals[i] !== null)
        fs.writeFileSync(filePath, originals[i], "utf8");
    });
    console.error("\n[build:new] Failed:", error.message);
    console.error("package.json files restored to their original state.");
    process.exit(1);
  }

  console.log("\n====================================================");
  console.log(`[build:new] Electron Release v${nextVersion} completed successfully!`);
  console.log(
    `Output location: release/Z-ERP-Offline-v${nextVersion}-win-x64`,
  );
  console.log("====================================================");

  // Build SA4-verified OTA patch + manifests (reusing the fresh dist folders with --skip-build)
  // so existing customers on older Electron builds receive this version automatically via OTA too.
  const manifestRelPaths = [
    "releases/manifest-latest.json",
    `releases/manifest-${nextVersion}.json`,
  ];
  const patchFlags = ["--skip-build", ...(requirePasscode ? [] : ["--no-passcode"])];
  console.log(
    `\n[build:new] Packaging matching OTA patch v${nextVersion} (${requirePasscode ? "passcode-protected" : "free/no-passcode"})...`,
  );
  execSync(
    `node ./scripts/build-update-patch.cjs ${nextVersion} ${patchFlags.join(" ")}`,
    { cwd: ROOT, stdio: "inherit" },
  );

  if (shouldPublishOta) {
    try {
      const { uploadReleaseAsset } = require("./upload-github-release.cjs");
      await uploadReleaseAsset(nextVersion);
    } catch (otaErr) {
      console.error(
        `\n[build:new] WARNING: Electron EXE & local patch built, but uploading OTA to 8489mz/zsupdates failed: ${otaErr.message}`,
      );
      console.error(
        `   You can retry OTA upload anytime with: node ./scripts/upload-github-release.cjs ${nextVersion}`,
      );
    }
  }

  let branch = "";
  try {
    branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    branch = "";
  }
  if (branch === "main") {
    try {
      execSync(`git add ${[...PKG_REL_PATHS, ...manifestRelPaths].join(" ")}`, {
        cwd: ROOT,
        stdio: "inherit",
      });
      execSync(
        `git commit --only ${[...PKG_REL_PATHS, ...manifestRelPaths].join(" ")} -m "chore(release): release v${nextVersion}"`,
        { cwd: ROOT, stdio: "inherit" },
      );
      if (shouldPush) {
        pushMainWithRebaseRetry();
        console.log(
          `[build:new] Version v${nextVersion} committed and pushed to origin/main automatically.`,
        );
      } else {
        console.log(
          `\nVersion v${nextVersion} committed locally (--no-push). Run \`git push origin main\` to push.`,
        );
      }
    } catch (error) {
      console.error(
        "\n[build:new] Build succeeded but committing/pushing release files failed:",
        error.message,
      );
      console.error(
        "   Commit & push package.json, frontend/package.json, backend/package.json, and releases/ manually.",
      );
      process.exit(1);
    }
  } else {
    console.log(
      `\nBranch is "${branch || "unknown"}", not main — version files left uncommitted. ` +
        "Commit them on main so the version number is not reused.",
    );
  }
}

main();
