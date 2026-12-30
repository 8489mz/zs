#!/usr/bin/env node
/**
 * Builds a single self-contained, 100% offline, password-encrypted HTML keygen
 * (`Z-Systems-Keygen.html`) for USB flash drives / mobile use at customer sites.
 *
 * Usage (run locally on the owner's PC, never in chat or CI):
 *   npm run activation:portable-html
 *   # or with explicit paths:
 *   node tools/activation-studio/build-portable-html.mjs \
 *     --key D:\zs-secrets\activation-private.pem \
 *     --out D:\zs-secrets\Z-Systems-Keygen.html
 *
 * Security invariants:
 * - Strictly refuses to write anywhere inside the git repository (`assertPathOutsideRepo`).
 * - Private key seed (32 bytes) is encrypted with PBKDF2-HMAC-SHA512 (120,000 iters) +
 *   ChaCha20 + HMAC-SHA512 (Encrypt-then-MAC). Zero plaintext key bytes exist in the HTML.
 * - Generated HTML embeds pure-JS SHA-256/SHA-512/PBKDF2/ChaCha20/Ed25519 so it works
 *   offline from `file://` on ANY Windows/mobile browser without WebCrypto or Node.js.
 * - Runs a cryptographic self-test against Node's native `crypto.verify` before writing.
 */
import { createHmac, createPublicKey, pbkdf2Sync, randomBytes, verify as cryptoVerify } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  REPO_ROOT,
  assertPathOutsideRepo,
  computePublicKeyFingerprint,
  decryptKeystoreFile,
  readEmbeddedRepoPublicKey,
} from './crypto-keystore.mjs';
import {
  PORTABLE_ENVELOPE_FORMAT,
  PORTABLE_PBKDF2_ITERATIONS,
  getPortableCryptoBrowserSource,
} from './portable-crypto-runtime.mjs';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ENVELOPE_DOMAIN = Buffer.from('ZS-PORTABLE-KEYGEN-V1', 'utf8');

function runPureRuntimeInVm() {
  const sandbox = {
    Uint8Array,
    Uint32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    BigInt,
    Map,
    Math,
    Date,
    JSON,
    String,
    Number,
    Array,
    Error,
    TextEncoder,
    Buffer,
    globalThis: {},
  };
  vm.createContext(sandbox);
  return vm.runInContext(`${getPortableCryptoBrowserSource()}\nZSPortableCrypto;`, sandbox);
}

export function extractEd25519RawSeedAndPublic(privateKey) {
  if (!privateKey || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('أداة HTML المحمولة تدعم مفاتيح Ed25519 فقط.');
  }
  const pkcs8Der = privateKey.export({ type: 'pkcs8', format: 'der' });
  if (
    pkcs8Der.length !== 48 ||
    Buffer.compare(pkcs8Der.subarray(0, 16), ED25519_PKCS8_PREFIX) !== 0
  ) {
    throw new Error('تعذر استخراج البذرة الخام (32 بايت) من مفتاح Ed25519.');
  }
  const seed = Buffer.from(pkcs8Der.subarray(16, 48));
  const publicKeyObj = createPublicKey(privateKey);
  const publicPem = publicKeyObj.export({ type: 'spki', format: 'pem' }).toString();
  const spkiDer = publicKeyObj.export({ type: 'spki', format: 'der' });
  if (
    spkiDer.length !== 44 ||
    Buffer.compare(spkiDer.subarray(0, 12), ED25519_SPKI_PREFIX) !== 0
  ) {
    throw new Error('تعذر استخراج المفتاح العام الخام (32 بايت) من مفتاح Ed25519.');
  }
  const publicKeyRaw = Buffer.from(spkiDer.subarray(12, 44));
  return { seed, publicKeyRaw, publicPem, publicKeyObj };
}

