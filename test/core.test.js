import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULTS,
  VERSION,
  buildLoginLink,
  buildQrSvg,
  derivePublicUrl,
  effectiveConfig,
  isTrustedHost,
  parseServeStatus,
  resolveAppPort,
  statusPayload,
  tokenFromEntries,
  trustHint,
  verifyRemote,
} from '../index.js'

/** 只实现 connection.admit 的桩：401 = 已过 Host 栅栏但无凭据，403 = 被栅栏拒绝。 */
function fakeConnection(admission) {
  return { admit: () => admission }
}

test('VERSION is the released patch version', () => {
  assert.equal(VERSION, '0.4.3')
})

test('effectiveConfig merges defaults and coerces values', () => {
  const config = effectiveConfig({ servePort: '8443', serve: 'no', publicUrl: ' https://x/ ' })
  assert.equal(config.servePort, 8443)
  assert.equal(config.serve, true) // only literal false disables
  assert.equal(config.publicUrl, 'https://x/')
  assert.equal(config.statusTimeoutMs, DEFAULTS.statusTimeoutMs)
  assert.equal(effectiveConfig(undefined).servePort, 443)
  assert.equal(effectiveConfig({ serve: false }).serve, false)
})

test('derivePublicUrl reads the MagicDNS name', () => {
  assert.equal(derivePublicUrl({ Self: { DNSName: 'host.tail1234.ts.net.' } }), 'https://host.tail1234.ts.net/')
  assert.equal(derivePublicUrl({ Self: {} }), '')
  assert.equal(derivePublicUrl(undefined), '')
})

test('tokenFromEntries reads the process token from the contributed entry URL', () => {
  assert.equal(tokenFromEntries([
    { label: 'other', url: 'http://127.0.0.1:1/' },
    { label: 'dsh web', url: 'http://127.0.0.1:1/?token=abc', open: true },
  ]), 'abc')
  // falls back to any entry carrying a token when the preferred label is absent
  assert.equal(tokenFromEntries([
    { label: 'custom', url: 'http://127.0.0.1:1/?token=xyz' },
  ]), 'xyz')
  assert.equal(tokenFromEntries([{ label: 'dsh web', url: 'not a url' }]), '')
  assert.equal(tokenFromEntries([]), '')
  assert.equal(tokenFromEntries(undefined), '')
})

test('buildLoginLink keeps the token and trims slashes', () => {
  assert.equal(buildLoginLink('https://h.ts.net/', 'abc'), 'https://h.ts.net/?token=abc')
  assert.equal(buildLoginLink('https://h.ts.net', 'a b'), 'https://h.ts.net/?token=a%20b')
  assert.equal(buildLoginLink('https://h.ts.net', ''), 'https://h.ts.net/')
  assert.equal(buildLoginLink('', 'x'), '/?token=x')
})

test('trustHint probes the browser fence with connection.admit', () => {
  const trusted = fakeConnection({ rejection: 401 })
  const untrusted = fakeConnection({ rejection: 403 })
  assert.equal(trustHint(trusted, 'https://h.ts.net/'), '')
  assert.match(trustHint(untrusted, 'https://h.ts.net/'), /h\.ts\.net/)
  assert.match(trustHint(untrusted, 'https://h.ts.net/'), /403/)
  // an admitted Peer (unreachable with an empty request) also counts as trusted
  assert.equal(isTrustedHost(fakeConnection({ peer: { id: 'p' } }), 'h.ts.net'), true)
  assert.equal(isTrustedHost(untrusted, 'h.ts.net'), false)
  assert.equal(isTrustedHost(untrusted, ''), false)
  assert.equal(trustHint(trusted, 'not a url'), '')
})

test('trustHint keeps the legacy trustedHosts shape working', () => {
  assert.equal(trustHint({ trustedHosts: ['h.ts.net'] }, 'https://h.ts.net/'), '')
  assert.match(trustHint({ trustedHosts: [] }, 'https://h.ts.net/'), /h\.ts\.net/)
})

test('resolveAppPort reads webServer.port with a getOrigin fallback', () => {
  assert.equal(resolveAppPort({ port: 12345 }), 12345)
  assert.equal(resolveAppPort({ getOrigin: () => 'http://127.0.0.1:3080' }), 3080)
  assert.equal(resolveAppPort({ port: 0, getOrigin: () => 'http://127.0.0.1:3080/' }), 3080)
  assert.equal(resolveAppPort({}), 0)
  assert.equal(resolveAppPort(undefined), 0)
})

test('buildQrSvg renders an SVG for a login link', () => {
  const svg = buildQrSvg('https://host.tail1234.ts.net/?token=abc')
  assert.match(svg, /^<svg/)
  assert.ok(svg.includes('rect') || svg.includes('path'))
  assert.equal(buildQrSvg(''), '')
})

test('statusPayload computes readiness from the preflight checks', () => {
  const checks = {
    webui: true,
    tailscaleRunning: true,
    online: true,
    magicDns: true,
    trustedHost: true,
    serveMapped: true,
    verified: true,
    https: true,
  }
  const payload = statusPayload({
    link: 'https://h/?token=t',
    publicUrl: 'https://h/',
    qrSvg: '<svg/>',
    servePort: 443,
    serving: true,
    appPort: 1234,
    host: 'h',
    checks,
  })
  assert.equal(payload.version, VERSION)
  assert.equal(payload.link, 'https://h/?token=t')
  assert.equal(payload.ready, true)
  assert.equal(payload.checks.trustedHost, true)
  const missing = statusPayload({ checks: { ...checks, verified: false } })
  assert.equal(missing.ready, false)
  const empty = statusPayload({})
  assert.equal(empty.ready, false)
  assert.equal(empty.checks.webui, false)
  assert.equal(empty.link, '')
  assert.equal(empty.qrSvg, '')
})

test('parseServeStatus reads the tailnet mapping', () => {
  const text = 'https://host.tail1234.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:64277'
  assert.deepEqual(parseServeStatus(text, 64277), { mapped: true, https: true, host: 'host.tail1234.ts.net' })
  assert.equal(parseServeStatus(text, 58987).mapped, false)
  assert.deepEqual(parseServeStatus('No serve config', 64277), { mapped: false, https: false, host: '' })
})

test('verifyRemote performs the real token exchange and WebUI load', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    if (calls.length === 1) {
      return {
        status: 303,
        headers: {
          getSetCookie: () => ['dsh-auth=abc; Path=/; HttpOnly'],
          get: () => 'dsh-auth=abc; Path=/; HttpOnly',
        },
      }
    }
    return { ok: true, status: 200, text: async () => '<script>window.__DSH_BOOT__={}</script>' }
  }
  const result = await verifyRemote({ publicUrl: 'https://h.tail.ts.net/', tokenUrl: 'https://h.tail.ts.net/?token=t' }, fakeFetch)
  assert.equal(result.ok, true)
  assert.equal(result.steps.tokenExchange, true)
  assert.equal(result.steps.cookieIssued, true)
  assert.equal(result.steps.webuiLoad, true)
  assert.equal(calls[0].init.redirect, 'manual')
  assert.equal(calls[1].init.headers.cookie, 'dsh-auth=abc')
})

test('verifyRemote reports a failed token exchange', async () => {
  const fakeFetch = async () => ({ status: 401, headers: { getSetCookie: () => [], get: () => null } })
  const result = await verifyRemote({ publicUrl: 'https://h.tail.ts.net/', tokenUrl: 'https://h.tail.ts.net/?token=bad' }, fakeFetch)
  assert.equal(result.ok, false)
  assert.equal(result.steps.tokenExchange, false)
  assert.match(result.reason, /401/)
})
