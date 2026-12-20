#!/usr/bin/env node
// Activation Studio — issues signed desktop licenses matching the backend
// ActivationService payload: machine binding (2-of-3 component hashes when
// provided, legacy machineId otherwise), plan/features/branches/devices/expiry.
// Supports RSA-SHA256 and Ed25519 private keys (detected from the PEM).
import readline from 'readline';
import { createPrivateKey, createSign, sign as cryptoSign } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

function parseOptionalInt(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function main() {
  const privateKeyPath = path.resolve(await ask('Path to activation-private.pem: '));
  const machineInput = String(await ask('Machine ID: ')).trim();
  const componentHashesRaw = String(
    await ask('Component hashes JSON (optional, {"machineGuid":"..","boardBios":"..","disk":".."}): '),
  ).trim();
  const customerName = String(await ask('Customer name: ')).trim() || 'عميل';
  const plan = String(await ask('Plan (optional): ')).trim();
  const featuresRaw = String(await ask('Features comma-separated (optional): ')).trim();
  const maxBranches = parseOptionalInt(await ask('Max branches (optional): '));
  const maxDevices = parseOptionalInt(await ask('Max devices (optional): '));
  const expiresAt = String(await ask('Expires at (optional, ISO date): ')).trim();
  const privateKeyPem = readFileSync(privateKeyPath, 'utf8');
  const privateKey = createPrivateKey(privateKeyPem);

  let componentHashes;
  if (componentHashesRaw) {
    const parsed = JSON.parse(componentHashesRaw);
    componentHashes = {};
    for (const key of ['machineGuid', 'boardBios', 'disk']) {
      if (parsed && typeof parsed[key] === 'string' && parsed[key].trim()) {
        componentHashes[key] = parsed[key].trim().toUpperCase();
      }
    }
    if (Object.keys(componentHashes).length < 2) {
      throw new Error('Component hashes need at least 2 of machineGuid/boardBios/disk (2-of-3 rule)');
    }
  }

  const payload = {
    machineId: machineInput.trim().toUpperCase(),
    ...(componentHashes ? { componentHashes } : {}),
    customerName,
    issuedAt: new Date().toISOString(),
    expiresAt: expiresAt || null,
    mode: 'desktop',
    plan: plan || null,
    features: featuresRaw ? featuresRaw.split(',').map((f) => f.trim()).filter(Boolean) : [],
    maxBranches,
    maxDevices,
  };
  const payloadBase64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  let signature;
  if (privateKey.asymmetricKeyType === 'ed25519') {
    signature = cryptoSign(null, Buffer.from(payloadBase64, 'utf8'), privateKey).toString('base64url');
  } else {
    const sign = createSign('RSA-SHA256');
    sign.update(payloadBase64);
    sign.end();
    signature = sign.sign(privateKey).toString('base64url');
  }
  console.log('\nActivation Code:\n');
  console.log(`${payloadBase64}.${signature}`);
  rl.close();
}

main().catch((error) => {
  console.error(error);
  rl.close();
  process.exit(1);
});