export function encryptSeedForPortableHtml(privateKey, passphrase, options = {}) {
  const pwd = String(passphrase || '');
  if (pwd.length < 8) {
    throw new Error('كلمة سر تأمين ملف HTML يجب أن لا تقل عن 8 أحرف.');
  }
  const iterations = Number(options.iterations) || PORTABLE_PBKDF2_ITERATIONS;
  const { seed, publicKeyRaw, publicPem, publicKeyObj } = extractEd25519RawSeedAndPublic(privateKey);

  // Use the exact pure-JS ChaCha20 from the browser runtime to guarantee parity.
  const runtime = runPureRuntimeInVm();
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const keyMaterial = pbkdf2Sync(Buffer.from(pwd, 'utf8'), salt, iterations, 64, 'sha512');
  const encKey = new Uint8Array(keyMaterial.subarray(0, 32));
  const macKey = Buffer.from(keyMaterial.subarray(32, 64));

  const ciphertext = Buffer.from(runtime.chacha20Xor(encKey, new Uint8Array(nonce), 1, new Uint8Array(seed)));
  const tag = createHmac('sha512', macKey)
    .update(Buffer.concat([ENVELOPE_DOMAIN, salt, nonce, ciphertext]))
    .digest();

  seed.fill(0);
  keyMaterial.fill(0);
  encKey.fill(0);
  macKey.fill(0);

  return {
    envelope: {
      format: PORTABLE_ENVELOPE_FORMAT,
      kdf: 'pbkdf2-hmac-sha512',
      cipher: 'chacha20-hmac-sha512',
      algorithm: 'ed25519',
      iterations,
      salt: salt.toString('base64'),
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: tag.toString('base64'),
      publicKeyRaw: publicKeyRaw.toString('base64'),
      publicKeyFingerprint: computePublicKeyFingerprint(publicPem),
      createdAt: new Date().toISOString(),
    },
    publicPem,
    publicKeyObj,
  };
}

function escapeJsonForInlineScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

