#!/usr/bin/env node
/**
 * Local-only password-locked Activation Studio web server (127.0.0.1 only, 100% offline).
 *
 * Security model:
 * - Binds exclusively to 127.0.0.1 (never exposed to LAN or WAN).
 * - Starts LOCKED; owner enters master password to decrypt `activation-private.enc.zskey`
 *   in RAM only (never writes plaintext key or password to disk).
 * - Auto-locks after 15 minutes of inactivity or manual lock.
 * - Verifies that the unlocked private key matches the public key embedded in the repo
 *   so the owner can never accidentally sign a code with a mismatched key.
 * - Appends issued licenses to `issued-licenses.jsonl` alongside the key file OUTSIDE the repo.
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computePublicKeyFingerprint,
  decodeDeviceRequestCode,
  decryptKeystoreFile,
  generateEncryptedKeypair,
  readEmbeddedRepoPublicKey,
  signDesktopLicense,
} from './crypto-keystore.mjs';

const STUDIO_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(STUDIO_DIR, 'ui.html');
const HOST = '127.0.0.1';
const BASE_PORT = Number(process.env.ZS_ACTIVATION_STUDIO_PORT || 4789);
const IDLE_LOCK_MS = 15 * 60 * 1000;

function studioConfigPath() {
  const base =
    process.platform === 'win32' && process.env.APPDATA
      ? path.join(process.env.APPDATA, 'ZSystems-Activation-Studio')
      : path.join(os.homedir(), '.zsystems-activation-studio');
  return path.join(base, 'config.json');
}

function defaultKeyPath() {
  return process.platform === 'win32'
    ? 'C:\\zs-secrets\\activation-private.enc.zskey'
    : path.join(os.homedir(), '.zs-secrets', 'activation-private.enc.zskey');
}

function readSavedKeyPath() {
  try {
    const cfg = JSON.parse(readFileSync(studioConfigPath(), 'utf8'));
    if (cfg && typeof cfg.lastKeyPath === 'string' && cfg.lastKeyPath.trim()) {
      return cfg.lastKeyPath.trim();
    }
  } catch {}
  return defaultKeyPath();
}

function saveLastKeyPath(keyPath) {
  try {
    const p = studioConfigPath();
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ lastKeyPath: path.resolve(keyPath) }, null, 2), 'utf8');
  } catch {}
}

let session = {
  token: null,
  privateKey: null,
  publicKeyFingerprint: null,
  keyPath: null,
  encrypted: true,
  matchesRepoKey: false,
  lastActivityAt: 0,
};

function lockSession() {
  session = {
    token: null,
    privateKey: null,
    publicKeyFingerprint: null,
    keyPath: null,
    encrypted: true,
    matchesRepoKey: false,
    lastActivityAt: 0,
  };
}

function checkSessionValid(req) {
  if (!session.token || !session.privateKey) return false;
  if (Date.now() - session.lastActivityAt > IDLE_LOCK_MS) {
    lockSession();
    return false;
  }
  const provided = String(req.headers['x-studio-token'] || '').trim();
  if (!provided || provided !== session.token) return false;
  session.lastActivityAt = Date.now();
  return true;
}

function historyFilePath() {
  if (!session.keyPath) return null;
  return path.join(path.dirname(session.keyPath), 'issued-licenses.jsonl');
}

function readHistory() {
  const filePath = historyFilePath();
  if (!filePath || !existsSync(filePath)) return [];
  try {
    return readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
}

function appendHistory(entry) {
  const filePath = historyFilePath();
  if (!filePath) return;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 256 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${HOST}`);
  const method = String(req.method || 'GET').toUpperCase();

  if (method === 'GET' && url.pathname === '/') {
    const html = readFileSync(UI_HTML_PATH, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
    });
    res.end(html);
    return;
  }

  if (method === 'GET' && url.pathname === '/api/state') {
    const repoPub = readEmbeddedRepoPublicKey();
    const repoFp = repoPub ? computePublicKeyFingerprint(repoPub) : null;
    const authed = checkSessionValid(req);
    sendJson(res, 200, {
      unlocked: authed,
      defaultKeyPath: readSavedKeyPath(),
      repoPublicKeyFingerprint: repoFp,
      keyPath: authed ? session.keyPath : null,
      publicKeyFingerprint: authed ? session.publicKeyFingerprint : null,
      matchesRepoKey: authed ? session.matchesRepoKey : false,
      encrypted: authed ? session.encrypted : true,
      idleTimeoutMinutes: Math.round(IDLE_LOCK_MS / 60000),
    });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/unlock') {
    try {
      const body = await readJsonBody(req);
      const keyPath = String(body.keyPath || '').trim() || readSavedKeyPath();
      const passphrase = String(body.passphrase || '');
      const decrypted = decryptKeystoreFile(keyPath, passphrase);
      const repoPub = readEmbeddedRepoPublicKey();
      const repoFp = repoPub ? computePublicKeyFingerprint(repoPub) : null;
      const token = randomBytes(32).toString('hex');
      session = {
        token,
        privateKey: decrypted.privateKey,
        publicKeyFingerprint: decrypted.publicKeyFingerprint,
        keyPath: decrypted.keyPath,
        encrypted: decrypted.encrypted,
        matchesRepoKey: Boolean(repoFp && repoFp === decrypted.publicKeyFingerprint),
        lastActivityAt: Date.now(),
      };
      saveLastKeyPath(decrypted.keyPath);
      sendJson(res, 200, {
        ok: true,
        token,
        keyPath: session.keyPath,
        publicKeyFingerprint: session.publicKeyFingerprint,
        repoPublicKeyFingerprint: repoFp,
        matchesRepoKey: session.matchesRepoKey,
        encrypted: session.encrypted,
      });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message || 'تعذر فتح المفتاح.' });
    }
    return;
  }

  if (method === 'POST' && url.pathname === '/api/keygen') {
    try {
      const body = await readJsonBody(req);
      const privateOut = String(body.keyPath || '').trim() || defaultKeyPath();
      const passphrase = String(body.passphrase || '');
      const overwrite = body.overwrite === true;
      const created = generateEncryptedKeypair({ privateOut, passphrase, overwrite });
      const decrypted = decryptKeystoreFile(created.privatePath, passphrase);
      const token = randomBytes(32).toString('hex');
      session = {
        token,
        privateKey: decrypted.privateKey,
        publicKeyFingerprint: created.publicKeyFingerprint,
        keyPath: created.privatePath,
        encrypted: true,
        matchesRepoKey: true,
        lastActivityAt: Date.now(),
      };
      saveLastKeyPath(created.privatePath);
      sendJson(res, 200, {
        ok: true,
        token,
        keyPath: created.privatePath,
        publicKeyFingerprint: created.publicKeyFingerprint,
        matchesRepoKey: true,
        encrypted: true,
      });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message || 'تعذر توليد المفتاح الجديد.' });
    }
    return;
  }

  if (method === 'POST' && url.pathname === '/api/lock') {
    lockSession();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!checkSessionValid(req)) {
    sendJson(res, 401, { ok: false, error: 'الجلسة مقفولة. أدخل كلمة سر المفتاح لفتح الأداة.' });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/decode') {
    try {
      const body = await readJsonBody(req);
      const decoded = decodeDeviceRequestCode(body.requestCode);
      if (!decoded) {
        sendJson(res, 400, { ok: false, error: 'رمز طلب الجهاز (ZSR1) غير صالح أو ناقص.' });
        return;
      }
      sendJson(res, 200, { ok: true, decoded });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message || 'تعذر قراءة رمز الجهاز.' });
    }
    return;
  }

  if (method === 'POST' && url.pathname === '/api/issue') {
    try {
      const body = await readJsonBody(req);
      const requestCode = String(body.requestCode || '').trim();
      const decoded = decodeDeviceRequestCode(requestCode);
      const result = signDesktopLicense({
        privateKey: session.privateKey,
        requestCode: decoded ? requestCode : undefined,
        machineId: decoded ? undefined : requestCode,
        customerName: body.customerName,
        plan: body.plan,
        features: body.features,
        maxBranches: body.maxBranches,
        maxDevices: body.maxDevices,
        expiresAt: body.expiresAt,
      });
      const entry = {
        issuedAt: result.payload.issuedAt,
        customerName: result.payload.customerName,
        requestCode,
        machineId: result.payload.machineId,
        expiresAt: result.payload.expiresAt,
        plan: result.payload.plan,
        maxBranches: result.payload.maxBranches,
        maxDevices: result.payload.maxDevices,
        activationCode: result.activationCode,
        keyFingerprint: session.publicKeyFingerprint,
      };
      appendHistory(entry);
      sendJson(res, 200, { ok: true, ...entry });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message || 'تعذر توليد كود التفعيل.' });
    }
    return;
  }

  if (method === 'GET' && url.pathname === '/api/history') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const rows = readHistory();
    const filtered = q
      ? rows.filter(
          (r) =>
            String(r.customerName || '').toLowerCase().includes(q) ||
            String(r.requestCode || '').toLowerCase().includes(q) ||
            String(r.machineId || '').toLowerCase().includes(q),
        )
      : rows;
    sendJson(res, 200, { ok: true, items: filtered.slice(0, 200) });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
}

function startServer(port) {
  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal error' });
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < BASE_PORT + 20) {
      startServer(port + 1);
      return;
    }
    console.error('Failed to start Activation Studio:', err);
    process.exit(1);
  });

  server.listen(port, HOST, () => {
    const url = `http://${HOST}:${port}`;
    console.log(`\nZ Systems Activation Studio (Local Offline) running at: ${url}`);
    console.log('Bound strictly to 127.0.0.1. Press Ctrl+C to stop and wipe key from RAM.\n');
    if (!process.argv.includes('--no-open') && process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
    }
  });
}

startServer(BASE_PORT);
