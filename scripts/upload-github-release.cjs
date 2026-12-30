const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { execSync } = require('child_process');

function collectCandidateTokens() {
  const candidates = [];
  const pushUnique = (source, raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    if (candidates.some((c) => c.token === clean)) return;
    candidates.push({ source, token: clean });
  };
  pushUnique('GITHUB_TOKEN', process.env.GITHUB_TOKEN);
  pushUnique('GH_TOKEN', process.env.GH_TOKEN);
  try {
    pushUnique(
      'gh auth token',
      execSync('gh auth token', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    // gh CLI not available or not logged in
  }
  try {
    const out = execSync('git credential fill', {
      input: 'protocol=https\nhost=github.com\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const match = out.match(/password=(.+)/);
    if (match) pushUnique('git credential', match[1]);
  } catch {
    // credential helper unavailable
  }
  return candidates;
}

function getGitToken() {
  return collectCandidateTokens()[0]?.token || null;
}

async function resolvePushTokenForRepo(repo, explicitToken) {
  if (explicitToken) return explicitToken;
  const candidates = collectCandidateTokens();
  if (candidates.length === 0) {
    throw new Error('Could not find GitHub token in environment, gh CLI, or Git credentials.');
  }
  if (candidates.length === 1) return candidates[0].token;
  for (const candidate of candidates) {
    try {
      const check = await httpOrHttpsRequest(`https://api.github.com/repos/${repo}`, {
        method: 'GET',
        headers: {
          'User-Agent': 'Z-Systems-Release-Agent',
          Authorization: `Bearer ${candidate.token}`,
          Accept: 'application/vnd.github.v3+json',
        },
        timeout: 15000,
      });
      if (check.statusCode === 200 && check.json?.permissions?.push) {
        console.log(`[GitHub Upload] Authenticated with ${candidate.source} (push=true on ${repo}).`);
        return candidate.token;
      }
    } catch {
      // Try next token source
    }
  }
  return candidates[0].token;
}

function getRepoSlug() {
  const override = String(process.env.ZS_OFFLINE_UPDATE_REPO || '').trim();
  return override || '8489mz/zsupdates';
}

function httpOrHttpsRequest(url, options, postData) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'http:' ? http : https;
    const reqOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 443 : 443),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: options.timeout || 60000,
    };
    if (parsed.protocol === 'http:' && !parsed.port) {
      reqOpts.port = 80;
    }

    const req = transport.request(reqOpts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(httpOrHttpsRequest(res.headers.location, options, postData));
      }

      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ statusCode: res.statusCode, headers: res.headers, body: text, json });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`GitHub API request timed out: ${url}`));
    });

    if (postData) {
      if (Buffer.isBuffer(postData) || typeof postData === 'string') {
        req.write(postData);
        req.end();
      } else if (typeof postData.pipe === 'function') {
        postData.pipe(req);
      } else {
        req.end();
      }
    } else {
      req.end();
    }
  });
}

/**
 * Creates or updates a single text file on a GitHub repository branch using the
 * GitHub Contents API (`GET` to obtain existing blob SHA if present, then `PUT`).
 */
async function upsertRepoFileViaApi({
  repo,
  remotePath,
  contentUtf8,
  commitMessage,
  token,
  branch = 'main',
  apiBaseUrl = 'https://api.github.com',
}) {
  const cleanBase = String(apiBaseUrl).replace(/\/+$/, '');
  const cleanRemotePath = String(remotePath).replace(/^\/+/, '');
  const url = `${cleanBase}/repos/${repo}/contents/${cleanRemotePath}`;
  const headers = {
    'User-Agent': 'Z-Systems-Release-Agent',
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github.v3+json',
  };

  let existingSha = null;
  const getRes = await httpOrHttpsRequest(`${url}?ref=${encodeURIComponent(branch)}`, {
    method: 'GET',
    headers,
  });
  if (getRes.statusCode === 200 && getRes.json && typeof getRes.json.sha === 'string') {
    existingSha = getRes.json.sha;
  } else if (getRes.statusCode !== 404) {
    throw new Error(`Failed reading existing ${cleanRemotePath} on ${repo}: HTTP ${getRes.statusCode} - ${getRes.body}`);
  }

  const body = JSON.stringify({
    message: commitMessage,
    content: Buffer.from(contentUtf8, 'utf8').toString('base64'),
    branch,
    ...(existingSha ? { sha: existingSha } : {}),
  });

  const putRes = await httpOrHttpsRequest(
    url,
    {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    },
    body,
  );

  if (putRes.statusCode !== 200 && putRes.statusCode !== 201) {
    throw new Error(`Failed publishing ${cleanRemotePath} to ${repo}: HTTP ${putRes.statusCode} - ${putRes.body}`);
  }

  return {
    path: cleanRemotePath,
    created: putRes.statusCode === 201,
    sha: putRes.json?.content?.sha || null,
  };
}

