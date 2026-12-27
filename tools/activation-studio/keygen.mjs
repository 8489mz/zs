#!/usr/bin/env node
/**
 * Offline production keypair generator for desktop activation.
 *
 * Run LOCALLY on the owner's machine, never in CI and never in chat:
 *
 *   npm run activation:keygen
 *   # or:
 *   node tools/activation-studio/keygen.mjs --private-out C:\zs-secrets\activation-private.enc.zskey
 *
 * Generates an Ed25519 keypair, encrypts the PRIVATE key with AES-256-GCM + scrypt
 * using a hidden passphrase you type locally, writes it ONLY outside this repository,
 * and embeds ONLY the PUBLIC key into both:
 *   - backend/src/modules/activation/activation-public-key.ts
 *   - frontend/electron/activation-public-key.cjs
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  ELECTRON_PUBLIC_KEY_FILE,
  PUBLIC_KEY_FILE,
  REPO_ROOT,
  assertPathOutsideRepo,
  generateEncryptedKeypair,
  renderBackendPublicKeyFile,
  syncPublicKeyFiles,
} from './crypto-keystore.mjs';

export { PUBLIC_KEY_FILE, ELECTRON_PUBLIC_KEY_FILE };

export function assertPrivateKeyOutsideRepo(privateOut, repoRoot = REPO_ROOT) {
  return assertPathOutsideRepo(privateOut, repoRoot);
}

export function renderPublicKeyFile(publicKeyPem) {
  return renderBackendPublicKeyFile(publicKeyPem);
}

/** Legacy/programmatic plain keygen API kept compatible for automated specs. */
export function generateActivationKeypair({
  privateOut,
  publicKeyFile = PUBLIC_KEY_FILE,
  electronPublicKeyFile = ELECTRON_PUBLIC_KEY_FILE,
  repoRoot = REPO_ROOT,
}) {
  const privatePath = assertPrivateKeyOutsideRepo(privateOut, repoRoot);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  mkdirSync(path.dirname(privatePath), { recursive: true });
  writeFileSync(privatePath, privatePem, { mode: 0o600, flag: 'wx' });
  syncPublicKeyFiles(publicPem, {
    publicKeyFile,
    electronPublicKeyFile: publicKeyFile === PUBLIC_KEY_FILE ? electronPublicKeyFile : null,
  });
  return { privatePath, publicKeyFile };
}

export { generateEncryptedKeypair };

function askText(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

function askHiddenPassword(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(prompt);
    if (!stdin.isTTY) {
      const rl = readline.createInterface({ input: stdin, output: stdout });
      rl.question('', (ans) => {
        rl.close();
        resolve(ans);
      });
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        stdout.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1);
          stdout.write('\b \b');
        }
      } else {
        value += ch;
        stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function runCli() {
  const args = process.argv.slice(2);
  const flagIndex = args.indexOf('--private-out');
  const plainMode = args.includes('--plain');
  const overwrite = args.includes('--force');
  let privateOut = flagIndex >= 0 ? args[flagIndex + 1] : null;

  if (!privateOut) {
    const defaultPath =
      process.platform === 'win32'
        ? 'C:\\zs-secrets\\activation-private.enc.zskey'
        : path.join(process.env.HOME || '/tmp', '.zs-secrets', 'activation-private.enc.zskey');
    const entered = await askText(`Save encrypted private key outside repo [${defaultPath}]: `);
    privateOut = entered || defaultPath;
  }

  if (plainMode) {
    const result = generateActivationKeypair({ privateOut });
    console.log(`Private key written outside the repo: ${result.privatePath} (never commit or share it)`);
    console.log(`Public keys embedded in:\n  - ${PUBLIC_KEY_FILE}\n  - ${ELECTRON_PUBLIC_KEY_FILE}`);
    return;
  }

  const pwd1 = await askHiddenPassword('Enter master password to encrypt private key (min 8 chars): ');
  if (pwd1.length < 8) {
    console.error('Error: password must be at least 8 characters.');
    process.exit(1);
  }
  const pwd2 = await askHiddenPassword('Confirm master password: ');
  if (pwd1 !== pwd2) {
    console.error('Error: passwords do not match.');
    process.exit(1);
  }

  const result = generateEncryptedKeypair({ privateOut, passphrase: pwd1, overwrite });
  console.log(`\nEncrypted Ed25519 private key saved outside repo: ${result.privatePath}`);
  console.log(`Public Key Fingerprint: ${result.publicKeyFingerprint}`);
  console.log(`Public keys updated in:\n  - ${result.publicKeyFile}\n  - ${result.electronPublicKeyFile}`);
  console.log('Next: keep a backup of the encrypted key file safely offline, commit ONLY the two public key files, and rebuild Electron.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((error) => {
    console.error(error?.message || error);
    process.exit(1);
  });
}
