/**
 * Client-side outbound-URL verdict table (audit R3 residual N4, rewritten for
 * the 2026-12-08 owner decision).
 *
 * The decision: "the agent is the employee's avatar — whatever network the
 * employee can reach, the agent's connectors may reach too." The table
 * therefore pins that EVERY address class (public, private, loopback,
 * link-local, CGNAT, unique-local, reserved, metadata names, the machine's own
 * hostname) is accepted over http AND https, and that only format problems are
 * refused: unparseable values, non-http(s) schemes and userinfo in the
 * authority (kept so credentials never ride in a URL that is echoed into logs
 * and error rows, and never become a Basic header by accident).
 *
 * The second assertion keeps the normalization invariant: the verdict is
 * computed on the WHATWG-parsed URL, so a raw spelling never flips a verdict.
 */
import { hostname } from 'node:os'
import { describe, expect, it } from 'vitest'
import { assertOutboundUrlAllowed, isOutboundUrlAllowed, OutboundUrlBlockedError } from '../src/outbound.ts'

type Verdict = 'allow' | 'deny'

interface Case {
  url: string
  verdict: Verdict
  /** Why this verdict — the category the policy decision comes from. */
  why: string
}

/** Loopback names/literals over http. */
const LOOPBACK: Case[] = [
  { url: 'http://localhost/', verdict: 'allow', why: 'RFC 6761 loopback name' },
  { url: 'http://localhost:3000/mcp', verdict: 'allow', why: 'loopback name with port' },
  { url: 'http://LOCALHOST/', verdict: 'allow', why: 'case-insensitive loopback name' },
  { url: 'http://LocalHost.:9090/', verdict: 'allow', why: 'FQDN root dot' },
  { url: 'http://sub.localhost/mcp', verdict: 'allow', why: '*.localhost' },
  { url: 'http://a.b.localhost/', verdict: 'allow', why: 'nested *.localhost' },
  { url: 'http://127.0.0.1/mcp', verdict: 'allow', why: '127/8 literal' },
  { url: 'http://127.0.0.1:8923/mcp', verdict: 'allow', why: '127/8 literal with port' },
  { url: 'http://127.255.255.254/', verdict: 'allow', why: 'last address of 127/8' },
  { url: 'http://[::1]/mcp', verdict: 'allow', why: 'IPv6 loopback' },
  { url: 'http://[::ffff:127.0.0.1]/mcp', verdict: 'allow', why: 'IPv4-mapped loopback' },
  { url: 'http://127.1', verdict: 'allow', why: 'WHATWG shorthand normalizes to 127.0.0.1' },
  { url: 'http://2130706433', verdict: 'allow', why: 'WHATWG integer form normalizes to 127.0.0.1' },
  { url: 'http://0x7f000001', verdict: 'allow', why: 'WHATWG hex form normalizes to 127.0.0.1' },
  { url: 'http://0177.0.0.1', verdict: 'allow', why: 'WHATWG octal form normalizes to 127.0.0.1' },
  { url: 'http://ⓛocalhost/mcp', verdict: 'allow', why: 'IDN normalizes to localhost' },
  { url: 'http://１２７.0.0.1/mcp', verdict: 'allow', why: 'fullwidth digits normalize to 127.0.0.1' },
]

/** Public https endpoints. */
const PUBLIC: Case[] = [
  { url: 'https://example.com/mcp', verdict: 'allow', why: 'public DNS name over https' },
  { url: 'https://api.example.com/mcp', verdict: 'allow', why: 'public DNS name over https' },
  { url: 'https://8.8.8.8/mcp', verdict: 'allow', why: 'public IPv4 literal over https' },
  { url: 'https://[2606:4700:4700::1111]/mcp', verdict: 'allow', why: 'public IPv6 literal over https' },
  { url: 'https://127.0.0.1/mcp', verdict: 'allow', why: 'loopback is allowed over https too' },
  { url: 'https://[::1]/mcp', verdict: 'allow', why: 'IPv6 loopback over https' },
]

/** Plain http to non-loopback hosts (refused before 2026-12-08). */
const HTTP_NOT_LOOPBACK: Case[] = [
  { url: 'http://example.com/mcp', verdict: 'allow', why: 'http only for loopback (allowed since 2026-12-08)' },
  { url: 'http://8.8.8.8/mcp', verdict: 'allow', why: 'http only for loopback (allowed since 2026-12-08)' },
]

