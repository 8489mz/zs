/**
 * Zero-dependency browser & Node pure-JS cryptographic runtime embedded inside
 * the portable single-file `Z-Systems-Keygen.html` generator.
 *
 * Designed specifically to work 100% offline from `file://` on ANY Windows/mobile
 * browser without relying on `window.crypto.subtle` or `isSecureContext`:
 * - FIPS 180-4 SHA-256 & SHA-512 (32-bit Int32Array for high speed)
 * - RFC 2104 HMAC-SHA512 & RFC 2898 PBKDF2-HMAC-SHA512 (uses native WebCrypto
 *   PBKDF2 when available for ~40ms unlock, with automatic pure-JS fallback)
 * - RFC 8439 ChaCha20 + HMAC-SHA512 (Encrypt-then-MAC, constant-time verify)
 * - RFC 8032 Ed25519 key derivation & signing (ES2020 BigInt)
 * - Exact ZSR1 Base32 + CRC16-CCITT decoder matching `crypto-keystore.mjs`
 */

export const PORTABLE_ENVELOPE_FORMAT = 'zs-portable-keygen-v1';
export const PORTABLE_PBKDF2_ITERATIONS = 120_000;

/**
 * Returns the self-contained browser runtime source code as a string so it can
 * be embedded directly inside `Z-Systems-Keygen.html` AND executed in isolated
 * VM tests to guarantee 100% offline parity with Node & Electron.
 */
