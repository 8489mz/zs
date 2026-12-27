/**
 * Embedded activation public key for Electron main-process gate (packed inside app.asar).
 * Generated and synchronized automatically by tools/activation-studio/keygen.mjs.
 * Must stay identical to backend/src/modules/activation/activation-public-key.ts.
 */
const EMBEDDED_ACTIVATION_PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEApiYSJGI79DE23VVyRNmCctYzhxd/tWK04M/gh+hYy4M=\n-----END PUBLIC KEY-----\n';

module.exports = { EMBEDDED_ACTIVATION_PUBLIC_KEY };
