import { strict as assert } from 'node:assert';
import { SessionsController } from '../../src/modules/sessions/sessions.controller';

// Logout must revoke every session id presented with the request. The
// guard reads x-session-id before the cookie, so when the two differ the
// old cookie-first logout deleted one session and left the other valid.
async function run(): Promise<void> {
  const revoked: string[] = [];
  const controller = new SessionsController(
    { logout: async (sessionId: string) => void revoked.push(sessionId) } as never,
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

  console.log('session-logout-both-sessions.spec: ok');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