/**
 * Publishes `releases/manifest-<version>.json` and `releases/manifest-latest.json`
 * directly to the public updates-only repository (`8489mz/zsupdates` `main` branch)
 * so desktop clients and `ApplyAndRestart.ps1` read the exact SA4-verified manifest.
 */
async function publishManifestFilesToUpdatesRepo(version, options = {}) {
  const repo = options.repo || getRepoSlug();
  const token = await resolvePushTokenForRepo(repo, options.token);
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const apiBaseUrl = options.apiBaseUrl || 'https://api.github.com';
  const branch = options.branch || 'main';

  const versionManifestPath = path.join(rootDir, 'releases', `manifest-${version}.json`);
  const latestManifestPath = path.join(rootDir, 'releases', 'manifest-latest.json');
  if (!fs.existsSync(versionManifestPath)) {
    throw new Error(`Missing version manifest: ${versionManifestPath}`);
  }
  if (!fs.existsSync(latestManifestPath)) {
    throw new Error(`Missing latest manifest: ${latestManifestPath}`);
  }

  const versionContent = fs.readFileSync(versionManifestPath, 'utf8').replace(/^\uFEFF/, '');
  const latestContent = fs.readFileSync(latestManifestPath, 'utf8').replace(/^\uFEFF/, '');

  for (const [label, raw] of [
    [`manifest-${version}.json`, versionContent],
    ['manifest-latest.json', latestContent],
  ]) {
    const parsed = JSON.parse(raw);
    if (parsed.passcode) {
      throw new Error(`Security refusal: ${label} must NEVER contain a plaintext passcode`);
    }
    const sha = String(parsed.sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      throw new Error(`SA4 refusal: ${label} is missing a valid 64-hex sha256 pin`);
    }
    const expectedPrefix = `https://github.com/${repo}/releases/download/`;
    if (!String(parsed.patchUrl || '').trim().startsWith(expectedPrefix)) {
      throw new Error(`SA4 refusal: ${label} patchUrl (${parsed.patchUrl}) must start with ${expectedPrefix}`);
    }
  }

  console.log(`[GitHub Upload] Publishing SA4 manifests to ${repo} (${branch} branch)...`);
  const versionRes = await upsertRepoFileViaApi({
    repo,
    remotePath: `releases/manifest-${version}.json`,
    contentUtf8: versionContent,
    commitMessage: `chore(ota): publish manifest v${version}`,
    token,
    branch,
    apiBaseUrl,
  });
  const latestRes = await upsertRepoFileViaApi({
    repo,
    remotePath: 'releases/manifest-latest.json',
    contentUtf8: latestContent,
    commitMessage: `chore(ota): update manifest-latest to v${version}`,
    token,
    branch,
    apiBaseUrl,
  });
  console.log(
    `[GitHub Upload] Published manifests to https://raw.githubusercontent.com/${repo}/${branch}/releases/manifest-latest.json`,
  );
  return { versionRes, latestRes };
}

