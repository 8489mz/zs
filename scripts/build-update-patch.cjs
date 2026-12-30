const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const DEFAULT_UPDATE_REPO = '8489mz/zsupdates';
const PASSCODE_BASE32_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PASSCODE_ALGO_SCRYPT_V1 = 'scrypt-v1';
const SCRYPT_KEYLEN = 32;
const SCRYPT_OPTIONS = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
};

function getUpdateRepo() {
  return String(process.env.ZS_OFFLINE_UPDATE_REPO || DEFAULT_UPDATE_REPO).trim() || DEFAULT_UPDATE_REPO;
}

function normalizeReleasePasscodeInput(raw) {
  return String(raw || '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}

/**
 * Generates a strong per-release random activation passcode:
 * 16 unbiased Base32 random characters (excluding visually ambiguous 0, O, 1, I)
 * formatted in 4x4 groups prefixed with `ZS-<versionDigits>-`, e.g.:
 *   ZS-1143-A7K9-M4P2-X8Q5-R3V6
 */
function generateRandomReleasePasscode(ver) {
  const clean = String(ver || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase();
  const bytes = crypto.randomBytes(16);
  let chars = '';
  for (let i = 0; i < 16; i++) {
    chars += PASSCODE_BASE32_ALPHABET[bytes[i] & 31];
  }
  return `ZS-${clean || '100'}-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

/**
 * Computes a salted scrypt-v1 digest safe to publish in public GitHub manifests
 * without ever disclosing the plaintext activation passcode.
 */
function hashReleasePasscode(rawPasscode, explicitSalt) {
  const normalized = normalizeReleasePasscodeInput(rawPasscode);
  if (!normalized) {
    throw new Error('Cannot hash an empty release passcode');
  }
  const passcodeSalt = explicitSalt
    ? String(explicitSalt).trim().toLowerCase()
    : crypto.randomBytes(16).toString('hex');
  if (!/^[a-f0-9]{16,128}$/.test(passcodeSalt)) {
    throw new Error('Invalid passcodeSalt format');
  }
  const passcodeHash = crypto
    .scryptSync(normalized, passcodeSalt, SCRYPT_KEYLEN, SCRYPT_OPTIONS)
    .toString('hex');
  return {
    passcodeHash,
    passcodeSalt,
    passcodeAlgo: PASSCODE_ALGO_SCRYPT_V1,
  };
}

function verifyReleasePasscodeHash(providedPasscode, passcodeHash, passcodeSalt, passcodeAlgo = PASSCODE_ALGO_SCRYPT_V1) {
  if (String(passcodeAlgo || '').trim().toLowerCase() !== PASSCODE_ALGO_SCRYPT_V1) return false;
  const normalized = normalizeReleasePasscodeInput(providedPasscode);
  if (!normalized || !/^[a-f0-9]{64}$/i.test(String(passcodeHash || '').trim())) return false;
  if (!/^[a-f0-9]{16,128}$/i.test(String(passcodeSalt || '').trim())) return false;
  const expectedBuf = Buffer.from(String(passcodeHash).trim().toLowerCase(), 'hex');
  const actualBuf = crypto.scryptSync(
    normalized,
    String(passcodeSalt).trim().toLowerCase(),
    SCRYPT_KEYLEN,
    SCRYPT_OPTIONS,
  );
  return expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function buildPublicReleaseManifest({
  version,
  generatedAt,
  requiresPasscode,
  passcodeHashBundle,
  requiresFullInstaller,
  changelog,
  patchUrl,
  sha256,
  sizeBytes,
  filesCount,
}) {
  const manifest = {
    version,
    generatedAt,
    requiresPasscode: Boolean(requiresPasscode),
    ...(requiresPasscode && passcodeHashBundle
      ? {
          passcodeHash: passcodeHashBundle.passcodeHash,
          passcodeSalt: passcodeHashBundle.passcodeSalt,
          passcodeAlgo: passcodeHashBundle.passcodeAlgo,
        }
      : {}),
    requiresFullInstaller: Boolean(requiresFullInstaller),
    changelog,
    patchUrl,
    sha256,
    sizeBytes,
    filesCount,
  };
  return manifest;
}

function buildApprovedPatchUrl(version, zipName) {
  const clean = String(version || '').replace(/^v/i, '').trim();
  return `https://github.com/${getUpdateRepo()}/releases/download/v${clean}/${zipName}`;
}

function normalizeSha256(hex) {
  const clean = String(hex || '').replace(/^\uFEFF/, '').trim().replace(/^sha256:/i, '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`Invalid SHA-256 digest generated: ${hex}`);
  }
  return clean;
}

function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return normalizeSha256(hash.digest('hex'));
}

function toPosixRelative(rootPath, entryPath) {
  const rel = path.relative(rootPath, entryPath).replace(/\\/g, '/');
  return rel === '.' ? '' : rel;
}

/**
 * Exclude build/debug-only files that Node.js never reads at runtime inside
 * offline Electron OTA patches (saves ~3.3 MB compressed + ~4,000 ZIP entries).
 */
function shouldIncludeBackendPatchFile(backendDistRoot, srcPath) {
  const rel = toPosixRelative(backendDistRoot, srcPath);
  if (!rel) return true;
  const lower = rel.toLowerCase();
  if (lower.endsWith('.map') || lower.endsWith('.d.ts') || lower.endsWith('.d.ts.map')) {
    return false;
  }
  return true;
}

/**
 * Exclude Cloud-SaaS-only marketing media, test fixtures, and Android APKs
 * from offline Electron desktop OTA patches (drops patch ZIP from ~50 MB to ~14 MB
 * while keeping full-snapshot atomic reliability and zero ERP runtime impact).
 */
function shouldIncludeFrontendPatchFile(frontendDistRoot, srcPath) {
  const rel = toPosixRelative(frontendDistRoot, srcPath);
  if (!rel) return true;
  const lower = rel.toLowerCase();
  if (
    lower === 'assets/aistudio' ||
    lower.startsWith('assets/aistudio/') ||
    lower === 'downloads' ||
    lower.startsWith('downloads/') ||
    lower === 'test-samples' ||
    lower.startsWith('test-samples/') ||
    lower === 'test-knockout.html' ||
    lower.endsWith('.apk') ||
    lower.endsWith('.map')
  ) {
    return false;
  }
  return true;
}

function getAllFiles(dirPath, arrayOfFiles = []) {
  const files = fs.readdirSync(dirPath).sort();
  for (const file of files) {
    const fullPath = path.join(dirPath, file);
    if (fs.statSync(fullPath).isDirectory()) {
      getAllFiles(fullPath, arrayOfFiles);
    } else {
      arrayOfFiles.push(fullPath);
    }
  }
  return arrayOfFiles;
}

function verifyGeneratedZip(zipPath, expectedVersion, AdmZip) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();
  for (const entry of entries) {
    const name = entry.entryName.replace(/\\/g, '/');
    if (
      !name ||
      name.startsWith('/') ||
      /^[a-zA-Z]:/.test(name) ||
      name.split('/').some((part) => part === '..' || part === '.') ||
      name.includes('\0') ||
      name.includes('//')
    ) {
      throw new Error(`Unsafe entry detected in built ZIP: ${entry.entryName}`);
    }
  }
  const manifestEntry = zip.getEntry('update-manifest.json');
  if (!manifestEntry) throw new Error('Built ZIP is missing update-manifest.json');
  const parsed = JSON.parse(manifestEntry.getData().toString('utf8'));
  if (parsed.version !== expectedVersion) {
    throw new Error(`Built ZIP manifest version mismatch: ${parsed.version} !== ${expectedVersion}`);
  }
  if (parsed.passcode) {
    throw new Error('Security refusal: ZIP update-manifest.json must not contain plaintext passcode');
  }
  for (const item of parsed.files || []) {
    const entry = zip.getEntry(item.path);
    if (!entry) throw new Error(`Built ZIP missing listed file: ${item.path}`);
    const actual = crypto.createHash('sha256').update(entry.getData()).digest('hex').toLowerCase();
    if (actual !== normalizeSha256(item.sha256)) {
      throw new Error(`Built ZIP checksum mismatch for ${item.path}`);
    }
  }
}

async function main() {
  console.log('[build-update-patch] Starting update patch generation...');
  try {
    const rootDir = path.join(__dirname, '..');
    const pkgPath = path.join(rootDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const version = (process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : pkg.version).trim();

    if (!version || !/^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/.test(version)) {
      throw new Error('Invalid version (strict semver required): ' + version);
    }
    const requiresFullInstaller = process.argv.includes('--full-installer');
    const noPasscodeFlag =
      process.argv.includes('--no-passcode') ||
      process.argv.includes('--free') ||
      String(process.env.ZS_RELEASE_REQUIRES_PASSCODE || '').trim().toLowerCase() === 'false';
    const requiresPasscode = !noPasscodeFlag;

    console.log(`[build-update-patch] Target version: ${version}`);
    console.log(`[build-update-patch] Update channel repo: ${getUpdateRepo()}`);
    console.log(`[build-update-patch] Activation policy: ${requiresPasscode ? 'passcode required (scrypt-v1)' : 'free/hotfix (no passcode)'}`);

    // Update package.json files to target version so Vite and NestJS bake the correct version
    const packagesToUpdate = [
      path.join(rootDir, 'package.json'),
      path.join(rootDir, 'frontend', 'package.json'),
      path.join(rootDir, 'backend', 'package.json'),
    ];
    for (const p of packagesToUpdate) {
      if (fs.existsSync(p)) {
        const json = JSON.parse(fs.readFileSync(p, 'utf8'));
        json.version = version;
        fs.writeFileSync(p, JSON.stringify(json, null, 2) + '\n', 'utf8');
      }
    }

    // Build backend and frontend
    const skipBuild = process.argv.includes('--skip-build');
    if (!skipBuild) {
      console.log('[build-update-patch] Building backend...');
      execSync('npm run build', { cwd: path.join(rootDir, 'backend'), stdio: 'inherit' });

      console.log('[build-update-patch] Building frontend (electron mode)...');
      execSync('npm run build:electron-frontend', { cwd: path.join(rootDir, 'frontend'), stdio: 'inherit' });
    } else {
      console.log('[build-update-patch] Skipping build step (--skip-build specified). Using existing dist folders.');
    }

    // Staging area
    const stagingDir = path.join(rootDir, 'release/updates/staging');
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }

    // Create necessary folders
    fs.mkdirSync(path.join(stagingDir, 'backend/dist'), { recursive: true });
    fs.mkdirSync(path.join(stagingDir, 'frontend/dist'), { recursive: true });

    // Copy backend/dist (runtime JS/assets only — skip .map and .d.ts declarations)
    const backendDistSrc = path.join(rootDir, 'backend/dist');
    console.log('[build-update-patch] Copying backend/dist (slim runtime filter)...');
    fs.cpSync(backendDistSrc, path.join(stagingDir, 'backend/dist'), {
      recursive: true,
      filter: (srcPath) => shouldIncludeBackendPatchFile(backendDistSrc, srcPath),
    });

    // Copy backend/package.json
    console.log('[build-update-patch] Copying backend/package.json...');
    fs.copyFileSync(path.join(rootDir, 'backend/package.json'), path.join(stagingDir, 'backend/package.json'));

    // Copy frontend/dist (exclude SaaS-only AI Studio media, Android APKs, test fixtures, source maps)
    const frontendDistSrc = path.join(rootDir, 'frontend/dist');
    console.log('[build-update-patch] Copying frontend/dist (slim desktop filter)...');
    fs.cpSync(frontendDistSrc, path.join(stagingDir, 'frontend/dist'), {
      recursive: true,
      filter: (srcPath) => shouldIncludeFrontendPatchFile(frontendDistSrc, srcPath),
    });

    // Copy frontend/electron/loading.html to both dist and electron folders in patch staging
    const loadingHtml = path.join(rootDir, 'frontend/electron/loading.html');
    if (fs.existsSync(loadingHtml)) {
      fs.copyFileSync(loadingHtml, path.join(stagingDir, 'frontend/dist/loading.html'));
      fs.mkdirSync(path.join(stagingDir, 'frontend/electron'), { recursive: true });
      fs.copyFileSync(loadingHtml, path.join(stagingDir, 'frontend/electron/loading.html'));
    }

    // Copy zmt.bat and zmt maintenance scripts to patch staging
    const zmtBat = path.join(rootDir, 'zmt.bat');
    if (fs.existsSync(zmtBat)) {
      fs.copyFileSync(zmtBat, path.join(stagingDir, 'zmt.bat'));
    }
    const zmtScriptsDir = path.join(rootDir, 'scripts');
    const zmtTargetScripts = path.join(stagingDir, 'scripts');
    fs.mkdirSync(zmtTargetScripts, { recursive: true });
    for (const file of ['zmt.cjs', 'zmt-core.cjs', 'zmt.ps1']) {
      const srcFile = path.join(zmtScriptsDir, file);
      if (!fs.existsSync(srcFile)) throw new Error('ZMT script missing from release source: ' + srcFile);
      fs.copyFileSync(srcFile, path.join(zmtTargetScripts, file));
    }

    // OTA patches also carry the latest updater. It is installed only after the
    // patch has passed startup/readiness verification on the customer machine.
    const updaterScript = path.join(rootDir, 'portable', 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1');
    if (!fs.existsSync(updaterScript)) throw new Error('Offline updater script missing from release source');
    const updaterDest = path.join(stagingDir, 'tools', 'launcher', 'scripts');
    fs.mkdirSync(updaterDest, { recursive: true });
    fs.copyFileSync(updaterScript, path.join(updaterDest, 'ApplyAndRestart.ps1'));

    // Generate strong per-release random activation passcode + scrypt-v1 hash bundle
    // (INV-OFFLINE-UPDATE-PASSCODE-RANDOM). Plaintext is NEVER published in any manifest or ZIP.
    const releasePasscode = requiresPasscode
      ? String(process.env.ZS_RELEASE_PASSCODE || '').trim() || generateRandomReleasePasscode(version)
      : null;
    const passcodeHashBundle = releasePasscode ? hashReleasePasscode(releasePasscode) : null;

    console.log('[build-update-patch] Generating update-manifest.json...');
    const filesInStaging = getAllFiles(stagingDir);
    const manifestFiles = filesInStaging.map((fullPath) => {
      const relPath = path.relative(stagingDir, fullPath).replace(/\\/g, '/');
      const fileBuffer = fs.readFileSync(fullPath);
      const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex').toLowerCase();
      return { path: relPath, sha256, size: fileBuffer.length };
    });

    const generatedAt = new Date().toISOString();
    const archiveManifest = {
      version,
      generatedAt,
      requiresPasscode,
      ...(passcodeHashBundle
        ? {
            passcodeHash: passcodeHashBundle.passcodeHash,
            passcodeSalt: passcodeHashBundle.passcodeSalt,
            passcodeAlgo: passcodeHashBundle.passcodeAlgo,
          }
        : {}),
      requiresFullInstaller,
      files: manifestFiles,
      expectedFolders: ['backend/dist', 'frontend/dist'],
    };

    const AdmZip = require(path.join(rootDir, 'backend/node_modules/adm-zip'));
    const zip = new AdmZip();

    // Add all staging files with forward-slash paths
    for (const filePath of filesInStaging) {
      const relPath = path.relative(stagingDir, filePath).replace(/\\/g, '/');
      const fileData = fs.readFileSync(filePath);
      zip.addFile(relPath, fileData);
    }

    // Add update-manifest.json (UTF-8, no BOM, scrypt hash only — zero plaintext passcode)
    zip.addFile('update-manifest.json', Buffer.from(JSON.stringify(archiveManifest, null, 2) + '\n', 'utf8'));

    // Zip output
    const zipName = `Z-ERP-Patch-v${version}.zip`;
    const updatesDir = path.join(rootDir, 'release/updates');
    fs.mkdirSync(updatesDir, { recursive: true });

    const zipPath = path.join(updatesDir, zipName);
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }

    console.log(`[build-update-patch] Writing ZIP with AdmZip to ${zipPath}...`);
    zip.writeZip(zipPath);

    // Self-verify the built archive before generating SA4 manifests.
    verifyGeneratedZip(zipPath, version, AdmZip);

    const zipSha256 = computeFileSha256(zipPath);
    const zipSizeBytes = fs.statSync(zipPath).size;
    const patchUrl = buildApprovedPatchUrl(version, zipName);

    // Emit sidecar .sha256 checksum file alongside the ZIP.
    fs.writeFileSync(path.join(updatesDir, `${zipName}.sha256`), `${zipSha256}  ${zipName}\n`, 'utf8');

    // Save SA4-compliant public manifest (UTF-8 without BOM, exact lowercase 64-hex sha256,
    // approved update-channel patchUrl, scrypt-v1 passcodeHash+passcodeSalt ONLY — NO plaintext passcode).
    const runtimeReleasesDir = path.join(rootDir, 'backend/runtime/releases');
    fs.mkdirSync(runtimeReleasesDir, { recursive: true });

    const rootReleasesDir = path.join(rootDir, 'releases');
    fs.mkdirSync(rootReleasesDir, { recursive: true });

    const changelog =
      String(process.env.ZS_RELEASE_CHANGELOG || '').trim() ||
      `• تحديث الإصدار v${version}: تحسينات استقرار وتحصين منظومة التحديثات الأوفلاين وقاعدة البيانات المحلية.`;

    const publicManifest = buildPublicReleaseManifest({
      version,
      generatedAt,
      requiresPasscode,
      passcodeHashBundle,
      requiresFullInstaller,
      changelog,
      patchUrl,
      sha256: zipSha256,
      sizeBytes: zipSizeBytes,
      filesCount: manifestFiles.length,
    });
    const manifestJson = JSON.stringify(publicManifest, null, 2) + '\n';

    fs.writeFileSync(path.join(runtimeReleasesDir, `manifest-${version}.json`), manifestJson, 'utf8');
    fs.writeFileSync(path.join(rootReleasesDir, `manifest-${version}.json`), manifestJson, 'utf8');
    fs.writeFileSync(path.join(rootReleasesDir, 'manifest-latest.json'), manifestJson, 'utf8');

    // Seller-only passcode records (gitignored under backend/runtime/releases).
    const passcodeRecordPath = path.join(runtimeReleasesDir, `passcode-${version}.txt`);
    const passcodeJsonPath = path.join(runtimeReleasesDir, `passcode-${version}.json`);
    fs.writeFileSync(
      passcodeRecordPath,
      `Version: v${version}\n` +
        `Requires Passcode: ${requiresPasscode}\n` +
        (releasePasscode ? `Activation passcode (seller-only): ${releasePasscode}\n` : 'Activation passcode: NOT REQUIRED (free/hotfix release)\n') +
        (passcodeHashBundle
          ? `Passcode Algo: ${passcodeHashBundle.passcodeAlgo}\nPasscode Salt: ${passcodeHashBundle.passcodeSalt}\nPasscode Hash: ${passcodeHashBundle.passcodeHash}\n`
          : '') +
        `SHA-256: ${zipSha256}\n` +
        `Size (bytes): ${zipSizeBytes}\n` +
        `Patch URL: ${patchUrl}\n` +
        `NEVER publish this file to GitHub. Sync to Oracle SaaS Admin (/saas-admin/offline-releases) for easy seller copy.\n`,
      'utf8',
    );
    fs.writeFileSync(
      passcodeJsonPath,
      JSON.stringify(
        {
          version,
          generatedAt,
          requiresPasscode,
          passcode: releasePasscode,
          passcodeHash: passcodeHashBundle ? passcodeHashBundle.passcodeHash : null,
          passcodeSalt: passcodeHashBundle ? passcodeHashBundle.passcodeSalt : null,
          passcodeAlgo: passcodeHashBundle ? passcodeHashBundle.passcodeAlgo : null,
          sha256: zipSha256,
          sizeBytes: zipSizeBytes,
          patchUrl,
          changelog,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    // Clean up staging
    console.log('[build-update-patch] Cleaning up staging directory...');
    fs.rmSync(stagingDir, { recursive: true, force: true });

    console.log(`[build-update-patch] Patch created and verified at release/updates/${zipName}`);
    console.log(`[build-update-patch] Approved URL: ${patchUrl}`);
    console.log(`[build-update-patch] SHA-256: ${zipSha256}`);
    console.log(`[build-update-patch] Size: ${zipSizeBytes} bytes`);
    if (releasePasscode) {
      console.log(`[build-update-patch] Passcode (seller-only): ${releasePasscode}`);
      console.log(`[build-update-patch] Passcode Algo: ${PASSCODE_ALGO_SCRYPT_V1}`);
    } else {
      console.log(`[build-update-patch] Free/hotfix release (no passcode required)`);
    }
    console.log(`[build-update-patch] Passcode backup saved to: ${passcodeRecordPath}`);
  } catch (e) {
    console.error('[build-update-patch] Error generating patch:', e);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_UPDATE_REPO,
  PASSCODE_BASE32_ALPHABET,
  PASSCODE_ALGO_SCRYPT_V1,
  getUpdateRepo,
  normalizeReleasePasscodeInput,
  buildApprovedPatchUrl,
  generateRandomReleasePasscode,
  hashReleasePasscode,
  verifyReleasePasscodeHash,
  buildPublicReleaseManifest,
  normalizeSha256,
  computeFileSha256,
  verifyGeneratedZip,
  shouldIncludeBackendPatchFile,
  shouldIncludeFrontendPatchFile,
};
