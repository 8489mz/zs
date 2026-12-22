const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

function run(cmd) {
  console.log('\n> ' + cmd);
  execSync(cmd, { stdio: 'inherit', cwd: path.join(__dirname, '..') });
}

async function main() {
  const rootDir = path.join(__dirname, '..');
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = process.argv[2] || pkg.version;

  console.log('========================================================');
  console.log(`🚀 [release:patch] Full Automated OTA Release v${version}`);
  console.log('========================================================\n');

  // 1. Build update patch and manifests
  run(`node ./scripts/build-update-patch.cjs ${version}`);

  // 1b. Verify SA4 manifest parity (approved channel URL + lowercase 64-hex SHA-256 + exact sizeBytes)
  const zipPath = path.join(rootDir, `release/updates/Z-ERP-Patch-v${version}.zip`);
  const manifestPath = path.join(rootDir, `releases/manifest-${version}.json`);
  if (!fs.existsSync(zipPath) || !fs.existsSync(manifestPath)) {
    throw new Error('Missing generated patch ZIP or release manifest');
  }
  const updateRepo = String(process.env.ZS_OFFLINE_UPDATE_REPO || '8489mx/zsupdates').trim() || '8489mx/zsupdates';
  const zipBytes = fs.readFileSync(zipPath);
  const actualSha = crypto.createHash('sha256').update(zipBytes).digest('hex').toLowerCase();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  const expectedUrl = `https://github.com/${updateRepo}/releases/download/v${version}/Z-ERP-Patch-v${version}.zip`;
  if (manifest.patchUrl !== expectedUrl) {
    throw new Error(`SA4 channel mismatch: manifest patchUrl=${manifest.patchUrl}, expected=${expectedUrl}`);
  }
  if (String(manifest.sha256 || '').trim().toLowerCase() !== actualSha) {
    throw new Error(`SA4 SHA-256 mismatch: manifest=${manifest.sha256}, actual=${actualSha}`);
  }
  if (Number(manifest.sizeBytes || 0) !== zipBytes.length) {
    throw new Error(`SA4 sizeBytes mismatch: manifest=${manifest.sizeBytes}, actual=${zipBytes.length}`);
  }
  if (manifest.passcode) {
    throw new Error('Security refusal: public manifest must never contain plaintext passcode');
  }

  // 2. Commit manifests and package.json files
  console.log('\n📦 Committing update manifests to Git...');
  run('git add releases/ package.json frontend/package.json backend/package.json');
  try {
    run(`git commit -m "chore(release): release patch v${version}"`);
  } catch {
    console.log('No new files to commit or already committed.');
  }

  // 3. Push to main
  console.log('\n🚀 Pushing updates to GitHub main branch...');
  run('git push origin main');

  // 4. Publish Release to GitHub via native uploader (with gh CLI fallback)
  if (fs.existsSync(zipPath)) {
    console.log(`\nUploading patch to GitHub Releases (${updateRepo} v${version})...`);
    try {
      const { uploadReleaseAsset } = require('./upload-github-release.cjs');
      await uploadReleaseAsset(version);
    } catch (err) {
      console.warn('Native upload failed, attempting gh CLI fallback...', err.message);
      try {
        run(`gh release create v${version} "${zipPath}" --repo "${updateRepo}" --title "Release v${version}" --notes "Z-ERP Automated Update Patch v${version} (SHA-256: ${actualSha})"`);
      } catch {
        try {
          run(`gh release upload v${version} "${zipPath}" --repo "${updateRepo}" --clobber`);
        } catch (ghErr) {
          throw new Error('Release asset upload failed — manifest was committed but update is NOT published: ' + ghErr.message);
        }
      }
    }
  }

  console.log('\n========================================================');
  console.log(`🎉 [SUCCESS] Patch v${version} is LIVE and published!`);
  console.log('   Release asset uploaded; clients can download it after SHA256 verification.');
  console.log('========================================================\n');
}

main().catch((err) => {
  console.error('❌ Error publishing patch:', err);
  process.exit(1);
});

