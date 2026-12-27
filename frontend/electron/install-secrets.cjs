/*
 * Per-install secrets (secrets.json). The session secret also protects
 * stored MFA enrolments, so a file that cannot be read or decrypted is
 * kept aside under a dated name, never overwritten; writes are atomic.
 * An encrypted file met while the encryption service is unavailable may
 * be readable next time, so it is left in place. Either way the shop
 * still opens with fresh secrets for this run.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const KEYS = { sessionSecret: 32, csrfSecret: 32, developerMasterPassword: 24 };

function readStored(secretsPath, safeStorage) {
  const parsed = JSON.parse(fs.readFileSync(secretsPath, "utf8"));
  if (!parsed || typeof parsed !== "object")
    throw new Error("unexpected content");
  if (!parsed.encrypted) return parsed; // legacy plain form, re-saved encrypted below
  if (!safeStorage.isEncryptionAvailable()) {
    throw Object.assign(new Error("encryption service is not available"), {
      keepInPlace: true,
    });
  }
  return JSON.parse(
    safeStorage.decryptString(Buffer.from(parsed.encrypted, "base64")),
  );
}

function readWithRetry(secretsPath, safeStorage, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return readStored(secretsPath, safeStorage);
    } catch (error) {
      if (attempt >= attempts) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

function writeAtomic(secretsPath, content) {
  const temporary = `${secretsPath}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, secretsPath);
}

/** Fallback when DPAPI is unavailable: ACL the file to the current user. */
function restrictToCurrentUser(secretsPath) {
  if (process.platform !== "win32") return;
  try {
    execFileSync(
      "icacls",
      [
        secretsPath,
        "/inheritance:r",
        "/grant:r",
        `${process.env.USERNAME || ""}:F`,
      ],
      {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      },
    );
  } catch {}
}

/** Copy an unreadable file aside; false means it could not be saved and must not be replaced. */
function keepAside(secretsPath, dataDir, reason, log, now) {
  const aside = path.join(
    dataDir,
    `secrets.unreadable-${now.toISOString().replace(/[:.]/g, "-")}.json`,
  );
  try {
    fs.copyFileSync(secretsPath, aside, fs.constants.COPYFILE_EXCL);
    log.error(
      `[SECRETS] secrets.json could not be read (${reason}). The old file is kept at ${aside}; ` +
        "new secrets are used. Two-step login enrolments need the old file to work again.",
    );
    return true;
  } catch (copyError) {
    log.error(
      `[SECRETS] secrets.json could not be read (${reason}) or copied aside (${copyError.message}); ` +
        "it is left untouched and temporary secrets are used for this run.",
    );
    return false;
  }
}

function loadOrCreateSecrets({
  dataDir,
  safeStorage,
  log = console,
  now = new Date(),
}) {
  const secretsPath = path.join(dataDir, "secrets.json");
  let stored = {};
  let mayWrite = true;
  if (fs.existsSync(secretsPath)) {
    try {
      stored = readWithRetry(secretsPath, safeStorage);
    } catch (error) {
      if (error.keepInPlace) {
        mayWrite = false;
        log.error(
          `[SECRETS] secrets.json left untouched (${error.message}); temporary secrets are used for this run.`,
        );
      } else {
        mayWrite = keepAside(secretsPath, dataDir, error.message, log, now);
      }
    }
  }

  const secrets = {};
  for (const [key, bytes] of Object.entries(KEYS)) {
    secrets[key] = stored[key] || crypto.randomBytes(bytes).toString("hex");
  }
  if (!mayWrite) return secrets;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload = JSON.stringify(secrets);
    if (safeStorage.isEncryptionAvailable()) {
      writeAtomic(
        secretsPath,
        JSON.stringify({
          encrypted: safeStorage.encryptString(payload).toString("base64"),
        }),
      );
    } else {
      writeAtomic(secretsPath, payload);
      restrictToCurrentUser(secretsPath);
    }
  } catch (error) {
    log.error(`[SECRETS] Error writing secrets.json: ${error.message}`);
  }
  return secrets;
}

module.exports = { loadOrCreateSecrets };
