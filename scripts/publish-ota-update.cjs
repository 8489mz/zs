const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { execSync } = require('child_process');
const { PASSCODE_ALGO_SCRYPT_V1, verifyReleasePasscodeHash } = require('./build-update-patch.cjs');

function run(cmd) {
  console.log('\n> ' + cmd);
  execSync(cmd, { stdio: 'inherit', cwd: path.join(__dirname, '..') });
}

function requestJson(urlStr, options = {}, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'Z-ERP-Release-Sync',
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...(options.headers || {}),
    };
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: options.method || 'GET',
        headers,
        timeout: options.timeout || 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: text, json });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('SaaS admin sync request timed out'));
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookies(setCookieHeader) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const pairs = [];
  let csrfToken = '';
  for (const raw of list) {
    const first = String(raw).split(';')[0].trim();
    if (!first) continue;
    pairs.push(first);
    const eq = first.indexOf('=');
    if (eq > 0) {
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (/csrf/i.test(k)) csrfToken = decodeURIComponent(v);
    }
  }
  return { cookieHeader: pairs.join('; '), csrfToken };
}

/**
 * Optionally registers or updates the newly published release and its seller-only
 * passcode + scrypt hash bundle inside the Oracle SaaS Super Admin panel
 * (/saas-admin/offline-releases) so the operator can view & copy codes anywhere.
 */
async function syncReleaseToSaasAdmin(record, env = process.env) {
  const baseUrl = String(env.ZS_SAAS_ADMIN_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return { synced: false, skipped: true, reason: 'ZS_SAAS_ADMIN_URL not configured' };
  }

  let authHeaders = {};
  const directCookie = String(env.ZS_SAAS_ADMIN_SESSION_COOKIE || '').trim();
  const directToken = String(env.ZS_SAAS_ADMIN_TOKEN || '').trim();
  const directCsrf = String(env.ZS_SAAS_ADMIN_CSRF_TOKEN || '').trim();
  const username = String(env.ZS_SAAS_ADMIN_USERNAME || '').trim();
  const password = String(env.ZS_SAAS_ADMIN_PASSWORD || '').trim();
  const tenantId = String(env.ZS_SAAS_ADMIN_TENANT_ID || 'zs').trim() || 'zs';

  if (directCookie) {
    authHeaders.Cookie = directCookie;
    if (directCsrf) authHeaders['X-CSRF-Token'] = directCsrf;
  } else if (directToken) {
    authHeaders.Authorization = `Bearer ${directToken}`;
    authHeaders['x-session-id'] = directToken;
  } else if (username && password) {
    const loginRes = await requestJson(
      `${baseUrl}/api/auth/login`,
      { method: 'POST', headers: { 'x-tenant-id': tenantId } },
      { username, password, tenantId },
    );
    if (loginRes.statusCode < 200 || loginRes.statusCode >= 300) {
      throw new Error(`SaaS admin login failed (HTTP ${loginRes.statusCode}): ${loginRes.body.slice(0, 200)}`);
    }
    const { cookieHeader, csrfToken } = extractCookies(loginRes.headers['set-cookie']);
    if (cookieHeader) authHeaders.Cookie = cookieHeader;
    if (csrfToken) authHeaders['X-CSRF-Token'] = csrfToken;
    const sessionToken =
      (loginRes.json && (loginRes.json.sessionId || loginRes.json.token || (loginRes.json.data && loginRes.json.data.sessionId))) || '';
    if (sessionToken) authHeaders['x-session-id'] = String(sessionToken);
  } else {
    return {
      synced: false,
      skipped: true,
      reason: 'Missing ZS_SAAS_ADMIN_SESSION_COOKIE / ZS_SAAS_ADMIN_TOKEN / ZS_SAAS_ADMIN_USERNAME+PASSWORD',
    };
  }

  // 1. Check existing releases
  const listRes = await requestJson(`${baseUrl}/api/admin/offline-releases`, {
    method: 'GET',
    headers: authHeaders,
  });
  if (listRes.statusCode < 200 || listRes.statusCode >= 300) {
    throw new Error(`Failed to list SaaS offline releases (HTTP ${listRes.statusCode}): ${listRes.body.slice(0, 200)}`);
  }
  const rows = Array.isArray(listRes.json) ? listRes.json : Array.isArray(listRes.json?.data) ? listRes.json.data : [];
  const existing = rows.find((r) => String(r.version || '').trim() === String(record.version).trim());

  let releaseId = existing ? Number(existing.id) : null;
  if (!existing) {
    const createPayload = {
      version: record.version,
      changelog: record.changelog || '',
      patchUrl: record.patchUrl,
      sha256: record.sha256,
      requiresPasscode: Boolean(record.requiresPasscode),
      ...(record.requiresPasscode && record.passcode ? { passcode: record.passcode } : {}),
      ...(record.requiresPasscode && record.passcodeHash && record.passcodeSalt
        ? {
            passcodeHash: record.passcodeHash,
            passcodeSalt: record.passcodeSalt,
            passcodeAlgo: record.passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1,
          }
        : {}),
    };
    const createRes = await requestJson(
      `${baseUrl}/api/admin/offline-releases`,
      { method: 'POST', headers: authHeaders },
      createPayload,
    );
    if (createRes.statusCode < 200 || createRes.statusCode >= 300) {
      throw new Error(`Failed to create SaaS release v${record.version} (HTTP ${createRes.statusCode}): ${createRes.body.slice(0, 200)}`);
    }
    releaseId = Number(createRes.json?.release?.id || createRes.json?.data?.release?.id || 0) || null;
  } else if (record.requiresPasscode && record.passcode && releaseId) {
    const passRes = await requestJson(
      `${baseUrl}/api/admin/offline-releases/${releaseId}/passcode`,
      { method: 'POST', headers: authHeaders },
      {
        passcode: record.passcode,
        ...(record.passcodeHash && record.passcodeSalt
          ? {
              passcodeHash: record.passcodeHash,
              passcodeSalt: record.passcodeSalt,
              passcodeAlgo: record.passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1,
            }
          : {}),
      },
    );
    if (passRes.statusCode < 200 || passRes.statusCode >= 300) {
      throw new Error(`Failed to sync passcode for v${record.version} (HTTP ${passRes.statusCode}): ${passRes.body.slice(0, 200)}`);
    }
  }

  let promoted = false;
  if (releaseId && String(env.ZS_SAAS_AUTO_PROMOTE || '').trim().toLowerCase() === 'true') {
    const promoteRes = await requestJson(`${baseUrl}/api/admin/offline-releases/${releaseId}/promote`, {
      method: 'POST',
      headers: authHeaders,
    });
    if (promoteRes.statusCode >= 200 && promoteRes.statusCode < 300) {
      promoted = true;
    }
  }

  return { synced: true, skipped: false, releaseId, created: !existing, promoted };
}

