/**
 * dsh-plugin-remote-access
 *
 * 通过 Tailscale 远程操控本机 DSH：把运行中的 Web UI 暴露给本人 tailnet。
 * 提供：
 * - /remote 命令（链接、启停、自检）
 * - Connection RPC /dsh-remote-access（设置页：条件自检、登录链接、二维码、Serve 开关）
 *
 * 设计边界：
 * - 网页服务仍只绑 loopback；外部入口只有 Tailscale（WireGuard，仅 tailnet）。
 * - 链接与二维码含登录 token，等同凭证，只在本人设备上使用。
 * - 不修改 DSH 认证实现：token 取自 token 认证插件经 `webserver/entry-url` 贡献的
 *   入口 URL（0.2.2-rc.2 起由 @deepseek-ai/dsh-host-authentication-token 生成），
 *   trustedHosts 由 cordis.patch.yml 注入（见 README）。
 */
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import qrcode from './lib/vendor/qrcode.mjs'

export const name = 'dsh-plugin-remote-access'
export const VERSION = '0.4.3'
// connection.admit 内部经 associate 访问 connection.authentication，调用方必须同时注入该子服务。
export const inject = ['commands', 'webServer', 'connection', 'connection.authentication']
export const RPC_CHANNEL = '/dsh-remote-access'

export const DEFAULTS = {
  serve: true,
  servePort: 443,
  publicUrl: '',
  tailscalePath: '',
  statusTimeoutMs: 5000,
}

export function effectiveConfig(raw) {
  const merged = { ...DEFAULTS, ...(raw ?? {}) }
  const servePort = Number(merged.servePort)
  const statusTimeoutMs = Number(merged.statusTimeoutMs)
  return {
    serve: merged.serve !== false,
    servePort: Number.isFinite(servePort) && servePort > 0 ? servePort : DEFAULTS.servePort,
    publicUrl: String(merged.publicUrl || '').trim(),
    tailscalePath: String(merged.tailscalePath || '').trim(),
    statusTimeoutMs: Number.isFinite(statusTimeoutMs) && statusTimeoutMs > 0 ? statusTimeoutMs : DEFAULTS.statusTimeoutMs,
  }
}

/** 按平台与配置解析 tailscale 可执行文件；找不到时返回 'tailscale' 交给 PATH。 */
export function resolveTailscalePath(configured) {
  const candidates = [
    configured,
    process.env.DSH_TAILSCALE_PATH,
    'C:/Program Files/Tailscale/tailscale.exe',
    'C:/Program Files (x86)/Tailscale/tailscale.exe',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/usr/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/opt/homebrew/bin/tailscale',
  ].filter((value) => typeof value === 'string' && value.length > 0)
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {}
  }
  return 'tailscale'
}

/** 从 tailscale status --json 里取本机 MagicDNS 名，拼出默认公网前缀。 */
export function derivePublicUrl(status) {
  const dnsName = status?.Self?.DNSName
  if (typeof dnsName !== 'string' || dnsName.length === 0) return ''
  return 'https://' + dnsName.replace(/\.+$/, '') + '/'
}

/** 从宿主公布的入口 URL 列表里取出本进程登录 token（无 token 返回空串）。 */
export function tokenFromEntries(entries) {
  if (!Array.isArray(entries)) return ''
  const tokenOf = (entry) => {
    try {
      const url = new URL(String(entry?.url ?? ''))
      return url.searchParams.get('token') ?? ''
    } catch {
      return ''
    }
  }
  const preferred = entries.find((entry) => entry && entry.label === 'dsh web')
  return tokenOf(preferred) || entries.map(tokenOf).find((value) => value.length > 0) || ''
}

/** 用进程登录 token 拼出 tailnet 可用的登录链接；token 尚未产生时退化为裸地址。 */
export function buildLoginLink(publicUrl, token) {
  const root = String(publicUrl || '').replace(/\/+$/, '') + '/'
  const secret = typeof token === 'string' ? token : ''
  if (secret.length === 0) return root
  return root + '?token=' + encodeURIComponent(secret)
}

/** 登录链接的二维码（内联 SVG）；失败时返回空串，设置页会隐藏图片。 */
export function buildQrSvg(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  try {
    const qr = qrcode(0, 'M')
    qr.addData(text)
    qr.make()
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
  } catch {
    return ''
  }
}

