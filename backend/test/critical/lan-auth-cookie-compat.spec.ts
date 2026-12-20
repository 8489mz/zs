import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { isLocalAuthCookieHost } from '../../src/core/auth/utils/auth-cookie-cleanup';
import { shouldServeFrontendDist, isSpaFallbackPath } from '../../src/config/desktop-static-frontend';

// Desktop LAN hosts: RFC1918 + .local + loopback get non-Secure Lax cookies.
for (const host of [
  '192.168.1.50:3001',
  '10.0.0.5',
  '172.16.0.9',
  '172.31.255.1',
  'shop-pc.local:3001',
  '127.0.0.1:3001',
  'localhost',
]) {
  assert.equal(isLocalAuthCookieHost('SELF_CONTAINED', host), true, `${host} must be local desktop host`);
}
// Public / out-of-range hosts never relax, and cloud never relaxes at all.
for (const host of ['8.8.8.8', '172.32.0.1', '192.169.1.1', 'evil.example.com']) {
  assert.equal(isLocalAuthCookieHost('SELF_CONTAINED', host), false, `${host} must not be local`);
}
assert.equal(isLocalAuthCookieHost('CLOUD_SAAS', '192.168.1.50'), false, 'cloud must never relax cookie Secure');

// LAN server serves dist same-origin; standalone/cloud do not.
assert.equal(shouldServeFrontendDist('SELF_CONTAINED', 'lan_server'), true);
assert.equal(shouldServeFrontendDist('SELF_CONTAINED', 'standalone'), false);
assert.equal(shouldServeFrontendDist('CLOUD_SAAS', 'lan_server'), false);
assert.equal(isSpaFallbackPath('GET', '/pos'), true);
assert.equal(isSpaFallbackPath('GET', '/api/sales'), false);
assert.equal(isSpaFallbackPath('POST', '/pos'), false);
assert.equal(isSpaFallbackPath('GET', '/assets/app.js'), false);
console.log('lan-auth-cookie-compat.spec: ok');
