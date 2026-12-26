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
  const repo = process.env.ZS_OFFLINE_UPDATE_REPO || "8489mx/zsupdates";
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

function writeReleaseManifests(version) {
  const manifest = {
    changelog: `• إصدار ${version}: توحيد رقم الإصدار في كل المصادر بعد ترقيته إلى ${version}.`,
    generatedAt: new Date().toISOString(),
    patchUrl: `https://github.com/8489mx/zs/releases/download/v${version}/Z-ERP-Patch-v${version}.zip`,
    requiresPasscode: true,
    version,
  };
  const body = JSON.stringify(manifest, null, 2) + "\n";
  fs.mkdirSync(path.join(ROOT, "releases"), { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, body, "utf8");
  fs.writeFileSync(
    path.join(ROOT, `releases/manifest-${version}.json`),
    body,
    "utf8",
  );
  return ["releases/manifest-latest.json", `releases/manifest-${version}.json`];
}

async function main() {
  console.log("====================================================");
  console.log("🚀 [build:new] Starting Auto-Version Bump & Build...");
  console.log("====================================================\n");

  const args = process.argv.slice(2);
  const shouldPush = !args.includes("--no-push");
  const explicitVersion = args.find((arg) => !arg.startsWith("--")) || null;

  const originals = PKG_PATHS.map((filePath) =>
    fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null,
  );

  let nextVersion;
  try {
    nextVersion = await resolveNextVersion(explicitVersion);
    console.log(`✨ Bumping to      : v${nextVersion}\n`);

    PKG_PATHS.forEach((filePath) => updateJsonVersion(filePath, nextVersion));
    console.log("✅ Version updated in:");
    PKG_REL_PATHS.forEach((rel) => console.log(`   - ${rel}`));
    console.log("");

    console.log("🔨 Starting Electron build process...\n");
    execSync("npm --prefix frontend run build:exe", {
      cwd: ROOT,
      stdio: "inherit",
    });
  } catch (error) {
    PKG_PATHS.forEach((filePath, i) => {
      if (originals[i] !== null)
        fs.writeFileSync(filePath, originals[i], "utf8");
    });
    console.error("\n❌ [build:new] Failed:", error.message);
    console.error("↩️  package.json files restored to their original state.");
    process.exit(1);
  }

  console.log("\n====================================================");
  console.log(`🎉 [build:new] Release v${nextVersion} completed successfully!`);
  console.log(
    `📁 Output location: release/Z-ERP-Offline-v${nextVersion}-win-x64`,
  );
  console.log("====================================================");

  let branch = "";
  try {
    branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    branch = "";
  }
  const manifestRelPaths = writeReleaseManifests(nextVersion);
  if (branch === "main") {
    try {
      execSync(`git add ${manifestRelPaths.join(" ")}`, {
        cwd: ROOT,
        stdio: "inherit",
      });
      execSync(
        `git commit --only ${[...PKG_REL_PATHS, ...manifestRelPaths].join(" ")} -m "chore(release): bump version to v${nextVersion}"`,
        { cwd: ROOT, stdio: "inherit" },
      );
      if (shouldPush) {
        execSync("git push origin main", { cwd: ROOT, stdio: "inherit" });
        console.log(
          `✅ Version v${nextVersion} committed and pushed to origin/main.`,
        );
      } else {
        console.log(
          `\n📌 Version v${nextVersion} committed locally. Run \`git push origin main\` to save it on GitHub.`,
        );
      }
    } catch (error) {
      console.error(
        "\n⚠️  Build succeeded but committing the version failed:",
        error.message,
      );
      console.error(
        "   Commit package.json, frontend/package.json, backend/package.json manually.",
      );
      process.exit(1);
    }
  } else {
    console.log(
      `\n📌 Branch is "${branch || "unknown"}", not main — version files left uncommitted. ` +
        "Commit them on main so the version number is not reused.",
    );
  }
}

main();
