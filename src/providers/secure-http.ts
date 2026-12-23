// Outbound requests to model providers (DM-10, TH-2, TH-13).
//
// - A provider URL is https, or plain http only for a loopback host. It carries no credentials, query or fragment.
// - Every address a name resolves to is checked when the socket connects, so a DNS answer cannot point a remote
//   provider at loopback, a private network, link-local or a cloud metadata service, and a rebinding answer has
//   no gap between the check and the connect to exploit. One blocked address refuses the whole destination.
// - Redirects are never followed, so a credential can only reach the origin it was configured for.
// - Errors carry the status code only: never the response body, the request headers or the credential.

import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';

export type AddressClass = 'public' | 'loopback' | 'private' | 'blocked';
export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export type ProviderErrorCode =
  | 'INVALID_PROVIDER_URL'
  | 'DESTINATION_BLOCKED'
  | 'REDIRECT_REFUSED'
  | 'HTTP_STATUS'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE'
  | 'TIMEOUT'
  | 'NETWORK';

export class ProviderRequestError extends Error {
  constructor(readonly code: ProviderErrorCode, message: string, readonly status?: number) {
    super(message);
    this.name = 'ProviderRequestError';
  }
}

export interface ProviderDestination {
  /** scheme://host[:port] of the provider. A credential is only ever sent here. */
  readonly origin: string;
  /** Base path of the provider API, without a trailing slash. */
  readonly basePath: string;
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: number;
  /** The host is a loopback literal or localhost: every resolved address must be loopback. */
  readonly loopback: boolean;
  /** Trusted local deployment: loopback, RFC 1918, ULA and CGNAT addresses are accepted for a remote name. */
  readonly allowPrivateNetwork: boolean;
}

// Addresses that stay refused even inside ranges a trusted local deployment may use.
const METADATA = new BlockList();
METADATA.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata, inside 100.64.0.0/10
METADATA.addAddress('fd00:ec2::254', 'ipv6'); // AWS IPv6 metadata, inside fc00::/7

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

const PRIVATE = new BlockList();
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['169.254.0.0', 16], ['192.0.0.0', 24], ['192.0.2.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 96], // unspecified and IPv4-compatible
  ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 can carry any IPv4 address
] as const) BLOCKED.addSubnet(network, prefix, 'ipv6');