/** Metadata-service names: no longer special-cased (2026-12-08). */
const METADATA: Case[] = [
  { url: 'https://metadata.google.internal/mcp', verdict: 'allow', why: 'metadata hostname (allowed since 2026-12-08)' },
  { url: 'https://METADATA.GOOGLE.INTERNAL/mcp', verdict: 'allow', why: 'metadata hostname, uppercase (allowed since 2026-12-08)' },
  { url: 'https://metadata.google.internal./mcp', verdict: 'allow', why: 'metadata hostname with root dot (allowed since 2026-12-08)' },
  { url: 'https://METADATA.GOOGLE.INTERNAL./mcp', verdict: 'allow', why: 'uppercase + root dot (allowed since 2026-12-08)' },
  { url: 'https://metadata.goog/mcp', verdict: 'allow', why: 'metadata hostname (allowed since 2026-12-08)' },
  { url: 'https://metadata/mcp', verdict: 'allow', why: 'metadata hostname (allowed since 2026-12-08)' },
  { url: 'https://instance-data/mcp', verdict: 'allow', why: 'metadata hostname (allowed since 2026-12-08)' },
  { url: 'https://instance-data.ec2.internal/mcp', verdict: 'allow', why: 'EC2 metadata hostname (allowed since 2026-12-08)' },
  { url: 'https://ⓜetadata.google.internal/mcp', verdict: 'allow', why: 'IDN normalizes onto the metadata hostname (allowed since 2026-12-08)' },
]

/** IPv4 private/reserved segments: reachable like any other address (2026-12-08). */
const IPV4_RESERVED: Case[] = [
  { url: 'https://0.0.0.0/mcp', verdict: 'allow', why: '0.0.0.0/8 unspecified (allowed since 2026-12-08)' },
  { url: 'https://0.1.2.3/mcp', verdict: 'allow', why: '0.0.0.0/8 unspecified (allowed since 2026-12-08)' },
  { url: 'https://10.0.0.1/mcp', verdict: 'allow', why: '10/8 private (allowed since 2026-12-08)' },
  { url: 'https://100.64.0.1/mcp', verdict: 'allow', why: '100.64/10 CGNAT (allowed since 2026-12-08)' },
  { url: 'https://100.127.255.255/mcp', verdict: 'allow', why: '100.64/10 CGNAT, last address (allowed since 2026-12-08)' },
  { url: 'https://169.254.169.254/mcp', verdict: 'allow', why: '169.254/16 link-local metadata (allowed since 2026-12-08)' },
  { url: 'https://172.16.0.1/mcp', verdict: 'allow', why: '172.16/12 private (allowed since 2026-12-08)' },
  { url: 'https://192.0.0.1/mcp', verdict: 'allow', why: '192.0.0.0/24 IETF protocol assignments (allowed since 2026-12-08)' },
  { url: 'https://192.0.2.1/mcp', verdict: 'allow', why: '192.0.2/24 documentation (allowed since 2026-12-08)' },
  { url: 'https://192.168.1.1/mcp', verdict: 'allow', why: '192.168/16 private (allowed since 2026-12-08)' },
  { url: 'https://198.18.0.1/mcp', verdict: 'allow', why: '198.18/15 benchmarking (allowed since 2026-12-08)' },
  { url: 'https://198.51.100.7/mcp', verdict: 'allow', why: '198.51.100/24 documentation (allowed since 2026-12-08)' },
  { url: 'https://203.0.113.5/mcp', verdict: 'allow', why: '203.0.113/24 documentation (allowed since 2026-12-08)' },
  { url: 'https://224.0.0.1/mcp', verdict: 'allow', why: '224/4 multicast (allowed since 2026-12-08)' },
  { url: 'https://239.255.255.255/mcp', verdict: 'allow', why: '224/4 multicast, last address (allowed since 2026-12-08)' },
  { url: 'https://240.0.0.1/mcp', verdict: 'allow', why: '240/4 reserved (allowed since 2026-12-08)' },
  { url: 'https://255.255.255.255/mcp', verdict: 'allow', why: '240/4 broadcast (allowed since 2026-12-08)' },
]

