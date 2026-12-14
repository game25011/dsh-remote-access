# Interface

Host-side DSH plugin with a small Web Client half (the settings page).

## Plugin identity

| Field | Value |
|---|---|
| package | `@game25011/dsh-remote-access` |
| dsh-plugin id | `game25011.dsh.remote-access` |
| enabled by | profile bundle (`dsh.bundle.patch`) |
| DSH version | `engines.dsh: ^0.3.0-rc.1` (verified on 0.3.0-rc.1) |

## Injected services

| Service | Use |
|---|---|
| `commands` | registers the `/remote` command (contract `commands.dsh/v1alpha1`) |
| `webServer` | reads `port` (getter) and, as a fallback, `getOrigin()` |
| `connection` | `rpc.handle(channel, handler)` for the settings RPC; `admit(request)` to probe the browser trust fence |
| `connection.authentication` | required by `connection.admit` (its internal lookup is scoped to the caller) |

The plugin does not import host packages. It only uses the injected service objects, so a
`link:` install works from the real source directory.

## Command

```text
/remote          show the login link, the public root and the serve status
/remote status   same as /remote
/remote on       (re)create the tailscale serve mapping
/remote off      remove the tailscale serve mapping
```

Result is a standard `CommandResult`: `{ kind: 'success', text }` or `{ kind: 'error', text }`.

## Activation and teardown (DSH 0.3.0-rc.1 contract)

1. read `webServer.port` (fallback: parse `webServer.getOrigin()`);
2. resolve `tailscale` (config → `DSH_TAILSCALE_PATH` → platform paths → PATH);
3. read `tailscale status --json` once for the MagicDNS name (unless `publicUrl` is configured);
4. obtain the process login token: listen to `webserver/entry-url` and read the first entry URL
   that carries `?token=`. The event is a synchronous collect event, so the plugin also emits an
   empty list itself when it needs the token (activation, `/remote`, status RPC). This works
   regardless of row activation order and never depends on `connection.authenticatedUrl`, which
   0.2.2-rc.2 removed;
5. build the login link: `https://<MagicDNS>/?token=<process token>` (token-less before the
   token is known);
6. persist `$DSH_HOME/remote-access/url.txt` when the token/link is known;
7. if `serve`, run `tailscale serve --bg --https=<servePort> http://127.0.0.1:<port>`;
8. register the settings RPC channel through `connection.rpc.handle`;
9. register the command.

On disposal: `tailscale serve --https=<servePort> off`.

## Configuration

```yaml
- id: remote-access-link
  config:
    serve: true
    servePort: 443
    publicUrl: ''          # default: https://<MagicDNS name>/
    tailscalePath: ''      # default: platform autodetect
    statusTimeoutMs: 5000
```

## Browser trust fence

`cordis.patch.yml` overrides `connection.config.trustedHosts`, merging the invocation
authorities (`ctx.webStartup.trustedHosts`, from `--trusted-host`) with a deployment
environment variable:

```yaml
trustedHosts: !!js "[...ctx.webStartup.trustedHosts, ...(process.env.DSH_REMOTE_TRUSTED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean)]"
```

Set `DSH_REMOTE_TRUSTED_HOSTS`, or override the same row in your own profile patch (applied
after the bundle patch). The DSH browser fence checks Host/Origin before auth; without the host
here the remote page fails with 403.

The self-check no longer reads `connection.trustedHosts` (not part of the 0.3 plugin API). It
calls `connection.admit({ headers: { host } })`: a refused fence answers 403, a trusted Host with
no credential answers 401, so `rejection !== 403` means the Host is accepted.

## Files written

- `$DSH_HOME/remote-access/url.txt` — bootstrap copy of the current login link (contains the
  process token; it is written only locally and never sent anywhere).

## Failure behavior

- tailscale missing or `serve` fails: the plugin logs the error, keeps the Web UI running,
  and `/remote` still prints the link and the failure status.
- no MagicDNS name and no `publicUrl`: the command prints a configuration warning.
- token not published yet: the link degrades to the bare public URL and the end-to-end check
  reports the failure instead of showing a ready state.
- trusted host missing: the command prints a warning with the exact host to add.

## Client half

The Web Client bundle (`lib/client.js`) is a self-contained browser factory registered through
`window.__ModuleLoader__.load({ id: '@game25011/dsh-remote-access', factory })`. It only requires
`react`.

- Registers `settings.section` (id `dsh-remote-access`, order 55, label 远程操控) and
  `settings.section.icon`.
- The page reads the host through `ctx.connection.rpc.call('/dsh-remote-access', endpoint, payload, signal)`
  (client Connection service, unchanged in 0.3).
- Rendering is defensive: a missing `connection.rpc` or a failed call shows an error in the page
  instead of throwing during plugin load.

### RPC endpoints

| endpoint | payload | value |
|---|---|---|
| `status` | `{}` | `{ version, link, publicUrl, qrSvg, servePort, serving, appPort, host, checks, verifyReason, ready }` |
| `serve` | `{ enabled: boolean }` | same shape after applying the toggle; `{ ok:false, error }` on failure |

The `link` and `qrSvg` fields contain the process login token. They are returned only through
the Connection RPC channel registered by `connection.rpc.handle`, which owns the browser
Host/Origin/cookie fence; the page never writes them to storage or logs.

`checks` is the preflight list (`webui`, `tailscaleRunning`, `online`, `magicDns`,
`trustedHost`, `serveMapped`, `verified`, `https`); `ready` is true only when the core checks and
the end-to-end verification pass. The verification performs the real token exchange and loads
the WebUI index through the public URL, so a ready link is known to work from another device.
