import assert from 'node:assert/strict';
import { SafeOutboundNetworkService, isBlockedIp } from '../../src/core/network/safe-outbound-network.service';
import { probeZktecoLanDevice } from '../../src/modules/hr/services/zkteco-lan.client';
import { PosTerminalCharges } from '../../src/modules/sales/services/pos-terminal/pos-terminal-charges';

/**
 * SSRF guard: tenant-influenced outbound destinations. Cloud mode must
 * reject private/loopback/link-local/metadata targets and plain http;
 * SELF_CONTAINED must keep legit LAN printer/ZKTeco/POS traffic working
 * while metadata stays blocked in every mode.
 */

const lookupStub = async (hostname: string) => {
  if (hostname === 'public.example.com') return [{ address: '93.184.216.34', family: 4 }];
  if (hostname === 'rebind.example.com') return [{ address: '10.0.0.5', family: 4 }];
  if (hostname === 'mixed.example.com')
    return [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];
  throw new Error('ENOTFOUND');
};

async function expectBlocked(promise: Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(
    promise,
    /blocked|not allowed|must use https|metadata|public destination|LAN host|credentials|resolved/,
    label,
  );
}

async function main(): Promise<void> {
  const guard = new SafeOutboundNetworkService(lookupStub as any);
  const cloud = { appMode: 'CLOUD_SAAS' };
  const local = { appMode: 'SELF_CONTAINED' };

  // Blocked IP ranges (unit).
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.9',
    '192.168.1.200',
    '169.254.169.254',
    '169.254.1.1',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'fd00:ec2::254',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isBlockedIp(ip), true, `${ip} must be blocked`);
  }
  assert.equal(isBlockedIp('93.184.216.34'), false);
  assert.equal(isBlockedIp('8.8.8.8'), false);

  // Cloud URL policy.
  await guard.assertSafeOutboundUrl('https://93.184.216.34/v1', cloud);
  await guard.assertSafeOutboundUrl('https://public.example.com/v1', cloud);
  await expectBlocked(guard.assertSafeOutboundUrl('http://93.184.216.34/v1', cloud), 'cloud http');
  await expectBlocked(guard.assertSafeOutboundUrl('https://127.0.0.1/admin', cloud), 'loopback');
  await expectBlocked(guard.assertSafeOutboundUrl('https://169.254.169.254/latest/meta-data/', cloud), 'IMDS');
  await expectBlocked(guard.assertSafeOutboundUrl('https://[::1]/', cloud), 'v6 loopback');
  await expectBlocked(guard.assertSafeOutboundUrl('https://[::ffff:127.0.0.1]/', cloud), 'v4-mapped');
  await expectBlocked(guard.assertSafeOutboundUrl('https://localhost:3001/', cloud), 'localhost');
  await expectBlocked(guard.assertSafeOutboundUrl('https://metadata.google.internal/', cloud), 'metadata host');
  await expectBlocked(guard.assertSafeOutboundUrl('https://printer.local/', cloud), '.local');
  await expectBlocked(guard.assertSafeOutboundUrl('https://rebind.example.com/', cloud), 'DNS to private');
  await expectBlocked(guard.assertSafeOutboundUrl('https://mixed.example.com/', cloud), 'DNS mixed');
  await expectBlocked(guard.assertSafeOutboundUrl('https://user:pass@93.184.216.34/', cloud), 'userinfo');
  await expectBlocked(guard.assertSafeOutboundUrl('ftp://93.184.216.34/', cloud), 'scheme');
  await expectBlocked(guard.assertSafeOutboundHost('192.168.1.200', cloud), 'cloud LAN printer');

  // Local/desktop mode: LAN devices keep working, metadata never does.
  await guard.assertSafeOutboundHost('192.168.1.200', local); // kitchen printer
  await guard.assertSafeOutboundHost('10.0.0.50', local); // ZKTeco
  await guard.assertSafeOutboundUrl('http://192.168.1.50:8080/poslink', local); // POS terminal
  await guard.assertSafeOutboundUrl('https://192.168.1.50/v1', local); // LAN AI server
  await expectBlocked(guard.assertSafeOutboundUrl('http://93.184.216.34/v1', local), 'local http public');
  await expectBlocked(guard.assertSafeOutboundHost('169.254.169.254', local), 'local IMDS');
  await expectBlocked(guard.assertSafeOutboundUrl('https://metadata.google.internal/', local), 'local metadata');

  // Redirects are re-asserted hop by hop; credentials drop cross-origin.
  const originalFetch = globalThis.fetch;
  const originalMode = process.env.APP_MODE;
  try {
    process.env.APP_MODE = 'CLOUD_SAAS';
    const calls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/' } });
      }
      return new Response('ok', { status: 200 });
    }) as any;
    await expectBlocked(
      guard.fetchSafeOutbound('https://93.184.216.34/start', { headers: { Authorization: 'Bearer k' } }, cloud),
      'redirect to IMDS',
    );
    assert.equal(calls.length, 1, 'blocked redirect target must never be requested');

    calls.length = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://8.8.8.8/final' } });
      }
      return new Response('ok', { status: 200 });
    }) as any;
    const res = await guard.fetchSafeOutbound(
      'https://93.184.216.34/start',
      { headers: { Authorization: 'Bearer k' } },
      cloud,
    );
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].auth, null, 'Authorization must not cross origins on redirect');

    // ZKTeco probe in cloud mode refuses a LAN target without probing it.
    const probe = await probeZktecoLanDevice('192.168.1.50', 4370);
    assert.equal(probe.reachable, false);
    assert.match(String(probe.message), /غير مسموح/);

    // POS terminal charge in cloud mode declines before any socket/fetch.
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as any;
    const charges = new PosTerminalCharges({ log: () => undefined, warn: () => undefined } as any);
    const session: any = { status: 'pending', transactionId: 't1', currency: 'EGP' };
    await charges.executeTerminalCharge(session, '192.168.1.60', 8080, 'geidea', {} as any, { amount: 10 } as any);
    assert.equal(session.status, 'declined');
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = originalMode;
  }

  console.log('outbound-ssrf-guard.spec: ok');
}

void main();