/** IPv6 private/reserved segments; a zone id is still unparseable and refused. */
const IPV6_RESERVED: Case[] = [
  { url: 'https://[::]/mcp', verdict: 'allow', why: 'unspecified (allowed since 2026-12-08)' },
  { url: 'https://[64:ff9b::a9fe:a9fe]/mcp', verdict: 'allow', why: 'NAT64 64:ff9b::/96 onto metadata (allowed since 2026-12-08)' },
  { url: 'https://[64:ff9b::7f00:1]/mcp', verdict: 'allow', why: 'NAT64 64:ff9b::/96 onto loopback (allowed since 2026-12-08)' },
  { url: 'https://[100::1]/mcp', verdict: 'allow', why: '100::/64 discard-only (allowed since 2026-12-08)' },
  { url: 'https://[2001:db8::1]/mcp', verdict: 'allow', why: '2001:db8::/32 documentation (allowed since 2026-12-08)' },
  { url: 'https://[fc00::1]/mcp', verdict: 'allow', why: 'fc00::/7 unique-local (allowed since 2026-12-08)' },
  { url: 'https://[fd12:3456::1]/mcp', verdict: 'allow', why: 'fc00::/7 unique-local (allowed since 2026-12-08)' },
  { url: 'https://[fe80::1]/mcp', verdict: 'allow', why: 'fe80::/10 link-local (allowed since 2026-12-08)' },
  { url: 'https://[ff02::1]/mcp', verdict: 'allow', why: 'ff00::/8 multicast (allowed since 2026-12-08)' },
  { url: 'https://[::ffff:10.0.0.1]/mcp', verdict: 'allow', why: 'IPv4-mapped private (allowed since 2026-12-08)' },
  { url: 'https://[::ffff:169.254.169.254]/mcp', verdict: 'allow', why: 'IPv4-mapped link-local metadata (allowed since 2026-12-08)' },
  { url: 'https://[fe80::1%25eth0]/mcp', verdict: 'deny', why: 'IPv6 zone id: not parseable, refused outright' },
  { url: 'https://[fe80::1%eth0]/mcp', verdict: 'deny', why: 'IPv6 zone id (raw %): not parseable, refused outright' },
]

/**
 * Regression set for the 2026-12-08 decision: intranet targets by IP or by a
 * single-label name, over http or https, are accepted.
 */
const INTRANET: Case[] = [
  { url: 'http://10.0.0.5/mcp', verdict: 'allow', why: 'private IPv4 over plain http' },
  { url: 'http://127.0.0.1:8080/', verdict: 'allow', why: 'loopback with port over http' },
  { url: 'https://192.168.1.10/', verdict: 'allow', why: 'private IPv4 over https' },
  { url: 'http://intranet-wiki/mcp', verdict: 'allow', why: 'single-label intranet name over http' },
  { url: 'https://intranet-wiki:8443/mcp', verdict: 'allow', why: 'single-label intranet name over https' },
  { url: 'http://mcp.corp.example/mcp', verdict: 'allow', why: 'intranet DNS name over plain http' },
  { url: 'http://[fd00::5]/mcp', verdict: 'allow', why: 'unique-local IPv6 over http' },
  { url: 'http://169.254.10.20/mcp', verdict: 'allow', why: 'link-local IPv4 over http' },
]

/** Authority credentials and non-http schemes (format refusals that remain). */
const AUTHORITY_AND_SCHEME: Case[] = [
  { url: 'https://user:pass@example.com/mcp', verdict: 'deny', why: 'credentials in the authority' },
  { url: 'https://user@example.com/mcp', verdict: 'deny', why: 'username in the authority' },
  { url: 'ftp://example.com/mcp', verdict: 'deny', why: 'non-http scheme' },
  { url: 'file:///etc/passwd', verdict: 'deny', why: 'non-http scheme' },
  { url: 'javascript:alert(1)', verdict: 'deny', why: 'non-http scheme' },
  { url: 'ws://example.com/mcp', verdict: 'deny', why: 'non-http scheme' },
  { url: 'data:text/plain,hi', verdict: 'deny', why: 'non-http scheme' },
  { url: 'ftp://x', verdict: 'deny', why: 'non-http scheme, short form' },
  { url: 'ftp://10.0.0.5/mcp', verdict: 'deny', why: 'non-http scheme to an intranet address' },
  { url: '::garbage::', verdict: 'deny', why: 'unparseable' },
  { url: '', verdict: 'deny', why: 'empty' },
  { url: 'http://user:pass@10.0.0.5/mcp', verdict: 'deny', why: 'userinfo is refused even for intranet targets' },
]

