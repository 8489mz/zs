import { Injectable } from '@nestjs/common';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { isDesktopRuntimeMode } from '../../config/app-mode';

/**
 * SSRF guard for every outbound connection whose destination a tenant can
 * influence (AI baseUrl, WhatsApp gateway apiUrl, cloud-backup endpoint,
 * kitchen printer / ZKTeco / POS-terminal LAN devices).
 *
 * Policy:
 * - CLOUD_SAAS (default, fail-closed): https only for URLs; the host must
 *   resolve (dns.lookup {all:true}) exclusively to public addresses.
 *   Private, loopback, link-local (incl. 169.254.0.0/16 cloud metadata),
 *   CGNAT, documentation, multicast and reserved ranges are rejected, as
 *   are localhost / *.local / *.internal names. A DNS answer mixing public
 *   and private addresses is rejected (rebinding defence).
 * - SELF_CONTAINED / LOCAL_PILOT (desktop/LAN install): legit LAN traffic
 *   must keep working, so private/loopback device hosts are allowed and
 *   plain http is allowed to private/loopback hosts only (public hosts
 *   still require https). Cloud-metadata destinations (169.254.169.254,
 *   fd00:ec2::254, metadata.google.internal) are rejected in every mode —
 *   no printer or fingerprint device lives there.
 * - Redirects are never followed unchecked: fetchSafeOutbound follows at
 *   most 3 hops manually and re-asserts every Location before requesting it.
 *
 * DNS pinning (2026-12-20 closure): fetchSafeOutbound resolves and
 * validates the host itself, then connects through a lookup override
 * that can only return those validated addresses, so a hostile
 * authoritative server cannot rebind between check and connect
 * (TOCTOU). The hostname stays in the request, so the Host header and
 * TLS SNI/certificate verification still use the real name. Bare-host
 * asserts (LAN printers/ZKTeco/POS terminals) remain check-only: those
 * call sites open raw sockets to a device the operator configured, and
 * pinning there is documented as accepted residual risk in
 * ARCHITECTURE_INVARIANTS.md.
 */

export interface SafeOutboundOptions {
  /** Override APP_MODE (tests). Defaults to process.env.APP_MODE. */
  appMode?: unknown;
  /** Explicit LAN allowance; defaults to desktop/local runtime modes. */
  allowLan?: boolean;
  /** Prompt 3 [C24]: per-request timeout. Default 30s. */
  timeoutMs?: number;
  /** Prompt 3 [C24]: max response body bytes. Default 10 MiB. */
  maxResponseBytes?: number;
}

export const SAFE_OUTBOUND_DEFAULT_TIMEOUT_MS = 30_000;
export const SAFE_OUTBOUND_DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Headers stripped when a redirect crosses origins. */
export const SAFE_OUTBOUND_SECRET_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'proxy-authorization',
] as const;

export class SafeOutboundError extends Error {
  readonly code = 'OUTBOUND_URL_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'SafeOutboundError';
  }
}

const METADATA_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.google', 'instance-data']);
const METADATA_IPS = new Set(['169.254.169.254', 'fd00:ec2::254']);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

const IPV4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this host" / unspecified
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT shared address space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved incl. 255.255.255.255
];

export function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  return IPV4_BLOCKED.some(([base, prefix]) => {
    const baseValue = ipv4ToInt(base)!;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) === (baseValue & mask);
  });
}

/** Expand an IPv6 literal to eight 16-bit groups, or null when malformed. */
function expandIpv6(ip: string): number[] | null {
  let text = ip.toLowerCase();
  if (text.includes('%')) return null; // zone ids are never a valid outbound target here
  const v4Tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const v4 = ipv4ToInt(v4Tail[1]);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, text.length - v4Tail[1].length)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (!half) return [];
    const groups = half.split(':');
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return groups.map((g) => parseInt(g, 16));
  };
  const left = parseHalf(halves[0]);
  const right = halves.length === 2 ? parseHalf(halves[1]) : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

export function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (groups.every((g) => g === 0)) return true; // :: unspecified
  if (groups.slice(0, 7).every((g) => g === 0) && g7 === 1) return true; // ::1 loopback
  // IPv4-mapped / IPv4-compatible: judge the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return isBlockedIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0000) return true; // 2001::/32 Teredo + special
  if (g0 === 0x2002) return true; // 6to4 can embed a private IPv4
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

function isMetadataDestination(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return METADATA_HOSTNAMES.has(host) || METADATA_IPS.has(host);
}

type LookupAll = (hostname: string) => Promise<LookupAddress[]>;

@Injectable()
export class SafeOutboundNetworkService {
  private readonly lookupAll: LookupAll;

