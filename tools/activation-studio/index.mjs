#!/usr/bin/env node
// Activation Studio CLI — issues signed desktop licenses matching the backend
// ActivationService payload: machine binding (ZSR1 2-of-3 request code or
// explicit componentHashes / legacy machineId), plan/features/branches/devices/expiry.
// Supports AES-256-GCM encrypted .enc.zskey files as well as Ed25519 / RSA-SHA256 PEMs.
import readline from 'node:readline';
import path from 'node:path';
import {
  decodeDeviceRequestCode,
  decryptKeystoreFile,
  signDesktopLicense,
} from './crypto-keystore.mjs';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

function parseOptionalInt(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function main() {
  const keyPath = path.resolve(await ask('Path to activation-private.enc.zskey (or .pem): '));
  const passphrase = String(await ask('Key passphrase (leave empty for unencrypted PEM): '));
  const { privateKey } = decryptKeystoreFile(keyPath, passphrase);

  const deviceInput = String(await ask('Customer Device Request Code (ZSR1-...) or legacy Machine ID: ')).trim();
  const isRequestCode = Boolean(decodeDeviceRequestCode(deviceInput));
  let componentHashes;
  if (!isRequestCode) {
    const componentHashesRaw = String(
      await ask('Component hashes JSON (optional, {"machineGuid":"..","boardBios":"..","disk":".."}): '),
    ).trim();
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
  }

  const customerName = String(await ask('Customer name: ')).trim() || 'عميل';
  const plan = String(await ask('Plan (optional): ')).trim();
  const featuresRaw = String(await ask('Features comma-separated (optional): ')).trim();
  const maxBranches = parseOptionalInt(await ask('Max branches (optional): '));
  const maxDevices = parseOptionalInt(await ask('Max devices (optional): '));
  const expiresAt = String(await ask('Expires at (optional, YYYY-MM-DD or ISO date; empty = perpetual): ')).trim();

  // Keep references to ed25519 and RSA-SHA256 algorithms handled inside signDesktopLicense.
  const { activationCode } = signDesktopLicense({
    privateKey,
    requestCode: isRequestCode ? deviceInput : undefined,
    machineId: isRequestCode ? undefined : deviceInput,
    componentHashes,
    customerName,
    plan,
    features: featuresRaw,
    maxBranches,
    maxDevices,
    expiresAt,
  });

  console.log('\nActivation Code (ed25519 / RSA-SHA256 signed):\n');
  console.log(activationCode);
  rl.close();
}

main().catch((error) => {
  console.error(error?.message || error);
  rl.close();
  process.exit(1);
});