/** 读一次 tailscale status；失败返回 undefined，不抛出。 */
export function readTailscaleStatus(tailscalePath, timeoutMs) {
  try {
    const stdout = execFileSync(tailscalePath, ['status', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

/** 读一次 tailscale serve status 文本；未配置时返回空串。 */
export function readServeStatusText(tailscalePath, timeoutMs) {
  try {
    return execFileSync(tailscalePath, ['serve', 'status'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return ''
  }
}

/** 解析 serve status：是否映射到当前 web 端口、是否 https、映射的主机名。 */
export function parseServeStatus(text, appPort) {
  const source = typeof text === 'string' ? text : ''
  const targetPattern = new RegExp('proxy\\s+http://127\\.0\\.0\\.1:' + Number(appPort) + '(?:\\b|$)')
  const httpsMatch = /https:\/\/([A-Za-z0-9._-]+)/.exec(source)
  return {
    mapped: targetPattern.test(source),
    https: httpsMatch !== null,
    host: httpsMatch === null ? '' : httpsMatch[1],
  }
}

/**
 * 浏览器信任栅栏是否接受该 authority。0.2.2-rc.2 起 connection 不再暴露
 * trustedHosts，改为用 `connection.admit` 的 Host 栅栏探测：带该 Host 的空请求
 * 若被栅栏拒绝返回 403，能通过栅栏则进入凭据校验（无 cookie 时为 401/503）。
 * @returns {boolean}
 */
export function isTrustedHost(connection, host) {
  if (typeof host !== 'string' || host.length === 0) return false
  try {
    if (connection && typeof connection.admit === 'function') {
      const admission = connection.admit({ headers: { host } })
      return admission !== undefined && admission.rejection !== 403
    }
    const trusted = Array.isArray(connection?.trustedHosts) ? connection.trustedHosts : []
    return trusted.some((entry) => String(entry).split(':')[0].toLowerCase() === host.toLowerCase())
  } catch {
    return false
  }
}

/** 自检：浏览器信任栅栏是否包含公网主机名。 */
export function trustHint(connection, publicUrl) {
  try {
    const host = new URL(publicUrl).hostname
    if (isTrustedHost(connection, host)) return ''
    return '提示：浏览器信任栅栏未包含 ' + host + '，远程页面会被 403 拒绝；在 profile 的 cordis.patch.yml 里把该主机名加入 connection.trustedHosts（或设置 DSH_REMOTE_TRUSTED_HOSTS）。'
  } catch {
    return ''
  }
}

/**
 * 端到端验证：从本机经 Tailscale 公网名做一次真实登录，确认 token 交换、
 * cookie 颁发和 WebUI 加载都成功。带 cookie 的第二次请求证明手机/平板走同一条路也能用。
 * @returns {Promise<{ok:boolean, reason:string, steps:object}>}
 */
export async function verifyRemote(options, fetchImpl) {
  const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined)
  const publicUrl = String(options?.publicUrl || '').replace(/\/+$/, '') + '/'
  const tokenUrl = String(options?.tokenUrl || '')
  const timeoutMs = Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 6000
  const steps = { tokenExchange: false, cookieIssued: false, webuiLoad: false }
  if (typeof doFetch !== 'function') return { ok: false, reason: '运行时不支持 fetch，无法做端到端验证。', steps }
  if (!tokenUrl) return { ok: false, reason: '登录地址未生成。', steps }
  const signal = AbortSignal.timeout(timeoutMs)
  let first
  try {
    first = await doFetch(tokenUrl, { redirect: 'manual', signal })
  } catch (error) {
    return { ok: false, reason: '经 Tailscale 访问登录地址失败：' + String(error?.message ?? error), steps }
  }
  if (![302, 303, 307].includes(first.status)) {
    return { ok: false, reason: '登录地址返回 HTTP ' + first.status + '（token 可能已失效或服务未就绪）。', steps }
  }
  steps.tokenExchange = true
  let setCookie = []
  try {
    setCookie = typeof first.headers.getSetCookie === 'function' ? first.headers.getSetCookie() : [first.headers.get('set-cookie')].filter(Boolean)
  } catch {
    setCookie = []
  }
  const cookie = setCookie.length > 0 ? String(setCookie[0]).split(';', 1)[0] : ''
  if (!cookie) return { ok: false, reason: '登录地址未颁发浏览器 cookie（认证流程异常）。', steps }
  steps.cookieIssued = true
  let second
  try {
    second = await doFetch(publicUrl, { headers: cookie ? { cookie } : {}, signal })
  } catch (error) {
    return { ok: false, reason: '用登录 cookie 加载 WebUI 失败：' + String(error?.message ?? error), steps }
  }
  if (!second.ok) return { ok: false, reason: '用登录 cookie 加载 WebUI 返回 HTTP ' + second.status + '。', steps }
  let html = ''
  try { html = await second.text() } catch {}
  if (!html.includes('__DSH_BOOT__') && !html.includes('id="root"')) {
    return { ok: false, reason: 'WebUI 页面内容异常（未找到启动载荷）。', steps }
  }
  steps.webuiLoad = true
  return { ok: true, reason: '', steps }
}

/** 设置页 / RPC 共用的状态载荷；checks 是远程操控的前置条件清单。 */
export function statusPayload(input) {
  const link = typeof input?.link === 'string' ? input.link : ''
  const publicUrl = typeof input?.publicUrl === 'string' ? input.publicUrl : ''
  const checks = input?.checks && typeof input.checks === 'object' ? input.checks : {}
  const normalizedChecks = {
    webui: checks.webui === true,
    tailscaleRunning: checks.tailscaleRunning === true,
    online: checks.online === true,
    magicDns: checks.magicDns === true,
    trustedHost: checks.trustedHost === true,
    serveMapped: checks.serveMapped === true,
    verified: checks.verified === true,
    https: checks.https === true,
  }
  const ready = normalizedChecks.webui && normalizedChecks.tailscaleRunning && normalizedChecks.online
    && normalizedChecks.magicDns && normalizedChecks.trustedHost && normalizedChecks.serveMapped
    && normalizedChecks.verified
  return {
    version: VERSION,
    link,
    publicUrl,
    qrSvg: typeof input?.qrSvg === 'string' ? input.qrSvg : '',
    servePort: input?.servePort,
    serving: input?.serving === true,
    appPort: input?.appPort,
    host: typeof input?.host === 'string' ? input.host : '',
    checks: normalizedChecks,
    verifyReason: typeof input?.verifyReason === 'string' ? input.verifyReason : '',
    ready,
  }
}

function runTailscale(tailscalePath, args, log) {
  return new Promise((resolve) => {
    try {
      execFile(tailscalePath, args, { windowsHide: true }, (error, _stdout, stderr) => {
        if (error) log('tailscale ' + args.join(' ') + ' failed: ' + (stderr || error.message))
        else log('tailscale ' + args.join(' '))
        resolve(!error)
      })
    } catch (error) {
      log('tailscale spawn failed: ' + (error?.message ?? error))
      resolve(false)
    }
  })
}

function writeBootstrapFile(link, log) {
  try {
    const dir = join(process.env.DSH_HOME || '.', 'remote-access')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'url.txt'), link + '\n', 'utf8')
  } catch (error) {
    log('bootstrap file failed: ' + (error?.message ?? error))
  }
}

// ---- Connection RPC transport ----

function rpcFailure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/**
 * 注册带认证的插件 RPC 频道。0.2.2-rc.2 起浏览器传输由
 * `connection.rpc.handle` 承担，它注册的 prefix 路由自带 Host/Origin 与凭据
 * 栅栏，因此不再需要 webServer 路由回退，也不再使用已移除的 requestRejection。
 * @returns {{mode: 'channel'|'failed', dispose: () => void}}
 */
function installRpc(connection, channel, handler, log) {
  try {
    const rpc = connection && connection.rpc
    if (rpc && typeof rpc.handle === 'function') {
      const registration = rpc.handle(channel, handler)
      log('rpc channel registered via connection.rpc.handle')
      return {
        mode: 'channel',
        dispose: () => { try { if (typeof registration === 'function') Promise.resolve(registration()).catch(() => {}) } catch {} },
      }
    }
    log('connection.rpc.handle unavailable; RPC channel not registered')
  } catch (error) {
    log('connection.rpc.handle failed: ' + (error?.message ?? error))
  }
  return { mode: 'failed', dispose: () => {} }
}

/** 读取当前 Web UI 监听端口；尚未开始监听时返回 0。 */
export function resolveAppPort(webServer) {
  const port = Number(webServer?.port)
  if (Number.isFinite(port) && port > 0) return port
  try {
    const origin = webServer?.getOrigin?.()
    if (typeof origin === 'string') {
      const parsed = new URL(origin)
      if (parsed.port) return Number(parsed.port)
    }
  } catch {}
  return 0
}

export function apply(ctx, rawConfig) {
  const config = effectiveConfig(rawConfig)
  const log = (text) => console.log('[remote-access] ' + text)
  /**
   * 本进程登录 token；由 token 认证插件在组合就绪后经 `webserver/entry-url`
   * 公布，激活阶段尚不存在。未拿到前链接退化为裸地址，端到端验证会如实失败。
   */
  let loginToken = ''
  let lastBootstrapLink = ''
  ctx.effect(function* () {
    const webServer = ctx.webServer
    const connection = ctx.connection
    const appPort = resolveAppPort(webServer)
    const tailscalePath = resolveTailscalePath(config.tailscalePath)

    const initialStatus = readTailscaleStatus(tailscalePath, config.statusTimeoutMs)
    const publicUrl = () => config.publicUrl || derivePublicUrl(initialStatus)
    const link = () => buildLoginLink(publicUrl(), loginToken)

    /**
     * `webserver/entry-url` 是同步收集事件：监听方把入口 URL 追加到数组。
     * 主动放一次空列表即可让 token 认证插件现算入口 URL，不必依赖启动时的
     * 那一次广播（插件行可能晚于广播激活）。
     */
    const captureToken = () => {
      if (loginToken.length > 0) return loginToken
      try {
        const entries = []
        ctx.emit(webServer, 'webserver/entry-url', 'http://127.0.0.1:' + appPort, entries)
        const token = tokenFromEntries(entries)
        if (token.length > 0) {
          loginToken = token
          log('login token captured from the webserver entry URL')
        }
      } catch (error) {
        log('entry URL collection failed: ' + (error?.message ?? error))
      }
      return loginToken
    }

    /** 拿到 token 后（以及宿主状态变化后）把登录链接写入引导文件。 */
    const writeBootstrap = () => {
      if (loginToken.length === 0) return
      const current = link()
      if (current === lastBootstrapLink) return
      lastBootstrapLink = current
      writeBootstrapFile(current, log)
    }
    if (typeof ctx.on === 'function') {
      yield ctx.on('webserver/entry-url', (_baseUrl, entries) => {
        if (loginToken.length > 0) return
        // 监听顺序不保证：本行可能先于 token 认证插件注册，同步读到的列表还是空的。
        // 等本次同步广播结束后再读，列表此时已被所有监听方填满。
        queueMicrotask(() => {
          const token = tokenFromEntries(entries)
          if (token.length === 0 || token === loginToken) return
          loginToken = token
          log('login token captured from the webserver entry URL')
          writeBootstrap()
        })
      })
    }
    captureToken()
    writeBootstrap()
    log('web UI port ' + appPort + '; login link is written to $DSH_HOME/remote-access/url.txt once the token is published')

    let serving = config.serve
    const enable = async () => {
      const ok = await runTailscale(tailscalePath, ['serve', '--bg', '--https=' + config.servePort, 'http://127.0.0.1:' + appPort], log)
      serving = ok
      return ok
    }
    const disable = async () => {
      const ok = await runTailscale(tailscalePath, ['serve', '--https=' + config.servePort, 'off'], log)
      if (ok) serving = false
      return ok
    }
    if (serving) enable()
    yield () => disable()

    /** 每次调用都重新采集条件并做端到端验证，避免设置页显示过期状态。 */
    const collect = async () => {
      const tsStatus = readTailscaleStatus(tailscalePath, config.statusTimeoutMs)
      const dnsName = typeof tsStatus?.Self?.DNSName === 'string' && tsStatus.Self.DNSName.length > 0
        ? tsStatus.Self.DNSName.replace(/\.+$/, '')
        : ''
      const backendRunning = tsStatus?.BackendState === 'Running'
      const online = tsStatus?.Self?.Online === true || (tsStatus?.Self?.Online === undefined && backendRunning)
      const freshPublicUrl = config.publicUrl || derivePublicUrl(tsStatus)
      const host = (() => { try { return new URL(freshPublicUrl).hostname } catch { return dnsName } })()
      const serveStatus = parseServeStatus(readServeStatusText(tailscalePath, config.statusTimeoutMs), appPort)
      captureToken()
      const linkText = buildLoginLink(freshPublicUrl, loginToken)
      writeBootstrap()
      const hint = trustHint(connection, freshPublicUrl)
      const baseChecks = {
        webui: true,
        tailscaleRunning: backendRunning,
        online,
        magicDns: dnsName.length > 0,
        trustedHost: isTrustedHost(connection, host),
        serveMapped: serveStatus.mapped,
        https: serveStatus.https,
      }
      const coreReady = baseChecks.webui && baseChecks.tailscaleRunning && baseChecks.online
        && baseChecks.magicDns && baseChecks.trustedHost && baseChecks.serveMapped
      let verified = false
      let verifyReason = '前置条件未满足，已跳过端到端验证。'
      if (coreReady) {
        const result = await verifyRemote({ publicUrl: freshPublicUrl, tokenUrl: linkText, timeoutMs: config.statusTimeoutMs })
        verified = result.ok
        verifyReason = result.ok ? '' : result.reason
      }
      return statusPayload({
        link: linkText,
        publicUrl: freshPublicUrl,
        qrSvg: buildQrSvg(linkText),
        servePort: config.servePort,
        serving,
        appPort,
        host,
        checks: Object.assign({}, baseChecks, { verified }),
        verifyReason,
        hint,
      })
    }

    const handleRpc = async (endpoint, payload) => {
      if (endpoint === 'status') return { ok: true, value: await collect() }
      if (endpoint === 'serve') {
        const enabled = payload?.enabled === true
        try {
          const ok = enabled ? await enable() : await disable()
          if (!ok) return rpcFailure('serve-failed', 'tailscale serve failed; see app log')
          return { ok: true, value: await collect() }
        } catch (error) {
          return rpcFailure('serve-failed', String(error?.message ?? error))
        }
      }
      return rpcFailure('not-found', 'unknown endpoint: ' + String(endpoint))
    }

    const rpc = installRpc(connection, RPC_CHANNEL, handleRpc, log)
    if (rpc.mode !== 'failed') yield () => rpc.dispose()

    // ---- /remote command ----
    yield ctx.commands.register({
      name: 'remote',
      description: 'Show or toggle the Tailscale remote Web UI link',
      handler: async (invocation) => {
        const arg = String(invocation?.rawInput ?? '').trim().toLowerCase()
        if (arg === '' || arg === 'show' || arg === 'status') {
          const current = await collect()
          const lines = [
            '远程操控（Tailscale）',
            '',
            current.ready ? '条件自检：通过' : '条件自检：未通过',
            '  Web UI 运行中: ' + (current.checks.webui ? '是' : '否'),
            '  Tailscale 运行: ' + (current.checks.tailscaleRunning ? '是' : '否'),
            '  本机在线: ' + (current.checks.online ? '是' : '否'),
            '  MagicDNS: ' + (current.checks.magicDns ? '是' : '否'),
            '  信任栅栏: ' + (current.checks.trustedHost ? '是' : '否'),
            '  serve 映射: ' + (current.checks.serveMapped ? '是' : '否'),
            '  HTTPS: ' + (current.checks.https ? '是' : '否'),
            '',
            current.link,
            '',
            '首次打开带 token 的链接；之后 30 天直接打开：',
            current.publicUrl || '(未配置)',
          ]
          const hint = trustHint(connection, publicUrl())
          if (hint) lines.push('', hint)
          return { kind: 'success', text: lines.join('\n') }
        }
        if (arg === 'on') {
          const ok = await enable()
          return ok
            ? { kind: 'success', text: 'tailscale serve 已开启。' }
            : { kind: 'error', text: 'tailscale serve 开启失败，请查看应用日志。' }
        }
        if (arg === 'off') {
          await disable()
          return { kind: 'success', text: 'tailscale serve 已关闭；本机网页仍可用，tailnet 入口不可达。' }
        }
        return { kind: 'error', text: '用法：/remote、/remote on、/remote off' }
      },
    })
  }, 'dsh-plugin-remote-access lifecycle')
}