  constructor(lookupAll?: LookupAll) {
    if (lookupAll) {
      this.lookupAll = lookupAll;
    } else {
      const lookup = promisify(dnsLookup) as unknown as (
        hostname: string,
        options: { all: true; verbatim: true },
      ) => Promise<LookupAddress[]>;
      this.lookupAll = (hostname: string) => lookup(hostname, { all: true, verbatim: true });
    }
  }

  private lanAllowed(options?: SafeOutboundOptions): boolean {
    if (options?.allowLan !== undefined) return options.allowLan;
    return isDesktopRuntimeMode(options?.appMode ?? process.env.APP_MODE);
  }

  /**
   * Assert a bare host (printer / ZKTeco / POS terminal ip or hostname).
   * LAN devices pass only in local/desktop modes; metadata never passes.
   */
  async assertSafeOutboundHost(host: string, options?: SafeOutboundOptions): Promise<void> {
    const hostname = String(host || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    if (!hostname) throw new SafeOutboundError('Outbound host is empty');
    if (isMetadataDestination(hostname)) {
      throw new SafeOutboundError(`Outbound host ${hostname} is a cloud metadata destination`);
    }
    if (this.lanAllowed(options)) return; // documented local-mode LAN allow path

    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')
    ) {
      throw new SafeOutboundError(`Outbound host ${hostname} is not a public destination`);
    }
    if (isIP(hostname)) {
      if (isBlockedIp(hostname)) {
        throw new SafeOutboundError(`Outbound host ${hostname} is in a blocked address range`);
      }
      return;
    }
    let addresses: LookupAddress[];
    try {
      addresses = await this.lookupAll(hostname);
    } catch {
      throw new SafeOutboundError(`Outbound host ${hostname} could not be resolved`);
    }
    if (!addresses.length || addresses.some((a) => isBlockedIp(a.address))) {
      throw new SafeOutboundError(`Outbound host ${hostname} resolves to a blocked address`);
    }
  }

  /** Assert a full URL. Cloud: https + public host. Local: http only to LAN. */
  async assertSafeOutboundUrl(rawUrl: string, options?: SafeOutboundOptions): Promise<URL> {
    let url: URL;
    try {
      url = new URL(String(rawUrl || ''));
    } catch {
      throw new SafeOutboundError('Outbound URL is not a valid URL');
    }
    if (url.username || url.password) {
      throw new SafeOutboundError('Outbound URL must not embed credentials');
    }
    const lan = this.lanAllowed(options);
    if (url.protocol === 'http:') {
      if (!lan) throw new SafeOutboundError('Outbound URL must use https');
      // Local mode: plain http stays on the LAN; public hosts need https.
      const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const isLanHost =
        hostname === 'localhost' ||
        hostname.endsWith('.local') ||
        (isIP(hostname) !== 0 && isBlockedIp(hostname) && !isMetadataDestination(hostname));
      if (!isLanHost) throw new SafeOutboundError('Outbound http URL must target a LAN host in local mode');
    } else if (url.protocol !== 'https:') {
      throw new SafeOutboundError(`Outbound URL scheme ${url.protocol} is not allowed`);
    }
    await this.assertSafeOutboundHost(url.hostname, options);
    return url;
  }

