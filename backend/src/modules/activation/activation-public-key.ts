/**
 * Embedded activation public key (Desktop Pack).
 * Paste the production RSA or Ed25519 PUBLIC key PEM here at packaging time so
 * verification never depends on an editable env file. ACTIVATION_PUBLIC_KEY
 * env, when set, overrides this for key rotation/testing. Empty = fail closed
 * when ACTIVATION_ENFORCED=true (no license can verify).
 */
export const EMBEDDED_ACTIVATION_PUBLIC_KEY = '';