export function renderPortableKeygenHtml(envelope) {
  const cryptoSource = getPortableCryptoBrowserSource();
  const envelopeJson = escapeJsonForInlineScript(envelope);
  const fingerprint = String(envelope.publicKeyFingerprint || '').replace(/[^A-F0-9]/gi, '');

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>مولد أكواد تفعيل Z-Systems — النسخة المحمولة المشفرة</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 14px 36px;
      background: #f1f5f9;
      color: #0f172a;
      font-family: 'Segoe UI', Tahoma, Arial, sans-serif;
      line-height: 1.5;
    }
    .shell {
      max-width: 760px;
      margin: 0 auto;
    }
    .card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.05);
      padding: 20px 22px;
      margin-bottom: 14px;
    }
    .header-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 14px;
      margin-bottom: 16px;
    }
    .title-wrap {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .accent-bar {
      width: 4px;
      height: 28px;
      border-radius: 3px;
      background: #170e5e;
      flex-shrink: 0;
    }
    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 800;
      color: #0f172a;
    }
    .subtitle {
      margin: 2px 0 0;
      font-size: 12.5px;
      color: #64748b;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 700;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      color: #334155;
      font-family: Consolas, monospace;
    }
    .pill-ok {
      background: #ecfdf5;
      border-color: #a7f3d0;
      color: #065f46;
      font-family: 'Segoe UI', Tahoma, Arial, sans-serif;
    }
    .pill-warn {
      background: #fffbeb;
      border-color: #fde68a;
      color: #92400e;
      font-family: 'Segoe UI', Tahoma, Arial, sans-serif;
    }
    .field {
      margin-bottom: 14px;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 700;
      color: #1e293b;
      margin-bottom: 6px;
    }
    input[type="text"],
    input[type="password"],
    input[type="number"],
    input[type="date"],
    textarea {
      width: 100%;
      border: 1.5px solid #cbd5e1;
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 13.5px;
      color: #0f172a;
      background: #ffffff;
      outline: none;
      font-family: inherit;
    }
    input:focus, textarea:focus {
      border-color: #170e5e;
      box-shadow: 0 0 0 3px rgba(23, 14, 94, 0.1);
    }
    .mono {
      font-family: Consolas, 'Courier New', monospace !important;
      direction: ltr;
      text-align: left;
    }
    .hint {
      font-size: 11.5px;
      color: #64748b;
      margin-top: 5px;
    }
    .grid-2 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }
    @media (max-width: 600px) {
      .grid-2 { grid-template-columns: 1fr; }
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      border-radius: 10px;
      padding: 10px 16px;
      font-size: 13.5px;
      font-weight: 700;
      cursor: pointer;
      border: 1px solid transparent;
      font-family: inherit;
    }
    .btn-primary {
      background: #170e5e;
      color: #ffffff;
      border-color: #170e5e;
    }
    .btn-primary:hover { background: #22167d; }
    .btn-primary:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-secondary {
      background: #f8fafc;
      color: #1e293b;
      border-color: #cbd5e1;
    }
    .btn-secondary:hover { background: #e2e8f0; }
    .btn-danger {
      background: #fef2f2;
      color: #991b1b;
      border-color: #fecaca;
    }
    .btn-danger:hover { background: #fee2e2; }
    .preset-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 10px;
    }
    .preset-btn {
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      color: #334155;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      font-family: inherit;
    }
    .preset-btn.active {
      background: #170e5e;
      border-color: #170e5e;
      color: #ffffff;
    }
    .alert {
      display: none;
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12.5px;
      font-weight: 600;
      margin-bottom: 12px;
      border: 1px solid transparent;
    }
    .alert.show { display: block; }
    .alert.error { background: #fef2f2; border-color: #fecaca; color: #991b1b; }
    .alert.success { background: #ecfdf5; border-color: #a7f3d0; color: #065f46; }
    .alert.info { background: #eff6ff; border-color: #bfdbfe; color: #1e40af; }
    .hidden { display: none !important; }
    .status-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 10px 14px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      margin-bottom: 16px;
    }
    .result-box {
      background: #f8fafc;
      border: 1.5px solid #cbd5e1;
      border-radius: 12px;
      padding: 14px;
      margin-top: 14px;
    }
    .code-output {
      width: 100%;
      min-height: 92px;
      resize: vertical;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px;
      font-family: Consolas, 'Courier New', monospace;
      font-size: 12px;
      direction: ltr;
      text-align: left;
      word-break: break-all;
      color: #0f172a;
    }
    details {
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      padding: 10px 12px;
      margin-bottom: 14px;
      background: #f8fafc;
    }
    summary {
      cursor: pointer;
      font-size: 12.5px;
      font-weight: 700;
      color: #334155;
      user-select: none;
    }
    .footer-note {
      font-size: 11.5px;
      color: #64748b;
      text-align: center;
      margin-top: 8px;
    }
  </style>
</head>
<body>
  <div class="shell">
    <!-- LOCKED VIEW -->
    <div id="lockedView" class="card">
      <div class="header-row">
        <div class="title-wrap">
          <span class="accent-bar"></span>
          <div>
            <h1>مولد أكواد تفعيل Z-Systems — النسخة المحمولة</h1>
            <p class="subtitle">توقيع Ed25519 أوفلاين 100% — المفتاح الخاص مشفر بكلمة سرك ولا يُحفظ مكشوفاً</p>
          </div>
        </div>
        <span class="pill" id="fpBadge">KEY: ${fingerprint}</span>
      </div>

      <div id="lockAlert" class="alert"></div>

      <form id="unlockForm" autocomplete="off">
        <div class="field">
          <label for="unlockPassword">كلمة سر فك القفل</label>
          <input
            id="unlockPassword"
            name="zs_unlock_secret_once"
            type="password"
            autocomplete="new-password"
            data-lpignore="true"
            data-1p-ignore="true"
            data-form-type="other"
            placeholder="أدخل كلمة سر فك تشفير المفتاح الخاص..."
            required
          />
          <div class="hint">يُفك المفتاح داخل الذاكرة المؤقتة لهذه الصفحة فقط ويُمسح تلقائياً عند الإغلاق أو بعد 5 دقائق خمول.</div>
        </div>
        <button type="submit" id="unlockBtn" class="btn btn-primary" style="width: 100%;">فتح المولد</button>
      </form>

      <div class="alert info show" style="margin-top: 14px; margin-bottom: 0;">
        توجيه أمان: افتح هذا الملف مباشرة من الفلاشة عند العميل دون نسخه على جهازه، ثم أغلق المتصفح وانزع الفلاشة فور التفعيل.
      </div>
    </div>

    <!-- UNLOCKED VIEW -->
    <div id="unlockedView" class="card hidden">
      <div class="header-row">
        <div class="title-wrap">
          <span class="accent-bar"></span>
          <div>
            <h1>إصدار كود تفعيل لجهاز عميل</h1>
            <p class="subtitle">متوافق مع بوابة إلكترون والمرآة المزدوجة (2 من 3 هاردوير: ويندوز + بوردة + هارد)</p>
          </div>
        </div>
        <span class="pill">KEY: ${fingerprint}</span>
      </div>

      <div class="status-strip">
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <span class="pill pill-ok">مفتوح في الذاكرة المؤقتة</span>
          <span class="pill pill-warn" id="lockTimerPill">قفل تلقائي خلال 05:00</span>
        </div>
        <button type="button" id="lockNowBtn" class="btn btn-danger" style="padding: 6px 12px; font-size: 12px;">قفل ومسح الذاكرة فوراً</button>
      </div>

      <div id="issueAlert" class="alert"></div>

      <form id="issueForm" autocomplete="off">
        <div class="field">
          <label for="reqCodeInput">رمز طلب الجهاز (ZSR1-...)</label>
          <input
            id="reqCodeInput"
            type="text"
            class="mono"
            placeholder="ZSR1-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
            required
          />
          <div id="reqCodeStatus" class="hint">انسخ رمز الجهاز من شاشة التفعيل عند العميل والصقه هنا.</div>
        </div>

        <div class="field">
          <label for="customerNameInput">اسم العميل / المحل</label>
          <input
            id="customerNameInput"
            type="text"
            placeholder="مثال: Ai Kids أو مطعم البركة"
            required
          />
          <div class="hint">يظهر هذا الاسم أيضاً في تنبيهات تلجرام عند إرسال بلاغات «إلكترون أوفلاين».</div>
        </div>

        <div class="field">
          <label>مدة الترخيص</label>
          <div class="preset-row" id="durationPresets">
            <button type="button" class="preset-btn active" data-days="0">دائم (بدون انتهاء)</button>
            <button type="button" class="preset-btn" data-days="365">سنة واحدة</button>
            <button type="button" class="preset-btn" data-days="180">6 شهور</button>
            <button type="button" class="preset-btn" data-days="30">شهر تجريبي</button>
            <button type="button" class="preset-btn" data-days="custom">تاريخ مخصص</button>
          </div>
          <input id="expiresAtInput" type="date" class="hidden" />
        </div>

        <details>
          <summary>إعدادات متقدمة اختيارية (الخطة / الفروع / الأجهزة)</summary>
          <div class="grid-2" style="margin-top: 12px;">
            <div class="field" style="margin-bottom: 0;">
              <label for="planInput">الخطة (اختياري)</label>
              <input id="planInput" type="text" placeholder="مثال: pro" />
            </div>
            <div class="field" style="margin-bottom: 0;">
              <label for="featuresInput">ميزات إضافية (مفصولة بفاصلة)</label>
              <input id="featuresInput" type="text" class="mono" placeholder="pos,inventory" />
            </div>
            <div class="field" style="margin-bottom: 0;">
              <label for="maxBranchesInput">أقصى عدد فروع</label>
              <input id="maxBranchesInput" type="number" min="0" placeholder="غير محدود" />
            </div>
            <div class="field" style="margin-bottom: 0;">
              <label for="maxDevicesInput">أقصى عدد أجهزة</label>
              <input id="maxDevicesInput" type="number" min="0" placeholder="غير محدود" />
            </div>
          </div>
        </details>

        <button type="submit" id="generateBtn" class="btn btn-primary" style="width: 100%; padding: 12px;">
          توليد ونسخ كود التفعيل
        </button>
      </form>

      <div id="resultBox" class="result-box hidden">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; flex-wrap: wrap;">
          <strong style="font-size: 13.5px; color: #065f46;">كود التفعيل الموقّع (جاهز للصق في برنامج العميل)</strong>
          <button type="button" id="copyCodeBtn" class="btn btn-secondary" style="padding: 6px 14px; font-size: 12.5px;">نسخ الكود</button>
        </div>
        <textarea id="codeOutput" class="code-output" readonly></textarea>
        <div id="resultMeta" class="hint" style="margin-top: 8px; color: #334155;"></div>
      </div>
    </div>

    <div class="footer-note">
      Z-Systems Offline Portable Activation Keygen • PBKDF2-HMAC-SHA512 + ChaCha20 + Ed25519
    </div>
  </div>

  <script>
  (() => {
    'use strict';
    const KEY_ENVELOPE = ${envelopeJson};
    const IDLE_LOCK_MS = 5 * 60 * 1000;
    ${cryptoSource}

    let unlockedSeed = null;
    let lockDeadline = 0;
    let timerId = null;
    let durationMode = '0';

    const $ = (id) => document.getElementById(id);

    function showAlert(id, kind, text) {
      const box = $(id);
      if (!box) return;
      if (!text) {
        box.className = 'alert';
        box.textContent = '';
        return;
      }
      box.className = 'alert show ' + kind;
      box.textContent = text;
    }

    function wipeSeed() {
      if (unlockedSeed && typeof unlockedSeed.fill === 'function') {
        unlockedSeed.fill(0);
      }
      unlockedSeed = null;
      lockDeadline = 0;
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
    }

    function lockNow(reasonText) {
      wipeSeed();
      if ($('unlockPassword')) $('unlockPassword').value = '';
      if ($('codeOutput')) $('codeOutput').value = '';
      if ($('resultBox')) $('resultBox').classList.add('hidden');
      if ($('unlockedView')) $('unlockedView').classList.add('hidden');
      if ($('lockedView')) $('lockedView').classList.remove('hidden');
      showAlert('issueAlert', '', '');
      if (reasonText) showAlert('lockAlert', 'info', reasonText);
    }

    function bumpActivity() {
      if (!unlockedSeed) return;
      lockDeadline = Date.now() + IDLE_LOCK_MS;
    }

    function startLockTimer() {
      bumpActivity();
      if (timerId) clearInterval(timerId);
      timerId = setInterval(() => {
        if (!unlockedSeed) return;
        const leftMs = lockDeadline - Date.now();
        if (leftMs <= 0) {
          lockNow('تم قفل المولد ومسح المفتاح من الذاكرة تلقائياً بعد 5 دقائق من الخمول.');
          return;
        }
        const totalSec = Math.ceil(leftMs / 1000);
        const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const ss = String(totalSec % 60).padStart(2, '0');
        const pill = $('lockTimerPill');
        if (pill) pill.textContent = 'قفل تلقائي خلال ' + mm + ':' + ss;
      }, 1000);
    }

    async function copyToClipboard(text) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {}
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }

    function computeExpiresAt() {
      if (durationMode === '0') return null;
      if (durationMode === 'custom') {
        const v = ($('expiresAtInput').value || '').trim();
        return v || null;
      }
      const days = Number.parseInt(durationMode, 10);
      if (!Number.isFinite(days) || days <= 0) return null;
      const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
      return d.toISOString().slice(0, 10);
    }

    function updateRequestCodePreview() {
      const raw = ($('reqCodeInput').value || '').trim();
      const status = $('reqCodeStatus');
      if (!raw) {
        status.style.color = '#64748b';
        status.textContent = 'انسخ رمز الجهاز من شاشة التفعيل عند العميل والصقه هنا.';
        return;
      }
      const decoded = ZSPortableCrypto.decodeDeviceRequestCode(raw);
      if (!decoded) {
        status.style.color = '#b91c1c';
        status.textContent = 'رمز الجهاز غير مكتمل أو به خطأ إملائي — تأكد من نسخه بالكامل بدءاً من ZSR1-.';
        return;
      }
      const names = [];
      if (decoded.componentHashes.machineGuid) names.push('ويندوز');
      if (decoded.componentHashes.boardBios) names.push('اللوحة الأم');
      if (decoded.componentHashes.disk) names.push('القرص الثابت');
      status.style.color = '#065f46';
      status.textContent = 'رمز جهاز سليم — ' + decoded.presentCount + ' من 3 مكونات عتادية (' + names.join(' + ') + ').';
    }

    if (typeof document !== 'undefined') {
      $('unlockForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const pwd = $('unlockPassword').value;
        const btn = $('unlockBtn');
        showAlert('lockAlert', '', '');
        btn.disabled = true;
        btn.textContent = 'جاري فك تشفير المفتاح...';
        await new Promise((r) => setTimeout(r, 25));
        try {
          const res = await ZSPortableCrypto.decryptSeedEnvelope(KEY_ENVELOPE, pwd);
          unlockedSeed = res.seed;
          $('unlockPassword').value = '';
          $('lockedView').classList.add('hidden');
          $('unlockedView').classList.remove('hidden');
          startLockTimer();
          $('reqCodeInput').focus();
        } catch (err) {
          showAlert('lockAlert', 'error', (err && err.message) || 'تعذر فتح المولد.');
        } finally {
          btn.disabled = false;
          btn.textContent = 'فتح المولد';
        }
      });

      $('lockNowBtn').addEventListener('click', () => {
        lockNow('تم قفل المولد ومسح المفتاح الخاص من الذاكرة بنجاح.');
      });

      $('reqCodeInput').addEventListener('input', () => {
        bumpActivity();
        updateRequestCodePreview();
      });

      $('durationPresets').addEventListener('click', (e) => {
        const target = e.target;
        if (!target || !target.dataset || !target.dataset.days) return;
        bumpActivity();
        durationMode = target.dataset.days;
        for (const btn of $('durationPresets').querySelectorAll('.preset-btn')) {
          btn.classList.toggle('active', btn === target);
        }
        $('expiresAtInput').classList.toggle('hidden', durationMode !== 'custom');
      });

      $('issueForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        bumpActivity();
        showAlert('issueAlert', '', '');
        if (!unlockedSeed) {
          lockNow('انتهت الجلسة. أدخل كلمة السر مجدداً.');
          return;
        }
        try {
          const expiresAt = computeExpiresAt();
          const { activationCode, payload } = ZSPortableCrypto.signPortableLicense(unlockedSeed, {
            requestCode: $('reqCodeInput').value.trim(),
            customerName: $('customerNameInput').value.trim(),
            expiresAt,
            plan: $('planInput').value.trim(),
            features: $('featuresInput').value.trim(),
            maxBranches: $('maxBranchesInput').value.trim(),
            maxDevices: $('maxDevicesInput').value.trim(),
          });
          $('codeOutput').value = activationCode;
          $('resultBox').classList.remove('hidden');
          const expLabel = payload.expiresAt ? ('ينتهي في ' + payload.expiresAt.slice(0, 10)) : 'ترخيص دائم (بدون انتهاء)';
          $('resultMeta').textContent = 'العميل: ' + payload.customerName + ' • ' + expLabel + ' • معرف الجهاز: ' + payload.machineId;
          const copied = await copyToClipboard(activationCode);
          showAlert(
            'issueAlert',
            'success',
            copied
              ? 'تم توليد كود التفعيل ونسخه تلقائياً للحافظة — الصقه الآن في شاشة العميل.'
              : 'تم توليد كود التفعيل بنجاح — اضغط زر «نسخ الكود» أدناه.',
          );
        } catch (err) {
          showAlert('issueAlert', 'error', (err && err.message) || 'تعذر توليد كود التفعيل.');
        }
      });

      $('copyCodeBtn').addEventListener('click', async () => {
        bumpActivity();
        const code = $('codeOutput').value.trim();
        if (!code) return;
        const ok = await copyToClipboard(code);
        $('copyCodeBtn').textContent = ok ? 'تم النسخ' : 'حدد وانسخ يدوياً';
        setTimeout(() => {
          $('copyCodeBtn').textContent = 'نسخ الكود';
        }, 1800);
      });

      window.addEventListener('beforeunload', wipeSeed);
      window.addEventListener('pagehide', wipeSeed);
    }

    // Expose headless API exclusively for automated sandbox parity tests when no DOM exists.
    if (typeof globalThis !== 'undefined' && typeof document === 'undefined') {
      globalThis.__ZS_PORTABLE_KEYGEN_TEST__ = {
        envelope: KEY_ENVELOPE,
        unlock: async (passphrase) => {
          const res = await ZSPortableCrypto.decryptSeedEnvelope(KEY_ENVELOPE, passphrase);
          unlockedSeed = res.seed;
          return true;
        },
        lock: () => wipeSeed(),
        sign: (opts) => {
          if (!unlockedSeed) throw new Error('المولد مقفول.');
          return ZSPortableCrypto.signPortableLicense(unlockedSeed, opts);
        },
      };
    }
  })();
  </script>
</body>
</html>
`;
}

export async function buildPortableKeygenHtml({ privateKey, passphrase, iterations = PORTABLE_PBKDF2_ITERATIONS }) {
  const { envelope, publicPem, publicKeyObj } = encryptSeedForPortableHtml(privateKey, passphrase, { iterations });
  const html = renderPortableKeygenHtml(envelope);

  // Built-in cryptographic self-test inside a strict sandbox with ZERO Node/WebCrypto globals
  // so we never write a file unless offline signing verifies against Node's native Ed25519 verifier.
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!scriptMatch) throw new Error('فشل التحقق الذاتي: لم يتم العثور على الكود المدمج.');
  const sandbox = {
    Uint8Array,
    Uint32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    BigInt,
    Map,
    Math,
    Date,
    JSON,
    String,
    Number,
    Array,
    Error,
    TextEncoder,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    globalThis: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptMatch[1], sandbox);
  const api = sandbox.globalThis.__ZS_PORTABLE_KEYGEN_TEST__;
  if (!api) throw new Error('فشل التحقق الذاتي لواجهة الاختبار.');

  await api.unlock(passphrase);
  const { activationCode } = api.sign({
    machineId: 'SELF-TEST-0000-1111-2222-3333',
    customerName: 'اختبار ذاتي',
    expiresAt: null,
  });
  api.lock();
  const [payloadB64, sigB64] = activationCode.split('.');
  const verified = cryptoVerify(null, Buffer.from(payloadB64, 'utf8'), publicKeyObj, Buffer.from(sigB64, 'base64url'));
  if (!verified) {
    throw new Error('فشل التحقق التشفيري الذاتي لتوقيع Ed25519 قبل الحفظ.');
  }

  return { html, envelope, publicPem };
}

export async function writePortableKeygenHtmlFile({
  keyPath,
  keyPassphrase = '',
  htmlPassphrase,
  outPath,
  repoRoot = REPO_ROOT,
  iterations = PORTABLE_PBKDF2_ITERATIONS,
}) {
  const safeOutPath = assertPathOutsideRepo(outPath, repoRoot);
  const decrypted = decryptKeystoreFile(keyPath, keyPassphrase);
  const { html, envelope, publicPem } = await buildPortableKeygenHtml({
    privateKey: decrypted.privateKey,
    passphrase: htmlPassphrase,
    iterations,
  });

  mkdirSync(path.dirname(safeOutPath), { recursive: true });
  const tmpPath = `${safeOutPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, html, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, safeOutPath);

  const repoPub = readEmbeddedRepoPublicKey();
  const repoFp = repoPub ? computePublicKeyFingerprint(repoPub) : null;
  return {
    outPath: safeOutPath,
    keyPath: decrypted.keyPath,
    publicKeyFingerprint: envelope.publicKeyFingerprint,
    matchesRepoPublicKey: Boolean(repoFp && repoFp === envelope.publicKeyFingerprint),
    publicPem,
  };
}