  /**
   * Resolve a hostname and validate every answer, returning the exact
   * addresses a pinned connection may use. IP literals pin to
   * themselves; LAN-allowed local mode still pins to the resolved
   * answers so the connect step cannot drift to another host.
   */
  async resolvePinnedAddresses(hostname: string, options?: SafeOutboundOptions): Promise<LookupAddress[]> {
    const host = String(hostname || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    await this.assertSafeOutboundHost(host, options);
    const family = isIP(host);
    if (family) return [{ address: host, family }];
    let addresses: LookupAddress[];
    try {
      addresses = await this.lookupAll(host);
    } catch {
      throw new SafeOutboundError(`Outbound host ${host} could not be resolved`);
    }
    if (!addresses.length) {
      throw new SafeOutboundError(`Outbound host ${host} could not be resolved`);
    }
    if (!this.lanAllowed(options) && addresses.some((a) => isBlockedIp(a.address))) {
      throw new SafeOutboundError(`Outbound host ${host} resolves to a blocked address`);
    }
    if (addresses.some((a) => METADATA_IPS.has(a.address))) {
      throw new SafeOutboundError(`Outbound host ${host} resolves to a cloud metadata address`);
    }
    return addresses;
  }

  /** One pinned HTTP(S) request: lookup can only return validated IPs. */
  private async pinnedFetch(url: URL, init: RequestInit, options?: SafeOutboundOptions): Promise<Response> {
    const addresses = await this.resolvePinnedAddresses(url.hostname, options);
    const body = init.body;
    let payload: Buffer | undefined;
    if (typeof body === 'string') payload = Buffer.from(body);
    else if (body instanceof Uint8Array) payload = Buffer.from(body);
    else if (body instanceof URLSearchParams) payload = Buffer.from(body.toString());
    else if (body !== undefined && body !== null) {
      throw new SafeOutboundError('Outbound pinned fetch supports string/bytes bodies only');
    }
    const headers = new Headers(init.headers);
    if (payload && !headers.has('content-length')) {
      headers.set('content-length', String(payload.length));
    }
    const headerRecord: Record<string, string> = {};
    headers.forEach((value, key) => {
      headerRecord[key] = value;
    });
    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise<Response>((resolve, reject) => {
      const req = requestFn(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port ? Number(url.port) : undefined,
          path: `${url.pathname}${url.search}`,
          method: String(init.method || 'GET').toUpperCase(),
          headers: headerRecord,
          // No pooled/proxy agent: the socket must go directly to the
          // pinned address (an env proxy would re-resolve the name and
          // defeat the pin).
          agent: false,
          // TLS SNI + certificate name stay the real hostname while the
          // socket connects to a validated, pinned address.
          servername: isIP(url.hostname) ? undefined : url.hostname,
          lookup: (_hostname, lookupOptions, callback) => {
            if ((lookupOptions as { all?: boolean })?.all) {
              callback(null, addresses);
            } else {
              callback(null, addresses[0].address, addresses[0].family);
            }
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let received = 0;
          const maxBytes = options?.maxResponseBytes ?? SAFE_OUTBOUND_DEFAULT_MAX_RESPONSE_BYTES;
          res.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > maxBytes) {
              req.destroy(new SafeOutboundError(`Outbound response exceeded ${maxBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(key, v));
              else if (value !== undefined) responseHeaders.set(key, value);
            }
            const status = res.statusCode || 502;
            const nullBody = status === 204 || status === 304 || (status >= 100 && status < 200);
            resolve(
              new Response(nullBody ? null : Buffer.concat(chunks), {
                status,
                statusText: res.statusMessage || '',
                headers: responseHeaders,
              }),
            );
          });
        },
      );
      const timeoutMs = options?.timeoutMs ?? SAFE_OUTBOUND_DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(
        () => req.destroy(new SafeOutboundError(`Outbound request timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timer.unref?.();
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.on('close', () => clearTimeout(timer));
      if (init.signal) {
        if (init.signal.aborted) {
          req.destroy(new Error('Outbound request aborted'));
          return;
        }
        init.signal.addEventListener('abort', () => req.destroy(new Error('Outbound request aborted')), {
          once: true,
        });
      }
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * fetch with the guard applied to the initial URL and to every redirect
   * hop (manual redirects, max 3). Authorization is dropped when a redirect
   * crosses origins so a tenant endpoint cannot bounce a credential to a
   * third party.
   */
  async fetchSafeOutbound(rawUrl: string, init: RequestInit = {}, options?: SafeOutboundOptions): Promise<Response> {
    let url = await this.assertSafeOutboundUrl(rawUrl, options);
    let currentInit: RequestInit = { ...init, redirect: 'manual' };
    for (let hop = 0; hop <= 3; hop += 1) {
      const res = await this.pinnedFetch(url, currentInit, options);
      if (![301, 302, 303, 307, 308].includes(res.status)) return res;
      const location = res.headers.get('location');
      if (!location) return res;
      if (hop === 3) throw new SafeOutboundError('Outbound URL redirected too many times');
      const next = new URL(location, url);
      await this.assertSafeOutboundUrl(next.toString(), options);
      const headers = new Headers(currentInit.headers);
      // Prompt 3 [C24]: cross-origin redirects strip every
      // cookie/secret header, not just Authorization.
      if (next.origin !== url.origin) {
        for (const header of SAFE_OUTBOUND_SECRET_HEADERS) headers.delete(header);
      }
      // Prompt 3 [C24]: the request body is never resent on any
      // redirect (307/308 included) — a tenant endpoint must not be
      // able to bounce a credential-bearing payload to a second
      // destination. Redirects continue as bodyless GET/HEAD.
      const method = String(currentInit.method || 'GET').toUpperCase();
      headers.delete('content-type');
      headers.delete('content-length');
      currentInit = {
        ...currentInit,
        method: method === 'HEAD' ? 'HEAD' : 'GET',
        body: undefined,
        headers,
      };
      url = next;
    }
    throw new SafeOutboundError('Outbound URL redirected too many times');
  }
}

/** Shared instance for plain (non-DI) call sites: slices, clients, drivers. */
export const safeOutboundNetwork = new SafeOutboundNetworkService();