export function getPortableCryptoBrowserSource() {
  return `
const ZSPortableCrypto = (() => {
  'use strict';

  const ENVELOPE_DOMAIN = 'ZS-PORTABLE-KEYGEN-V1';
  const REQUEST_CODE_PREFIX = 'ZSR1';
  const REQUEST_CODE_VERSION = 1;
  const BASE32_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const BASE32_LOOKUP = new Map();
  for (let i = 0; i < BASE32_ALPHABET.length; i += 1) BASE32_LOOKUP.set(BASE32_ALPHABET[i], i);

  function utf8ToBytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(String(str));
    }
    const encoded = unescape(encodeURIComponent(String(str)));
    const out = new Uint8Array(encoded.length);
    for (let i = 0; i < encoded.length; i += 1) out[i] = encoded.charCodeAt(i);
    return out;
  }

  function bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    if (typeof btoa === 'function') return btoa(bin);
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      const n = (a << 16) | (b << 8) | c;
      out += chars[(n >>> 18) & 63];
      out += chars[(n >>> 12) & 63];
      out += i + 1 < bytes.length ? chars[(n >>> 6) & 63] : '=';
      out += i + 2 < bytes.length ? chars[n & 63] : '=';
    }
    return out;
  }

  function bytesToBase64Url(bytes) {
    return bytesToBase64(bytes).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, '');
  }

  function base64ToBytes(b64) {
    const clean = String(b64 || '').replace(/-/g, '+').replace(/_/g, '/').replace(/\\s+/g, '');
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const lookup = new Uint8Array(128);
    for (let i = 0; i < chars.length; i += 1) lookup[chars.charCodeAt(i)] = i;
    const out = [];
    for (let i = 0; i < padded.length; i += 4) {
      const c0 = lookup[padded.charCodeAt(i)];
      const c1 = lookup[padded.charCodeAt(i + 1)];
      const c2 = padded[i + 2] === '=' ? 0 : lookup[padded.charCodeAt(i + 2)];
      const c3 = padded[i + 3] === '=' ? 0 : lookup[padded.charCodeAt(i + 3)];
      const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      out.push((n >>> 16) & 0xff);
      if (padded[i + 2] !== '=') out.push((n >>> 8) & 0xff);
      if (padded[i + 3] !== '=') out.push(n & 0xff);
    }
    return new Uint8Array(out);
  }

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function concatBytes(...arrays) {
    let total = 0;
    for (const a of arrays) total += a.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      out.set(a, offset);
      offset += a.length;
    }
    return out;
  }

  function constantTimeEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  // ── FIPS 180-4 SHA-256 ─────────────────────────────────────────────────────
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256(input) {
    const msg = input instanceof Uint8Array ? input : utf8ToBytes(input);
    const bitLen = msg.length * 8;
    const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(msg);
    buf[msg.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i += 1) {
        const x = w[i - 15];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const y = w[i - 2];
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i += 1) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    const out = new Uint8Array(32);
    const ov = new DataView(out.buffer);
    ov.setUint32(0, h0, false); ov.setUint32(4, h1, false); ov.setUint32(8, h2, false); ov.setUint32(12, h3, false);
    ov.setUint32(16, h4, false); ov.setUint32(20, h5, false); ov.setUint32(24, h6, false); ov.setUint32(28, h7, false);
    return out;
  }

  // ── FIPS 180-4 SHA-512 (32-bit hi/lo pairs) ────────────────────────────────
  const SHA512_KH = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    0xca273ece, 0xd186b8c7, 0xeada7dd6, 0xf57d4f7f, 0x06f067aa, 0x0a637dc5, 0x113f9804, 0x1b710b35,
    0x28db77f5, 0x32caab7b, 0x3c9ebe0a, 0x431d67c4, 0x4cc5d4be, 0x597f299c, 0x5fcb6fab, 0x6c44198c,
  ]);
  const SHA512_KL = new Int32Array([
    0xd728ae22, 0x23ef65cd, 0xec4d3b2f, 0x8189dbbc, 0xf348b538, 0xb605d019, 0xaf194f9b, 0xda6d8118,
    0xa3030242, 0x45706fbe, 0x4ee4b28c, 0xd5ffb4e2, 0xf27b896f, 0x3b1696b1, 0x25c71235, 0xcf692694,
    0x9ef14ad2, 0x384f25e3, 0x8b8cd5b5, 0x77ac9c65, 0x592b0275, 0x6ea6e483, 0xbd41fbd4, 0x831153b5,
    0xee66dfab, 0x2db43210, 0x98fb213f, 0xbeef0ee4, 0x3da88fc2, 0x930aa725, 0xe003826f, 0x0a0e6e70,
    0x46d22ffc, 0x5c26c926, 0x5ac42aed, 0x9d95b3df, 0x8baf63de, 0x3c77b2a8, 0x47edaee6, 0x1482353b,
    0x4cf10364, 0xbc423001, 0xd0f89791, 0x0654be30, 0xd6ef5218, 0x5565a910, 0x5771202a, 0x32bbd1b8,
    0xb8d2d0c8, 0x5141ab53, 0xdf8eeb99, 0xe19b48a8, 0xc5c95a63, 0xe3418acb, 0x7763e373, 0xd6b2b8a3,
    0x5defb2fc, 0x43172f60, 0xa1f0ab72, 0x1a6439ec, 0x23631e28, 0xde82bde9, 0xb2c67915, 0xe372532b,
    0xea26619c, 0x21c0c207, 0xcde0eb1e, 0xee6ed178, 0x72176fba, 0xa2c898a6, 0xbef90dae, 0x131c471b,
    0x23047d84, 0x40c72493, 0x15c9bebc, 0x9c100d4c, 0xcb3e42b6, 0xfc657e2a, 0x3ad6faec, 0x4a475817,
  ]);
  const SHA512_WH = new Int32Array(80);
  const SHA512_WL = new Int32Array(80);

  function sha512(input) {
    const msg = input instanceof Uint8Array ? input : utf8ToBytes(input);
    const bitLen = msg.length * 8;
    const paddedLen = Math.ceil((msg.length + 17) / 128) * 128;
    const buf = new Uint8Array(paddedLen);
    buf.set(msg);
    buf[msg.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let H0h = 0x6a09e667 | 0, H0l = 0xf3bcc908 | 0;
    let H1h = 0xbb67ae85 | 0, H1l = 0x84caa73b | 0;
    let H2h = 0x3c6ef372 | 0, H2l = 0xfe94f82b | 0;
    let H3h = 0xa54ff53a | 0, H3l = 0x5f1d36f1 | 0;
    let H4h = 0x510e527f | 0, H4l = 0xade682d1 | 0;
    let H5h = 0x9b05688c | 0, H5l = 0x2b3e6c1f | 0;
    let H6h = 0x1f83d9ab | 0, H6l = 0xfb41bd6b | 0;
    let H7h = 0x5be0cd19 | 0, H7l = 0x137e2179 | 0;

    for (let off = 0; off < paddedLen; off += 128) {
      for (let i = 0; i < 16; i += 1) {
        SHA512_WH[i] = view.getInt32(off + i * 8, false);
        SHA512_WL[i] = view.getInt32(off + i * 8 + 4, false);
      }
      for (let i = 16; i < 80; i += 1) {
        const xh = SHA512_WH[i - 15], xl = SHA512_WL[i - 15];
        const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
        const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
        const yh = SHA512_WH[i - 2], yl = SHA512_WL[i - 2];
        const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
        const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
        const l1 = (SHA512_WL[i - 16] >>> 0) + (s0l >>> 0);
        const h1 = (SHA512_WH[i - 16] + s0h + (l1 > 0xffffffff ? 1 : 0)) | 0;
        const l2 = (l1 >>> 0) + (SHA512_WL[i - 7] >>> 0);
        const h2 = (h1 + SHA512_WH[i - 7] + (l2 > 0xffffffff ? 1 : 0)) | 0;
        const l3 = (l2 >>> 0) + (s1l >>> 0);
        SHA512_WH[i] = (h2 + s1h + (l3 > 0xffffffff ? 1 : 0)) | 0;
        SHA512_WL[i] = l3 | 0;
      }

      let ah = H0h, al = H0l, bh = H1h, bl = H1l, ch = H2h, cl = H2l, dh = H3h, dl = H3l;
      let eh = H4h, el = H4l, fh = H5h, fl = H5l, gh = H6h, gl = H6l, hh = H7h, hl = H7l;

      for (let i = 0; i < 80; i += 1) {
        const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
        const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
        const chh = (eh & fh) ^ (~eh & gh);
        const chl = (el & fl) ^ (~el & gl);

        let tl = (hl >>> 0) + (S1l >>> 0);
        let th = (hh + S1h + (tl > 0xffffffff ? 1 : 0)) | 0;
        tl = (tl >>> 0) + (chl >>> 0);
        th = (th + chh + (tl > 0xffffffff ? 1 : 0)) | 0;
        tl = (tl >>> 0) + (SHA512_KL[i] >>> 0);
        th = (th + SHA512_KH[i] + (tl > 0xffffffff ? 1 : 0)) | 0;
        tl = (tl >>> 0) + (SHA512_WL[i] >>> 0);
        const t1h = (th + SHA512_WH[i] + (tl > 0xffffffff ? 1 : 0)) | 0;
        const t1l = tl | 0;

        const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
        const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
        const majh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
        const majl = (al & bl) ^ (al & cl) ^ (bl & cl);
        const t2l = (S0l >>> 0) + (majl >>> 0);
        const t2h = (S0h + majh + (t2l > 0xffffffff ? 1 : 0)) | 0;

        hh = gh; hl = gl;
        gh = fh; gl = fl;
        fh = eh; fl = el;
        const newEl = (dl >>> 0) + (t1l >>> 0);
        eh = (dh + t1h + (newEl > 0xffffffff ? 1 : 0)) | 0;
        el = newEl | 0;
        dh = ch; dl = cl;
        ch = bh; cl = bl;
        bh = ah; bl = al;
        const newAl = (t1l >>> 0) + (t2l >>> 0);
        ah = (t1h + t2h + (newAl > 0xffffffff ? 1 : 0)) | 0;
        al = newAl | 0;
      }

      let s;
      s = (H0l >>> 0) + (al >>> 0); H0h = (H0h + ah + (s > 0xffffffff ? 1 : 0)) | 0; H0l = s | 0;
      s = (H1l >>> 0) + (bl >>> 0); H1h = (H1h + bh + (s > 0xffffffff ? 1 : 0)) | 0; H1l = s | 0;
      s = (H2l >>> 0) + (cl >>> 0); H2h = (H2h + ch + (s > 0xffffffff ? 1 : 0)) | 0; H2l = s | 0;
      s = (H3l >>> 0) + (dl >>> 0); H3h = (H3h + dh + (s > 0xffffffff ? 1 : 0)) | 0; H3l = s | 0;
      s = (H4l >>> 0) + (el >>> 0); H4h = (H4h + eh + (s > 0xffffffff ? 1 : 0)) | 0; H4l = s | 0;
      s = (H5l >>> 0) + (fl >>> 0); H5h = (H5h + fh + (s > 0xffffffff ? 1 : 0)) | 0; H5l = s | 0;
      s = (H6l >>> 0) + (gl >>> 0); H6h = (H6h + gh + (s > 0xffffffff ? 1 : 0)) | 0; H6l = s | 0;
      s = (H7l >>> 0) + (hl >>> 0); H7h = (H7h + hh + (s > 0xffffffff ? 1 : 0)) | 0; H7l = s | 0;
    }

    const out = new Uint8Array(64);
    const ov = new DataView(out.buffer);
    ov.setInt32(0, H0h, false); ov.setInt32(4, H0l, false);
    ov.setInt32(8, H1h, false); ov.setInt32(12, H1l, false);
    ov.setInt32(16, H2h, false); ov.setInt32(20, H2l, false);
    ov.setInt32(24, H3h, false); ov.setInt32(28, H3l, false);
    ov.setInt32(32, H4h, false); ov.setInt32(36, H4l, false);
    ov.setInt32(40, H5h, false); ov.setInt32(44, H5l, false);
    ov.setInt32(48, H6h, false); ov.setInt32(52, H6l, false);
    ov.setInt32(56, H7h, false); ov.setInt32(60, H7l, false);
    return out;
  }

  function hmacSha512(keyBytes, dataBytes) {
    let k = keyBytes instanceof Uint8Array ? keyBytes : utf8ToBytes(keyBytes);
    if (k.length > 128) k = sha512(k);
    const ipad = new Uint8Array(128 + dataBytes.length);
    const opad = new Uint8Array(128 + 64);
    for (let i = 0; i < 128; i += 1) {
      const kb = i < k.length ? k[i] : 0;
      ipad[i] = kb ^ 0x36;
      opad[i] = kb ^ 0x5c;
    }
    ipad.set(dataBytes, 128);
    opad.set(sha512(ipad), 128);
    return sha512(opad);
  }

  async function pbkdf2HmacSha512(passphrase, salt, iterations, keyLen = 64) {
    const pwdBytes = utf8ToBytes(passphrase);
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.crypto &&
      globalThis.crypto.subtle &&
      typeof globalThis.crypto.subtle.importKey === 'function' &&
      typeof globalThis.crypto.subtle.deriveBits === 'function'
    ) {
      try {
        const baseKey = await globalThis.crypto.subtle.importKey('raw', pwdBytes, 'PBKDF2', false, ['deriveBits']);
        const bits = await globalThis.crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-512', salt, iterations },
          baseKey,
          keyLen * 8,
        );
        return new Uint8Array(bits);
      } catch {
        // Fall back to pure-JS PBKDF2 below (e.g. file:// insecure context).
      }
    }

    const blockCount = Math.ceil(keyLen / 64);
    const out = new Uint8Array(blockCount * 64);
    let k = pwdBytes.length > 128 ? sha512(pwdBytes) : pwdBytes;
    const ipadBase = new Uint8Array(128);
    const opadBase = new Uint8Array(128);
    for (let i = 0; i < 128; i += 1) {
      const kb = i < k.length ? k[i] : 0;
      ipadBase[i] = kb ^ 0x36;
      opadBase[i] = kb ^ 0x5c;
    }
    const innerBuf = new Uint8Array(128 + 64);
    innerBuf.set(ipadBase, 0);
    const outerBuf = new Uint8Array(128 + 64);
    outerBuf.set(opadBase, 0);

    for (let blockIdx = 1; blockIdx <= blockCount; blockIdx += 1) {
      const initMsg = new Uint8Array(salt.length + 4);
      initMsg.set(salt, 0);
      initMsg[salt.length] = (blockIdx >>> 24) & 0xff;
      initMsg[salt.length + 1] = (blockIdx >>> 16) & 0xff;
      initMsg[salt.length + 2] = (blockIdx >>> 8) & 0xff;
      initMsg[salt.length + 3] = blockIdx & 0xff;

      let u = hmacSha512(k, initMsg);
      const t = new Uint8Array(u);
      for (let iter = 1; iter < iterations; iter += 1) {
        innerBuf.set(u, 128);
        outerBuf.set(sha512(innerBuf), 128);
        u = sha512(outerBuf);
        for (let j = 0; j < 64; j += 1) t[j] ^= u[j];
      }
      out.set(t, (blockIdx - 1) * 64);
    }
    return out.subarray(0, keyLen);
  }

  // ── RFC 8439 ChaCha20 ──────────────────────────────────────────────────────
  function rotl32(v, c) {
    return ((v << c) | (v >>> (32 - c))) >>> 0;
  }

  function qr(s, a, b, c, d) {
    s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
    s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
    s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
    s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
  }

  function chacha20Xor(key32, nonce12, counterStart, input) {
    const kv = new DataView(key32.buffer, key32.byteOffset, 32);
    const nv = new DataView(nonce12.buffer, nonce12.byteOffset, 12);
    const init = new Uint32Array([
      0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
      kv.getUint32(0, true), kv.getUint32(4, true), kv.getUint32(8, true), kv.getUint32(12, true),
      kv.getUint32(16, true), kv.getUint32(20, true), kv.getUint32(24, true), kv.getUint32(28, true),
      counterStart >>> 0,
      nv.getUint32(0, true), nv.getUint32(4, true), nv.getUint32(8, true),
    ]);
    const out = new Uint8Array(input.length);
    const block = new Uint8Array(64);
    const bv = new DataView(block.buffer);
    const work = new Uint32Array(16);

    for (let pos = 0; pos < input.length; pos += 64) {
      work.set(init);
      for (let r = 0; r < 10; r += 1) {
        qr(work, 0, 4, 8, 12); qr(work, 1, 5, 9, 13); qr(work, 2, 6, 10, 14); qr(work, 3, 7, 11, 15);
        qr(work, 0, 5, 10, 15); qr(work, 1, 6, 11, 12); qr(work, 2, 7, 8, 13); qr(work, 3, 4, 9, 14);
      }
      for (let i = 0; i < 16; i += 1) {
        bv.setUint32(i * 4, (work[i] + init[i]) >>> 0, true);
      }
      init[12] = (init[12] + 1) >>> 0;
      const take = Math.min(64, input.length - pos);
      for (let i = 0; i < take; i += 1) out[pos + i] = input[pos + i] ^ block[i];
    }
    return out;
  }

  // ── RFC 8032 Ed25519 (ES2020 BigInt) ───────────────────────────────────────
  const ED_P = (1n << 255n) - 19n;
  const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;
  const ED_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
  const ED_2D = (2n * ED_D) % ED_P;
  const ED_BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
  const ED_BY = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;
  const ED_BASE = [ED_BX, ED_BY, 1n, (ED_BX * ED_BY) % ED_P];
  const ED_ZERO = [0n, 1n, 1n, 0n];

  function modP(a) {
    const r = a % ED_P;
    return r >= 0n ? r : r + ED_P;
  }

  function modL(a) {
    const r = a % ED_L;
    return r >= 0n ? r : r + ED_L;
  }

  function modPow(base, exp, m) {
    let result = 1n;
    let b = ((base % m) + m) % m;
    let e = exp;
    while (e > 0n) {
      if ((e & 1n) === 1n) result = (result * b) % m;
      b = (b * b) % m;
      e >>= 1n;
    }
    return result;
  }

  function pointAdd(P, Q) {
    const [X1, Y1, Z1, T1] = P;
    const [X2, Y2, Z2, T2] = Q;
    const A = modP((Y1 - X1) * (Y2 - X2));
    const B = modP((Y1 + X1) * (Y2 + X2));
    const C = modP(T1 * ED_2D * T2);
    const D = modP(2n * Z1 * Z2);
    const E = modP(B - A);
    const F = modP(D - C);
    const G = modP(D + C);
    const H = modP(B + A);
    return [modP(E * F), modP(G * H), modP(F * G), modP(E * H)];
  }

  function scalarMult(P, s) {
    let Q = ED_ZERO;
    let R = P;
    let k = s;
    while (k > 0n) {
      if ((k & 1n) === 1n) Q = pointAdd(Q, R);
      R = pointAdd(R, R);
      k >>= 1n;
    }
    return Q;
  }

  function leBytesToBigInt(bytes) {
    let result = 0n;
    for (let i = bytes.length - 1; i >= 0; i -= 1) {
      result = (result << 8n) | BigInt(bytes[i]);
    }
    return result;
  }

  function bigIntToLe32(n) {
    const out = new Uint8Array(32);
    let v = n;
    for (let i = 0; i < 32; i += 1) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  }

  function encodePoint(P) {
    const [X, Y, Z] = P;
    const zi = modPow(Z, ED_P - 2n, ED_P);
    const x = modP(X * zi);
    const y = modP(Y * zi);
    const out = bigIntToLe32(y);
    out[31] |= Number(x & 1n) << 7;
    return out;
  }

  function ed25519ExpandSeed(seed32) {
    const h = sha512(seed32);
    const scalarBytes = new Uint8Array(h.subarray(0, 32));
    scalarBytes[0] &= 248;
    scalarBytes[31] &= 127;
    scalarBytes[31] |= 64;
    const scalar = leBytesToBigInt(scalarBytes);
    const prefix = new Uint8Array(h.subarray(32, 64));
    const publicKey = encodePoint(scalarMult(ED_BASE, scalar));
    return { scalar, prefix, publicKey };
  }

  function ed25519Sign(messageBytes, seed32) {
    const { scalar, prefix, publicKey } = ed25519ExpandSeed(seed32);
    const r = modL(leBytesToBigInt(sha512(concatBytes(prefix, messageBytes))));
    const R = encodePoint(scalarMult(ED_BASE, r));
    const k = modL(leBytesToBigInt(sha512(concatBytes(R, publicKey, messageBytes))));
    const S = modL(r + k * scalar);
    return concatBytes(R, bigIntToLe32(S));
  }

  // ── Envelope Decryption (PBKDF2-HMAC-SHA512 + ChaCha20 + HMAC-SHA512) ─────
  async function decryptSeedEnvelope(envelope, passphrase) {
    if (!envelope || envelope.format !== '${PORTABLE_ENVELOPE_FORMAT}') {
      throw new Error('صيغة حاوية المفتاح المشفر غير مدعومة.');
    }
    const pwd = String(passphrase || '');
    if (!pwd) throw new Error('أدخل كلمة سر فك القفل.');
    const salt = base64ToBytes(envelope.salt);
    const nonce = base64ToBytes(envelope.nonce);
    const ciphertext = base64ToBytes(envelope.ciphertext);
    const expectedTag = base64ToBytes(envelope.tag);
    const iterations = Number(envelope.iterations) || ${PORTABLE_PBKDF2_ITERATIONS};

    const keyMaterial = await pbkdf2HmacSha512(pwd, salt, iterations, 64);
    const encKey = keyMaterial.subarray(0, 32);
    const macKey = keyMaterial.subarray(32, 64);
    const macInput = concatBytes(utf8ToBytes(ENVELOPE_DOMAIN), salt, nonce, ciphertext);
    const actualTag = hmacSha512(macKey, macInput);

    if (!constantTimeEqual(actualTag, expectedTag)) {
      keyMaterial.fill(0);
      throw new Error('كلمة السر غير صحيحة.');
    }

    const seed = chacha20Xor(encKey, nonce, 1, ciphertext);
    keyMaterial.fill(0);
    if (seed.length !== 32) {
      seed.fill(0);
      throw new Error('حجم المفتاح الخاص غير صالح.');
    }
    const { publicKey } = ed25519ExpandSeed(seed);
    const expectedPub = base64ToBytes(envelope.publicKeyRaw);
    if (!constantTimeEqual(publicKey, expectedPub)) {
      seed.fill(0);
      throw new Error('فشل التحقق من تطابق المفتاح العام بعد فك التشفير.');
    }
    return { seed, publicKey };
  }

  // ── ZSR1 Device Request Code Decoder ───────────────────────────────────────
  function crc16Ccitt(bytes) {
    let crc = 0xffff;
    for (let i = 0; i < bytes.length; i += 1) {
      crc ^= bytes[i] << 8;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
      }
    }
    return crc;
  }

  function decodeBase32(encoded, expectedBytes) {
    let bits = 0;
    let value = 0;
    const out = [];
    for (let i = 0; i < encoded.length; i += 1) {
      const idx = BASE32_LOOKUP.get(encoded[i]);
      if (idx === undefined) return null;
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    if (out.length !== expectedBytes) return null;
    return new Uint8Array(out);
  }

  function decodeDeviceRequestCode(raw) {
    const cleaned = String(raw || '').trim().toUpperCase().replace(/[\\s-]+/g, '');
    if (!cleaned.startsWith(REQUEST_CODE_PREFIX)) return null;
    const body = cleaned.slice(REQUEST_CODE_PREFIX.length);
    const buf = decodeBase32(body, 28);
    if (!buf) return null;
    const expectedCrc = (buf[26] << 8) | buf[27];
    const actualCrc = crc16Ccitt(buf.subarray(0, 26));
    if (expectedCrc !== actualCrc) return null;
    if (buf[0] !== REQUEST_CODE_VERSION) return null;
    const mask = buf[1];
    const componentHashes = {};
    const keys = ['machineGuid', 'boardBios', 'disk'];
    let presentCount = 0;
    for (let index = 0; index < keys.length; index += 1) {
      if ((mask & (1 << index)) !== 0) {
        componentHashes[keys[index]] = bytesToHex(buf.subarray(2 + index * 8, 10 + index * 8)).toUpperCase();
        presentCount += 1;
      }
    }
    return { version: buf[0], componentHashes, presentCount };
  }

  function signPortableLicense(seed32, opts) {
    const requestCode = String((opts && opts.requestCode) || '').trim();
    let resolvedComponents = null;
    let resolvedMachineId = String((opts && opts.machineId) || '').trim().toUpperCase();

    if (requestCode) {
      const decoded = decodeDeviceRequestCode(requestCode);
      if (!decoded) {
        throw new Error('رمز طلب الجهاز (ZSR1) غير صالح أو ناقص — تأكد من نسخه بالكامل من شاشة العميل.');
      }
      if (decoded.presentCount < 2) {
        throw new Error('رمز طلب الجهاز يحتوي أقل من مكوّنين عتاديين صالحين.');
      }
      resolvedComponents = decoded.componentHashes;
      if (!resolvedMachineId) {
        const digestHex = bytesToHex(sha256(utf8ToBytes(JSON.stringify(decoded.componentHashes)))).toUpperCase();
        resolvedMachineId = digestHex.slice(0, 24).match(/.{1,4}/g).join('-');
      }
    }
    if (!resolvedComponents && !resolvedMachineId) {
      throw new Error('أدخل رمز طلب الجهاز (ZSR1) أو معرف الجهاز.');
    }

    let normalizedExpiresAt = null;
    if (opts && opts.expiresAt && String(opts.expiresAt).trim()) {
      const rawDate = String(opts.expiresAt).trim();
      const parsedDate = /^\\d{4}-\\d{2}-\\d{2}$/.test(rawDate) ? rawDate + 'T23:59:59.000Z' : rawDate;
      if (!Number.isFinite(Date.parse(parsedDate))) {
        throw new Error('تاريخ الانتهاء غير صالح.');
      }
      normalizedExpiresAt = parsedDate;
    }

    const parseOptInt = (v) => {
      if (v === '' || v === null || v === undefined) return null;
      const n = Number.parseInt(String(v), 10);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };

    const rawFeatures = opts ? opts.features : [];
    const features = Array.isArray(rawFeatures)
      ? rawFeatures.map((f) => String(f).trim()).filter(Boolean)
      : String(rawFeatures || '').split(',').map((f) => f.trim()).filter(Boolean);

    const payload = {
      machineId: resolvedMachineId,
      ...(resolvedComponents ? { componentHashes: resolvedComponents } : {}),
      customerName: String((opts && opts.customerName) || '').trim() || 'عميل',
      issuedAt: new Date().toISOString(),
      expiresAt: normalizedExpiresAt,
      mode: 'desktop',
      plan: String((opts && opts.plan) || '').trim() || null,
      features,
      maxBranches: parseOptInt(opts && opts.maxBranches),
      maxDevices: parseOptInt(opts && opts.maxDevices),
    };

    const payloadBase64 = bytesToBase64Url(utf8ToBytes(JSON.stringify(payload)));
    const sigBytes = ed25519Sign(utf8ToBytes(payloadBase64), seed32);
    const signature = bytesToBase64Url(sigBytes);
    return {
      activationCode: payloadBase64 + '.' + signature,
      payload,
    };
  }

  return {
    sha256,
    sha512,
    hmacSha512,
    pbkdf2HmacSha512,
    chacha20Xor,
    ed25519ExpandSeed,
    ed25519Sign,
    decryptSeedEnvelope,
    decodeDeviceRequestCode,
    signPortableLicense,
    bytesToBase64Url,
    base64ToBytes,
    bytesToHex,
  };
})();
`;
}
