import { Injectable, LoggerService as NestLoggerService } from '@nestjs/common';
import pino, { Logger, LoggerOptions } from 'pino';
import * as path from 'path';
import * as fs from 'fs';
import { resolveLogsDir } from './logs-dir';

/**
 * Secrets must never reach stdout or system-errors.log, whatever shape a
 * caller logs. Covers *.password, *.pin, secret-bearing fields
 * (secret/secretAccessKey/webhookSecret/clientSecret), *.apiKey, *.token,
 * req.headers.authorization and req.headers.cookie at the
 * top level and nested under one/two wrapper keys (this service wraps
 * params as { context: [...] }).
 */
const REDACTED_FIELDS = [
  'password',
  'oldPassword',
  'newPassword',
  'currentPassword',
  'managerPin',
  'pin',
  'sessionId',
  'secret',
  'secretAccessKey',
  'webhookSecret',
  'clientSecret',
  'apiKey',
  'api_key',
  'token',
  'accessToken',
  'refreshToken',
  'authorization',
  'cookie',
];

export const LOG_REDACT_PATHS: string[] = [
  ...REDACTED_FIELDS.flatMap((field) => [field, `*.${field}`, `*.*.${field}`]),
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
];

export const LOG_REDACTION = { paths: LOG_REDACT_PATHS, censor: '[REDACTED]' } as const;

/**
 * Prompt 3 [C13]: pino redact paths only reach two wildcard levels,
 * so a secret nested deeper (context[0].a.b.password) or embedded in
 * a string ("Bearer …", "password=…", JSON text) still leaked.
 * Every payload and message passes through this deep recursive
 * redaction first; the pino paths stay as a second line of defence.
 */
const SECRET_KEY_PATTERN =
  /(password|passwd|secret|token|api[_-]?key|authorization|cookie|session[_-]?id|credential|private[_-]?key|hmac|(^|[_-])pin($|[_-])|Pin$|^pin$)/i;
const SECRET_STRING_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [
    /("(?:[^"]*(?:password|passwd|pin|secret|token|api[_-]?key|authorization|cookie|session[_-]?id)[^"]*)"\s*:\s*")[^"]*(")/gi,
    '$1[REDACTED]$2',
  ],
  [
    /\b([A-Za-z0-9_-]*(?:password|passwd|pin|secret|token|api[_-]?key|authorization|cookie|session[_-]?id)[A-Za-z0-9_-]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi,
    '$1[REDACTED]',
  ],
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2'],
];

export function redactSecretsInString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of SECRET_STRING_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function deepRedactForLog(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactSecretsInString(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= 12) return '[Truncated]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => deepRedactForLog(item, depth + 1, seen));
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactSecretsInString(value.message),
        stack: value.stack ? redactSecretsInString(value.stack) : undefined,
      };
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_PATTERN.test(key) ? '[REDACTED]' : deepRedactForLog(entry, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

@Injectable()
export class LoggerService implements NestLoggerService {
  private readonly logger: Logger;

  constructor() {
    const options: LoggerOptions = {
      level: process.env.LOG_LEVEL ?? 'info',
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: [...LOG_REDACTION.paths], censor: LOG_REDACTION.censor },
    };
    // One logs folder for the whole desktop install (runtime/logs);
    // see resolveLogsDir. system-errors.log sits beside backend.log.
    const logFilePath = path.join(resolveLogsDir(), 'system-errors.log');

    // Clear log file if it exceeds 10MB to prevent startup slowdowns
    try {
      if (fs.existsSync(logFilePath)) {
        const stats = fs.statSync(logFilePath);
        if (stats.size > 10 * 1024 * 1024) {
          fs.writeFileSync(logFilePath, '', 'utf8');
        }
      }
    } catch (err) {
      // Ignore errors silently
    }

    const transport = pino.transport({
      targets: [
        {
          target: 'pino/file',
          options: { destination: 1 }, // stdout
          level: process.env.LOG_LEVEL || 'info',
        },
        {
          target: 'pino/file',
          options: { destination: logFilePath, mkdir: true },
          level: 'warn', // Only log warnings and errors to the file
        },
      ],
    });

    this.logger = pino(options, transport);
  }

  log(message: string, ...optionalParams: unknown[]): void {
    this.logger.info(deepRedactForLog({ context: optionalParams }) as object, redactSecretsInString(message));
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    const errorParam =
      optionalParams.find((p) => p instanceof Error) || (message instanceof Error ? message : undefined);
    const stackTrace = !errorParam ? optionalParams.find((p) => typeof p === 'string' && p.includes('\n')) : undefined;

    let logMsg = typeof message === 'string' ? message : 'error';
    const payload: any = { context: optionalParams };

    if (errorParam) {
      payload.err = errorParam;
      if (typeof message === 'string') logMsg = message;
      else if (errorParam.message) logMsg = errorParam.message;
    } else if (stackTrace) {
      payload.err = { message: typeof message === 'string' ? message : 'error', stack: stackTrace };
    }

    if (typeof message === 'object' && message !== null && !(message instanceof Error)) {
      Object.assign(payload, message);
      const strParam = optionalParams.find((p) => typeof p === 'string');
      if (strParam) logMsg = strParam as string;
    }

    this.logger.error(deepRedactForLog(payload) as object, redactSecretsInString(logMsg));
  }

  warn(message: string, ...optionalParams: unknown[]): void {
    this.logger.warn(deepRedactForLog({ context: optionalParams }) as object, redactSecretsInString(message));
  }

  debug(message: string, ...optionalParams: unknown[]): void {
    this.logger.debug(deepRedactForLog({ context: optionalParams }) as object, redactSecretsInString(message));
  }

  verbose(message: string, ...optionalParams: unknown[]): void {
    this.logger.trace(deepRedactForLog({ context: optionalParams }) as object, redactSecretsInString(message));
  }

  getPino(): Logger {
    return this.logger;
  }
}
