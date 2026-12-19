import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import pino from 'pino';
import { LOG_REDACTION, LOG_REDACT_PATHS } from '../../src/core/logging/logger.service';

/**
 * Logger redaction drives real pino with the exact redact config the
 * LoggerService installs: secret-bearing fields must come out as
 * [REDACTED] at top level, nested, and inside the { context: [...] }
 * wrapper this service logs params under.
 */
async function main(): Promise<void> {
  for (const required of [
    '*.password',
    '*.pin',
    '*.apiKey',
    '*.token',
    'req.headers.authorization',
    'req.headers.cookie',
  ]) {
    assert.ok(LOG_REDACT_PATHS.includes(required), `redact paths must include ${required}`);
  }
  assert.equal(LOG_REDACTION.censor, '[REDACTED]');

  let out = '';
  const dest = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  const log = pino(
    { base: undefined, redact: { paths: [...LOG_REDACTION.paths], censor: LOG_REDACTION.censor } },
    dest,
  );

  log.info(
    {
      password: 'top-password',
      user: { password: 'nested-password', pin: '1234', apiKey: 'sk-live-1', token: 'tok-1' },
      context: [
        {
          secret: 'shh',
          secretAccessKey: 's3-secret',
          webhookSecret: 'wh-secret',
          clientSecret: 'cs-secret',
          accessToken: 'at-1',
          refreshToken: 'rt-1',
        },
      ],
      req: { headers: { authorization: 'Bearer abc', cookie: 'session=xyz', 'x-keep': 'visible' } },
      keep: 'visible-value',
    },
    'redaction check',
  );

  for (const leaked of [
    'top-password',
    'nested-password',
    '1234',
    'sk-live-1',
    'tok-1',
    'shh',
    's3-secret',
    'wh-secret',
    'cs-secret',
    'at-1',
    'rt-1',
    'Bearer abc',
    'session=xyz',
  ]) {
    assert.ok(!out.includes(leaked), `log output must not contain ${leaked}: ${out}`);
  }
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(out.includes('visible-value'), 'non-secret fields stay readable');
  assert.ok(out.includes('visible'), 'non-secret headers stay readable');

  console.log('logger-redaction.spec: ok');
}

void main();