/** Expands a valid IPv6 address to its eight 16-bit groups. */
function ipv6Groups(address: string): number[] {
  // Rewrite a dotted IPv4 tail as two hex groups so a single parser handles every form.
  const text = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_match, a: string, b: string, c: string, d: string) =>
    `${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`);
  const [head = '', tail] = text.split('::');
  const parse = (part: string): number[] => (part ? part.split(':').map((group) => Number.parseInt(group, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** Classifies one IP address. Anything that is not a valid address is 'blocked'. */
export function classifyAddress(raw: string): AddressClass {
  const address = raw.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(address);
  if (family === 0) return 'blocked';
  if (family === 6) {
    const groups = ipv6Groups(address);
    // IPv4-mapped (::ffff:a.b.c.d) is classified as the IPv4 address it carries.
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      const high = groups[6] ?? 0;
      const low = groups[7] ?? 0;
      return classifyAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (METADATA.check(address, type)) return 'blocked';
  if (LOOPBACK.check(address, type)) return 'loopback';
  if (BLOCKED.check(address, type)) return 'blocked';
  if (PRIVATE.check(address, type)) return 'private';
  return 'public';
}

function isLoopbackName(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

function invalid(message: string): ProviderRequestError {
  return new ProviderRequestError('INVALID_PROVIDER_URL', `Provider URL ${message}`);
}

/** Validates a provider base URL. Messages never repeat the URL, which may hold a mistyped secret. */
export function parseProviderUrl(raw: string, options: { allowPrivateNetwork?: boolean } = {}): ProviderDestination {
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid('is not a valid absolute URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid('must use https');
  if (url.username || url.password) throw invalid('must not contain credentials; name an environment variable with apiKeyEnv instead');
  if (url.search || url.hash || raw.includes('?') || raw.includes('#')) throw invalid('must not contain a query or fragment');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const literalClass = isIP(hostname) !== 0 ? classifyAddress(hostname) : undefined;
  const loopback = literalClass ? literalClass === 'loopback' : isLoopbackName(hostname);
  if (url.protocol === 'http:' && !loopback) throw invalid('must use https (plain http is accepted only for a loopback host)');
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  if (literalClass === 'blocked') throw invalid('points at an address that is not allowed');
  if (literalClass === 'private' && !allowPrivateNetwork) throw invalid('points at a private address, which is not allowed without allowPrivateNetwork');
  return {
    origin: url.origin,
    basePath: url.pathname.replace(/\/+$/, ''),
    protocol: url.protocol,
    hostname,
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    loopback,
    allowPrivateNetwork,
  };
}


/**
 * Validates a provider base URL and requires it to point at a loopback host (127.0.0.0/8, ::1 or localhost). Remote
 * providers are not allowed under MEM-019: model calls go only to a local provider. The generic parseProviderUrl
 * (with its SSRF checks) remains available for tests and for providers that are not subject to this policy.
 */
export function parseLoopbackProviderUrl(raw: string): ProviderDestination {
  const destination = parseProviderUrl(raw);
  if (!destination.loopback) {
    throw new ProviderRequestError('INVALID_PROVIDER_URL', 'Provider URL must point at a loopback host (127.0.0.0/8, ::1 or localhost)');
  }
  return destination;
}

/** Refuses the destination unless every resolved address is acceptable for it. */
export function assertAddressesAllowed(destination: ProviderDestination, addresses: string[]): void {
  if (addresses.length === 0) throw new ProviderRequestError('DESTINATION_BLOCKED', 'Provider host did not resolve to any address');
  for (const address of addresses) {
    const kind = classifyAddress(address);
    const allowed = destination.loopback
      ? kind === 'loopback'
      : kind === 'public' || (destination.allowPrivateNetwork && (kind === 'private' || kind === 'loopback'));
    if (!allowed) {
      throw new ProviderRequestError('DESTINATION_BLOCKED', `Provider host resolved to a ${kind} address, which is not allowed for this provider`);
    }
  }
}

const defaultResolver: Resolver = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export interface PostJsonOptions {
  /** Sent as a bearer token, and only to the destination's own origin. */
  credential?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** For tests: replaces system DNS. Its answers go through the same address checks. */
  resolver?: Resolver;
}

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** POSTs JSON to `destination.basePath + path` and returns the parsed JSON body. */
export async function postJson(destination: ProviderDestination, path: string, body: unknown, options: PostJsonOptions = {}): Promise<unknown> {
  const target = new URL(`${destination.basePath}${path}`, destination.origin);
  if (target.origin !== destination.origin) {
    throw new ProviderRequestError('DESTINATION_BLOCKED', 'Provider request path left the configured origin');
  }
  // An IP-literal host never goes through lookup, so it is checked here.
  if (isIP(destination.hostname) !== 0) assertAddressesAllowed(destination, [destination.hostname]);
  const resolver = options.resolver ?? defaultResolver;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  const lookup = (hostname: string, lookupOptions: { all?: boolean }, callback: LookupCallback): void => {
    resolver(hostname).then((answers) => {
      assertAddressesAllowed(destination, answers.map((answer) => answer.address));
      const results: LookupAddress[] = answers.map((answer) => ({ address: answer.address, family: answer.family }));
      if (lookupOptions.all) callback(null, results);
      else callback(null, (results[0] as LookupAddress).address, (results[0] as LookupAddress).family);
    }, () => {
      callback(new ProviderRequestError('NETWORK', 'Provider host could not be resolved') as unknown as NodeJS.ErrnoException, '', 0);
    }).catch((error: unknown) => {
      callback(error as NodeJS.ErrnoException, '', 0);
    });
  };

  const requestOptions: RequestOptions = {
    method: 'POST',
    protocol: destination.protocol,
    hostname: destination.hostname,
    port: destination.port,
    path: target.pathname,
    agent: false,
    lookup: lookup as unknown as RequestOptions['lookup'],
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'content-length': String(payload.length),
      ...(options.credential && target.origin === destination.origin ? { authorization: `Bearer ${options.credential}` } : {}),
    },
  };
  const send = destination.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise<unknown>((resolveRequest, rejectRequest) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (error: ProviderRequestError | undefined, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) rejectRequest(error); else resolveRequest(value);
    };
    const request = send(requestOptions, (response: IncomingMessage) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.resume();
        request.destroy();
        finish(new ProviderRequestError('REDIRECT_REFUSED', `Provider answered with a redirect (status ${status}); redirects are not followed`, status));
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        finish(new ProviderRequestError('HTTP_STATUS', `Provider request failed (status ${status})`, status));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          request.destroy();
          finish(new ProviderRequestError('RESPONSE_TOO_LARGE', 'Provider response exceeded the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', () => finish(new ProviderRequestError('NETWORK', 'Provider response was interrupted')));
      response.on('end', () => {
        try {
          finish(undefined, JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch {
          finish(new ProviderRequestError('INVALID_RESPONSE', 'Provider response was not valid JSON'));
        }
      });
    });
    timer = setTimeout(() => {
      request.destroy();
      finish(new ProviderRequestError('TIMEOUT', `Provider request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    request.on('error', (error: unknown) => {
      if (error instanceof ProviderRequestError) { finish(error); return; }
      const code = (error as { code?: unknown }).code;
      finish(new ProviderRequestError('NETWORK', `Provider request failed (${typeof code === 'string' ? code : 'network error'})`));
    });
    request.end(payload);
  });
}

/**
 * Restates a provider failure for callers. It keeps the status or the error code and never adds the response
 * body, headers or credential, so the message is safe for logs and model-visible diagnostics.
 */
export function providerFailure(label: string, error: unknown): Error {
  if (error instanceof ProviderRequestError) {
    return new Error(error.code === 'HTTP_STATUS' ? `${label} (${error.status ?? 0})` : `${label}: ${error.message}`);
  }
  return new Error(`${label}: unexpected error`);
}
