import { strict as assert } from 'node:assert';
import { SessionsController } from '../../src/modules/sessions/sessions.controller';

// Logout must revoke every session id presented with the request. The
// guard reads x-session-id before the cookie, so when the two differ the
// old cookie-first logout deleted one session and left the other valid.
async function run(): Promise<void> {
  const revoked: string[] = [];
  const revokedWithAuth: Array<[string, unknown]> = [];
  const controller = new SessionsController(
    {
      logout: async (sessionId: string, auth?: unknown) => {
        revoked.push(sessionId);
        revokedWithAuth.push([sessionId, auth]);
      },
    } as never,
    { log: async () => undefined } as never,
    { get: () => undefined } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const res = { clearCookie: () => undefined, cookie: () => undefined } as never;

  await controller.logout(
    {
      headers: { cookie: 'session_id=cookie-session', 'x-session-id': 'header-session' },
      authContext: { sessionId: 'header-session', username: 'admin' },
    } as never,
    res,
  );
  assert.deepEqual(
    [...revoked].sort(),
    ['cookie-session', 'header-session'],
    'logout must revoke both the cookie and header sessions when they differ',
  );

  revoked.length = 0;
  await controller.logout(
    { headers: { cookie: 'session_id=same-session', 'x-session-id': 'same-session' } } as never,
    res,
  );
  assert.deepEqual(revoked, ['same-session'], 'identical cookie/header session is revoked once');

  // Missing cookie: header session alone is revoked.
  revoked.length = 0;
  await controller.logout({ headers: { 'x-session-id': 'header-only' } } as never, res);
  assert.deepEqual(revoked, ['header-only'], 'missing cookie still revokes the header session');

  // Missing header: cookie session alone is revoked (URI-decoded like the guard).
  revoked.length = 0;
  await controller.logout({ headers: { cookie: 'session_id=cookie%2Donly' } } as never, res);
  assert.deepEqual(revoked, ['cookie-only'], 'missing header still revokes the decoded cookie session');

  // Neither presented: no revocation, no error.
  revoked.length = 0;
  const empty = await controller.logout({ headers: {} } as never, res);
  assert.deepEqual(revoked, [], 'no presented session revokes nothing');
  assert.deepEqual(empty, { ok: true });

  // Bearer session is revoked too, matching guard priority.
  revoked.length = 0;
  await controller.logout({ headers: { authorization: 'Bearer bearer-session' } } as never, res);
  assert.deepEqual(revoked, ['bearer-session'], 'bearer session is revoked');

  // authContext is passed only for its own session, so a second session
  // is deleted without the first session's tenant scope/audit.
  revoked.length = 0;
  revokedWithAuth.length = 0;
  await controller.logout(
    {
      headers: { cookie: 'session_id=other-session', 'x-session-id': 'own-session' },
      authContext: { sessionId: 'own-session', username: 'admin', tenantId: 't1' },
    } as never,
    res,
  );
  const byId = new Map(revokedWithAuth);
  assert.ok(byId.get('own-session'), 'own session keeps its auth context');
  assert.equal(byId.get('other-session'), undefined, 'other session revoked without foreign auth context');

  console.log('session-logout-both-sessions.spec: ok');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