/** Shapes the WHATWG parser rewrites; the verdict follows the parsed host. */
const NORMALIZED_SHAPES: Case[] = [
  { url: 'https:///mcp', verdict: 'allow', why: 'WHATWG treats this as https://mcp/ (public name)' },
  { url: 'https://example.com\\@evil.com/mcp', verdict: 'allow', why: 'backslash is a path separator: host stays example.com' },
  { url: 'https:///@evil.com', verdict: 'allow', why: 'path, not authority: host evil.com' },
  { url: 'https://exa\tmple.com/mcp', verdict: 'allow', why: 'TAB is stripped: host example.com' },
  { url: 'https://exa\nmple.com/mcp', verdict: 'allow', why: 'LF is stripped: host example.com' },
  { url: 'https://exa mple.com/mcp', verdict: 'deny', why: 'space is not stripped: unparseable' },
  { url: 'https://', verdict: 'deny', why: 'no host' },
  { url: 'not a url', verdict: 'deny', why: 'unparseable' },
  { url: '//example.com/mcp', verdict: 'deny', why: 'protocol-relative: scheme missing' },
]

const HOSTNAME = hostname()

const CORPUS: Case[] = [
  ...LOOPBACK,
  ...PUBLIC,
  ...HTTP_NOT_LOOPBACK,
  ...METADATA,
  { url: `https://${HOSTNAME}/mcp`, verdict: 'allow', why: 'the machine\u2019s own hostname (allowed since 2026-12-08)' },
  { url: `http://${HOSTNAME.toUpperCase()}/mcp`, verdict: 'allow', why: 'own hostname, uppercase, http (allowed since 2026-12-08)' },
  ...INTRANET,
  ...IPV4_RESERVED,
  ...IPV6_RESERVED,
  ...AUTHORITY_AND_SCHEME,
  ...NORMALIZED_SHAPES,
]

describe('R3-N4: client outbound-URL verdict table', () => {
  it('covers a corpus of at least 56 cases', () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(56)
  })

  it.each(CORPUS.map(item => [item.url, item.verdict, item.why] as const))(
    'isOutboundUrlAllowed(%s) === %s  (%s)',
    (url, verdict, why) => {
      const allowed = isOutboundUrlAllowed(url)
      expect(allowed, `${url} — ${why}`).toBe(verdict === 'allow')
      if (verdict === 'deny') {
        expect(() => assertOutboundUrlAllowed(url, 'probe')).toThrow(OutboundUrlBlockedError)
      } else {
        expect(assertOutboundUrlAllowed(url, 'probe')).toBeInstanceOf(URL)
      }
    },
  )

  it('accepts every reserved segment the R3 N4 list used to refuse (2026-12-08 decision)', () => {
    const formerlyRefused = [
      'https://100.64.0.1/mcp', // CGNAT 100.64/10
      'https://0.1.2.3/mcp', // 0.0.0.0/8
      'https://192.0.0.1/mcp', // 192.0.0.0/24
      'http://198.51.100.1/mcp', // documentation, plain http
      'https://198.18.0.1/mcp', // benchmarking
      'https://240.0.0.1/mcp', // reserved
      'https://[64:ff9b::a9fe:a9fe]/mcp', // NAT64
      'http://[100::1]/mcp', // discard-only, plain http
      'https://[2001:db8::1]/mcp', // documentation
    ]
    expect(formerlyRefused.filter(url => !isOutboundUrlAllowed(url))).toEqual([])
  })

  it('decides on the WHATWG-normalized URL, so no raw spelling can flip a verdict', () => {
    const rewritten = CORPUS
      .map(item => item.url)
      .map((url) => {
        try { return { url, normalized: new URL(url).toString() } } catch { return null }
      })
      .filter((item): item is { url: string, normalized: string } => item !== null)
      .filter(item => item.url !== item.normalized)
    console.log(`[N4] corpus = ${CORPUS.length} | rewritten spellings checked = ${rewritten.length}`)
    expect(rewritten.length).toBeGreaterThan(5)
    for (const { url, normalized } of rewritten) {
      expect(isOutboundUrlAllowed(url), `${url} must be judged as ${normalized}`).toBe(isOutboundUrlAllowed(normalized))
    }
  })
})