async function uploadReleaseAsset(version) {
  const repo = getRepoSlug();
  const token = await resolvePushTokenForRepo(repo);
  const tag = `v${version}`;
  const zipName = `Z-ERP-Patch-v${version}.zip`;
  const rootDir = path.resolve(__dirname, '..');
  const zipPath = path.join(rootDir, 'release', 'updates', zipName);

  if (!fs.existsSync(zipPath)) {
    throw new Error(`Patch file does not exist at: ${zipPath}`);
  }

  const fileStats = fs.statSync(zipPath);
  const fileBuffer = fs.readFileSync(zipPath);
  const zipSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex').toLowerCase();

  // SA4 pre-upload parity check: refuse uploading if local manifest digest disagrees with the ZIP.
  const manifestPath = path.join(rootDir, 'releases', `manifest-${version}.json`);
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    const manifestSha = String(manifest.sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(manifestSha) || manifestSha !== zipSha256) {
      throw new Error(
        `SA4 parity failure: manifest-${version}.json sha256 (${manifestSha || 'missing'}) does not match ${zipName} (${zipSha256})`,
      );
    }
    const expectedUrl = `https://github.com/${repo}/releases/download/${tag}/${zipName}`;
    if (manifest.patchUrl && String(manifest.patchUrl).trim() !== expectedUrl) {
      throw new Error(`SA4 parity failure: manifest patchUrl (${manifest.patchUrl}) !== ${expectedUrl}`);
    }
  }

  console.log(`[GitHub Upload] Repository: ${repo}`);
  console.log(`[GitHub Upload] Release Tag: ${tag}`);
  console.log(`[GitHub Upload] File: ${zipName} (${(fileStats.size / 1024 / 1024).toFixed(2)} MB, ${fileStats.size} bytes)`);
  console.log(`[GitHub Upload] SHA-256: ${zipSha256}`);

  const commonHeaders = {
    'User-Agent': 'Z-Systems-Release-Agent',
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github.v3+json',
  };

  // 1. Get or Create Release
  let release = null;
  const getRelRes = await httpOrHttpsRequest(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, {
    method: 'GET',
    headers: commonHeaders,
  });

  if (getRelRes.statusCode === 200 && getRelRes.json) {
    release = getRelRes.json;
    console.log(`[GitHub Upload] Found existing release: ${release.name || tag} (ID: ${release.id})`);
  } else {
    console.log(`[GitHub Upload] Creating new release for tag ${tag}...`);
    const createBody = JSON.stringify({
      tag_name: tag,
      target_commitish: 'main',
      name: `Release ${tag}`,
      body: `Z-ERP Automated Update Patch ${tag}\n\nSHA-256: ${zipSha256}\nSize: ${fileStats.size} bytes`,
      draft: false,
      prerelease: false,
    });
    const createRes = await httpOrHttpsRequest(
      `https://api.github.com/repos/${repo}/releases`,
      {
        method: 'POST',
        headers: {
          ...commonHeaders,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(createBody),
        },
        timeout: 60000,
      },
      createBody,
    );

    if (createRes.statusCode !== 201 || !createRes.json) {
      throw new Error(`Failed to create release: HTTP ${createRes.statusCode} - ${createRes.body}`);
    }
    release = createRes.json;
    console.log(`[GitHub Upload] Release created successfully (ID: ${release.id})`);
  }

  // 2. Check if asset already exists on this release
  if (Array.isArray(release.assets)) {
    for (const asset of release.assets) {
      if (asset.name === zipName) {
        console.log(`[GitHub Upload] Asset ${zipName} already exists (ID: ${asset.id}). Deleting old asset...`);
        const delRes = await httpOrHttpsRequest(`https://api.github.com/repos/${repo}/releases/assets/${asset.id}`, {
          method: 'DELETE',
          headers: commonHeaders,
        });
        if (delRes.statusCode === 204 || delRes.statusCode === 200) {
          console.log('[GitHub Upload] Old asset deleted.');
        }
      }
    }
  }

  // 3. Upload Asset (10-minute timeout for ~50 MB ZIP over normal broadband connections)
  console.log(`[GitHub Upload] Uploading ${zipName} to release ${tag}...`);
  const uploadUrl = `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(zipName)}`;

  const uploadRes = await httpOrHttpsRequest(
    uploadUrl,
    {
      method: 'POST',
      headers: {
        ...commonHeaders,
        'Content-Type': 'application/zip',
        'Content-Length': fileBuffer.length,
      },
      timeout: 10 * 60 * 1000,
    },
    fileBuffer,
  );

  if (uploadRes.statusCode !== 201 || !uploadRes.json) {
    throw new Error(`Failed to upload asset: HTTP ${uploadRes.statusCode} - ${uploadRes.body}`);
  }

  const downloadUrl = uploadRes.json.browser_download_url;

  // 4. Publish SA4 manifests (manifest-<version>.json + manifest-latest.json) to updates repo main branch
  await publishManifestFilesToUpdatesRepo(version, { token, repo, rootDir });

  console.log('\n========================================================');
  console.log('[SUCCESS] Patch ZIP + SA4 manifests published to updates channel!');
  console.log(`Direct Download URL: ${downloadUrl}`);
  console.log(`Live Manifest URL:   https://raw.githubusercontent.com/${repo}/main/releases/manifest-latest.json`);
  console.log('========================================================\n');

  return downloadUrl;
}

if (require.main === module) {
  const version = process.argv[2] || require('../package.json').version;
  uploadReleaseAsset(version).catch((err) => {
    console.error(`[ERROR] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  uploadReleaseAsset,
  publishManifestFilesToUpdatesRepo,
  upsertRepoFileViaApi,
};