function detectDefaultKeyPath() {
  const candidates =
    process.platform === 'win32'
      ? [
          'D:\\zs-secrets\\activation-private.pem',
          'D:\\zs-secrets\\activation-private.enc.zskey',
          'C:\\zs-secrets\\activation-private.enc.zskey',
          'C:\\zs-secrets\\activation-private.pem',
        ]
      : [path.join(process.env.HOME || '', '.zs-secrets', 'activation-private.enc.zskey')];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return candidates[0];
}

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
        stdout.write('\n');
        process.exit(1);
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
  let keyArg = '';
  let outArg = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--key' && args[i + 1]) {
      keyArg = args[i + 1];
      i += 1;
    } else if (args[i] === '--out' && args[i + 1]) {
      outArg = args[i + 1];
      i += 1;
    }
  }

  console.log('\n=== Z-Systems Portable Encrypted HTML Keygen Builder ===\n');
  const defaultKey = keyArg || detectDefaultKeyPath();
  const enteredKey = keyArg || (await askText(`Private key path [${defaultKey}]: `));
  const resolvedKeyPath = path.resolve(enteredKey || defaultKey);

  if (!existsSync(resolvedKeyPath)) {
    console.error(`\n[ERROR] Private key file not found: ${resolvedKeyPath}`);
    process.exit(1);
  }

  let keyPassphrase = '';
  if (resolvedKeyPath.endsWith('.zskey')) {
    keyPassphrase = await askHiddenPassword('Existing keystore (.zskey) passphrase: ');
  }

  // Validate private key BEFORE asking for the new HTML password.
  decryptKeystoreFile(resolvedKeyPath, keyPassphrase);

  const defaultOut = outArg || path.join(path.dirname(resolvedKeyPath), 'Z-Systems-Keygen.html');
  const enteredOut = outArg || (await askText(`Output HTML file path [${defaultOut}]: `));
  const resolvedOutPath = path.resolve(enteredOut || defaultOut);
  assertPathOutsideRepo(resolvedOutPath, REPO_ROOT);

  const htmlPass1 = await askHiddenPassword('New password to unlock HTML keygen (min 8 chars): ');
  if (htmlPass1.length < 8) {
    console.error('\n[ERROR] Password must be at least 8 characters.');
    process.exit(1);
  }
  const htmlPass2 = await askHiddenPassword('Confirm password (type it again and press Enter): ');
  if (htmlPass1 !== htmlPass2) {
    console.error('\n[ERROR] Passwords do not match.');
    process.exit(1);
  }

  console.log(`\nEncrypting (PBKDF2-HMAC-SHA512 x ${PORTABLE_PBKDF2_ITERATIONS.toLocaleString('en-US')} + ChaCha20) and running Ed25519 self-test...`);
  const result = await writePortableKeygenHtmlFile({
    keyPath: resolvedKeyPath,
    keyPassphrase,
    htmlPassphrase: htmlPass1,
    outPath: resolvedOutPath,
  });

  console.log('\n[SUCCESS] Portable Encrypted HTML Keygen created:');
  console.log(`  Output file: ${result.outPath}`);
  console.log(`  Public key fingerprint: ${result.publicKeyFingerprint}`);
  console.log(
    `  Matches repo embedded public key: ${result.matchesRepoPublicKey ? 'YES (100% MATCH)' : 'WARNING: MISMATCH'}`,
  );
  console.log('\nCopy this HTML file to your USB flash drive and double-click it in Chrome/Edge at customer sites.\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(`\n[خطأ] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
