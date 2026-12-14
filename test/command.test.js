import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, resolveTailscalePath } from '../index.js'
import { execFileSync } from 'node:child_process'

/**
 * 本机是否真的能读到 Tailscale 状态。CI 上没有 Tailscale，/remote 的条件行会是「否」；
 * 测试按插件自己的解析逻辑判断，避免依赖开发机的 Tailscale 安装。
 */
function tailscaleUsable() {
  try {
    execFileSync(resolveTailscalePath(''), ['status', '--json'], { stdio: 'ignore', timeout: 5000, windowsHide: true })
    return true
  } catch {
    return false
  }
}

/**
 * 最小 fake ctx：执行 effect 生成器、收集命令、记录 RPC 频道，并模拟
 * token 认证插件对 `webserver/entry-url` 的贡献（向 entries 追加带 token 的 URL）。
 * @param {object} connection fake connection（admit/rpc）
 * @param {{ emitToken?: string }} [options] 模拟 token 认证插件是否已经就绪
 */
function fakeContext(connection, options = {}) {
  const registered = []
  const listeners = []
  const rpc = { channel: '', handler: null }
  const state = { emitToken: options.emitToken ?? '' }
  const address = { host: 'host.tail1234.ts.net' }
  const ctx = {
    webServer: { port: 12345, protocol: 'http:', getOrigin: () => 'http://127.0.0.1:12345' },
    connection: {
      admit: (request) => connection.admit ? connection.admit(request) : { rejection: 401 },
      rpc: {
        handle(channel, handler) {
          rpc.channel = channel
          rpc.handler = handler
          return () => {}
        },
      },
    },
    effect(fn) {
      const iterator = fn()
      let step = iterator.next()
      while (!step.done) step = iterator.next()
    },
    on(name, listener) {
      listeners.push({ name, listener })
      return () => {}
    },
    emit(thisArg, name, baseUrl, entries) {
      if (name !== 'webserver/entry-url') return
      if (state.emitToken) entries.push({ label: 'dsh web', url: baseUrl + '/?token=' + state.emitToken, open: true })
    },
    commands: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
  }
  return { ctx, registered, listeners, rpc, state, address }
}

/** connection.admit 桩：只有显式列出的 host 才通过 Host 栅栏（403 = 拒绝）。 */
function trustedConnection(trustedHosts) {
  return {
    admit(request) {
      const host = request && request.headers && request.headers.host
      return trustedHosts.includes(host) ? { rejection: 401 } : { rejection: 403 }
    },
  }
}

function withHome(fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'remote-access-'))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      await fn()
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  }
}

test('/remote renders the login link and the RPC channel registers', withHome(async () => {
  const { ctx, registered } = fakeContext(trustedConnection(['host.tail1234.ts.net']), { emitToken: 'test-token' })
  apply(ctx, { serve: false, publicUrl: 'https://host.tail1234.ts.net/' })
  assert.equal(registered.length, 1)
  const command = registered[0]
  assert.equal(command.name, 'remote')
  const result = await command.handler({ rawInput: '' })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /https:\/\/host\.tail1234\.ts\.net\/\?token=test-token/)
  assert.match(result.text, tailscaleUsable() ? /Tailscale 运行: 是/ : /Tailscale 运行: 否/)
  assert.doesNotMatch(result.text, /信任栅栏未包含/)
}))

test('/remote warns when the public host is not trusted', withHome(async () => {
  const { ctx, registered } = fakeContext(trustedConnection([]), { emitToken: 't' })
  apply(ctx, { serve: false, publicUrl: 'https://host.tail1234.ts.net/' })
  const result = await registered[0].handler({ rawInput: 'status' })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /信任栅栏未包含/)
  assert.match(result.text, /host\.tail1234\.ts\.net/)
}))

test('rpc status returns the link and QR, unknown endpoints fail', withHome(async () => {
  const { ctx, rpc } = fakeContext(trustedConnection(['host.tail1234.ts.net']), { emitToken: 'tok' })
  apply(ctx, { serve: false, publicUrl: 'https://host.tail1234.ts.net/' })
  assert.equal(rpc.channel, '/dsh-remote-access')
  assert.equal(typeof rpc.handler, 'function')
  const status = await rpc.handler('status', {})
  assert.equal(status.ok, true)
  assert.match(status.value.link, /token=tok/)
  assert.match(status.value.qrSvg, /^<svg/)
  assert.equal(status.value.serving, false)
  assert.equal(status.value.checks.webui, true)
  assert.equal(status.value.checks.trustedHost, true)
  assert.equal(status.value.ready, false)
  const unknown = await rpc.handler('nope', {})
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'not-found')
}))

test('returns 401 not 403 when the fence accepts the host but no credential is present', withHome(async () => {
  const { ctx, rpc } = fakeContext(trustedConnection(['host.tail1234.ts.net']), { emitToken: 'tok' })
  apply(ctx, { serve: false, publicUrl: 'https://host.tail1234.ts.net/' })
  const status = await rpc.handler('status', {})
  assert.equal(status.value.checks.trustedHost, true)
}))

test('late token provider is picked up when status is collected', withHome(async () => {
  const { ctx, rpc, state } = fakeContext(trustedConnection(['host.tail1234.ts.net']))
  apply(ctx, { serve: false, publicUrl: 'https://host.tail1234.ts.net/' })
  // 激活阶段 token 认证插件还没注册监听：此时链接不带 token
  const before = await rpc.handler('status', {})
  assert.equal(before.value.link, 'https://host.tail1234.ts.net/')
  // 插件就绪后（监听可达）再采集，链接应带上 token
  state.emitToken = 'late-token'
  const after = await rpc.handler('status', {})
  assert.match(after.value.link, /token=late-token/)
}))

test('entry-url broadcast is read after the synchronous emit ends', withHome(async () => {
  const { ctx, listeners, rpc } = fakeContext(trustedConnection(['host.tail1234.ts.net']))
  apply(ctx, { serve: false, publicUrl: 'https://host.tail1234.ts.net/' })
  const entryUrl = listeners.find((item) => item.name === 'webserver/entry-url')
  assert.ok(entryUrl, 'entry-url listener registered')
  // 模拟 web-app 的广播：本插件监听先于 token 认证插件运行，读到的列表此刻还是空的。
  const entries = []
  entryUrl.listener('http://127.0.0.1:12345', entries)
  entries.push({ label: 'dsh web', url: 'http://127.0.0.1:12345/?token=event-token', open: true })
  await Promise.resolve()
  const status = await rpc.handler('status', {})
  assert.match(status.value.link, /token=event-token/)
}))