async function main() {
  const rootDir = path.join(__dirname, '..');
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const rawArgs = process.argv.slice(2);
  const version = (rawArgs.find((a) => !a.startsWith('--')) || pkg.version).trim();
  const forwardedFlags = rawArgs.filter((a) => ['--no-passcode', '--free', '--full-installer', '--skip-build'].includes(a));

  console.log('========================================================');
  console.log(`[release:patch] Full Automated OTA Release v${version}`);
  console.log('========================================================\n');

  // 1. Build update patch and manifests
  run(`node ./scripts/build-update-patch.cjs ${version}${forwardedFlags.length ? ' ' + forwardedFlags.join(' ') : ''}`);

  // 1b. Verify SA4 manifest parity + scrypt passcode hash integrity (zero plaintext passcode!)
  const zipPath = path.join(rootDir, `release/updates/Z-ERP-Patch-v${version}.zip`);
  const manifestPath = path.join(rootDir, `releases/manifest-${version}.json`);
  const passcodeJsonPath = path.join(rootDir, `backend/runtime/releases/passcode-${version}.json`);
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

  let sellerRecord = null;
  if (fs.existsSync(passcodeJsonPath)) {
    sellerRecord = JSON.parse(fs.readFileSync(passcodeJsonPath, 'utf8'));
  }
  if (manifest.requiresPasscode !== false) {
    if (!/^[a-f0-9]{64}$/i.test(String(manifest.passcodeHash || ''))) {
      throw new Error('Security refusal: passcode-protected manifest missing valid 64-hex passcodeHash');
    }
    if (!/^[a-f0-9]{16,128}$/i.test(String(manifest.passcodeSalt || ''))) {
      throw new Error('Security refusal: passcode-protected manifest missing valid passcodeSalt');
    }
    if (manifest.passcodeAlgo !== PASSCODE_ALGO_SCRYPT_V1) {
      throw new Error(`Security refusal: unsupported passcodeAlgo (${manifest.passcodeAlgo})`);
    }
    if (sellerRecord && sellerRecord.passcode) {
      const ok = verifyReleasePasscodeHash(
        sellerRecord.passcode,
        manifest.passcodeHash,
        manifest.passcodeSalt,
        manifest.passcodeAlgo,
      );
      if (!ok) {
        throw new Error('Parity failure: seller passcode does not verify against published manifest scrypt hash');
      }
    }
  }

  // 2. Commit manifests and package.json files
  console.log('\nCommitting update manifests to Git...');
  run('git add releases/ package.json frontend/package.json backend/package.json');
  try {
    run(`git commit -m "chore(release): release patch v${version}"`);
  } catch {
    console.log('No new files to commit or already committed.');
  }

  // 3. Push to main
  console.log('\nPushing updates to GitHub main branch...');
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

  // 5. Optional automatic sync to Oracle SaaS Super Admin panel (keeps local passcode-<version>.txt backup)
  const syncPayload = sellerRecord || {
    version,
    changelog: manifest.changelog || '',
    patchUrl: manifest.patchUrl,
    sha256: manifest.sha256,
    requiresPasscode: manifest.requiresPasscode !== false,
    passcode: null,
    passcodeHash: manifest.passcodeHash || null,
    passcodeSalt: manifest.passcodeSalt || null,
    passcodeAlgo: manifest.passcodeAlgo || null,
  };
  try {
    const syncRes = await syncReleaseToSaasAdmin(syncPayload, process.env);
    if (syncRes.synced) {
      console.log(
        `[release:patch] Synced v${version} + passcode to Oracle SaaS Admin (releaseId=${syncRes.releaseId}, created=${syncRes.created}, promoted=${syncRes.promoted}).`,
      );
    } else {
      console.log(`[release:patch] Oracle SaaS Admin sync skipped (${syncRes.reason}). Local backup preserved at backend/runtime/releases/passcode-${version}.txt.`);
    }
  } catch (syncErr) {
    console.warn(`[release:patch] WARNING: Oracle SaaS Admin sync failed (GitHub release succeeded; local backup preserved): ${syncErr.message}`);
  }

  console.log('\n========================================================');
  console.log(`[SUCCESS] Patch v${version} is LIVE and published!`);
  console.log('   Release asset uploaded; clients can download & verify via scrypt-v1 + SHA-256.');
  console.log('========================================================\n');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[ERROR] Error publishing patch:', err);
    process.exit(1);
  });
}

module.exports = { syncReleaseToSaasAdmin };
