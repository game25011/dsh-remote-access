# Test report

- Date: 2026-12-13
- Environment: Windows 11, DSH **0.3.0-rc.1**, Node.js 24.22.3
- Unit command: `node --test test/core.test.js test/command.test.js test/client.test.js`
- Unit result: **21 passed / 0 failed** (21 tests; was 11 before 0.4.3)

| Unit test | Covers |
|---|---|
| effectiveConfig | defaults, string coercion, `serve: false` |
| derivePublicUrl | MagicDNS name parsing, missing name |
| tokenFromEntries | preferred `dsh web` entry, fallback entry, invalid URL, empty input |
| buildLoginLink | token parameter, percent encoding, slash trimming, empty token/public URL |
| trustHint / isTrustedHost | `connection.admit` 401 = trusted, 403 = refused, legacy `trustedHosts` shape, invalid URL |
| resolveAppPort | `webServer.port`, `getOrigin()` fallback, missing webServer |
| buildQrSvg | SVG output for a login link, empty input |
| statusPayload | RPC value shape, defensive defaults |
| parseServeStatus | mapped/unmapped/text formats |
| verifyRemote | real token exchange + cookie + WebUI load, failed exchange |
| /remote renders link | command registration, token link, checks text |
| /remote warns | untrusted-host warning in command output |
| rpc status | status link/QR, trust check, unknown endpoint failure |
| late token provider | token published after activation is picked up on the next status collection |
| entry-url broadcast | a synchronous broadcast is read after it ends (listener order safe) |
| client bundle | module-loader id, `settings.section` + icon registration, `describeError` |

## Integration / UI verification (scratch profiles under `$DSH_HOME/profiles/zt-a-*`)

Harness: `D:\tmp\dshtest\lib\harness.mjs` + `lib/cdp.mjs`; hosts started with the packaged
CLI (`--profile … --no-open --port …`) on dedicated ports 62201–62204 and always stopped with
`stopHost`. Screenshots under `D:\tmp\dshtest\agents\a-remote\screens\`, host logs under
`D:\tmp\dshtest\logs\`.

| # | Profile / port | Composition | Result |
|---|---|---|---|
| 1 | `zt-a-remote-1`…`-5` / 62201–62204 | `dsh-base + dsh-web-app + plugin` | Row activates, no startup issues; logs show `rpc channel registered via connection.rpc.handle` and `login token captured from the webserver entry URL`. |
| 2 | `zt-a-ui-9` / 62201 | same, Tailscale stubbed, `publicUrl` loopback | Settings → 远程操控: checklist all ✓ (incl. end-to-end), 远程入口已就绪, link shows `?token=…` and its token **equals the boot token** (hash match), QR `<img>` rendered 212×212 (data URL, 30 KB). RPC `status` = 200, `version 0.4.3`, `ready: true`, all 8 checks true. 0 page exceptions / 0 console errors. |
| 3 | `zt-a-full-1` / 62204 | **full desktop composition** (desktop bundles minus `@deepseek-ai/dsh-desktop-host`, 23 bundles, desktop `cordis.patch.yml` + test overrides) | Boot up, 0 startup issues; Plugins page row `@game25011/dsh-remote-access` without 异常; plugin detail shows `remote-access-link 运行中`, `当前版本 0.4.3`, `link:D:\smz\dsh-plugins\plugins\remote-access`; settings page checklist all ✓ + QR; RPC `ready: true`; 0 page exceptions. |
| 4 | `zt-a-real-1` / 62203 | same, **real Tailscale** (no stub), `serve: false`, `publicUrl = https://smz.tail8e665e.ts.net/` | Real `tailscale status` read: running/online/MagicDNS ✓; trust fence accepts the MagicDNS host (`connection.trustedHosts` patched) ✓; real `tailscale serve status` has no mapping for this port → `serveMapped: false`, `ready: false`, end-to-end skipped. UI shows ✗ on Serve mapping with the fix hint and **hides** link/QR (by design). 0 page exceptions. |

## `/remote` command

- PASS — host registration: activation log has no command error, and the composer’s slash menu
  lists `remote` with its description (client UI evidence; also confirmed live by the Lead after
  hot-load: plugin page 0 异常, `/remote` in the slash menu).
- PASS — handler output: unit test invokes the registered handler and asserts the rendered text
  (title, check rows, token link, untrusted-host hint); the `status` RPC returns the same values.
- NOT VERIFIED — clicking through the command in a scratch Web UI: the scratch profile’s home
  composer did not create a session (no model/agent host session in that minimal composition),
  so the send never reached command execution. This is a scratch-composition limitation, not a
  plugin error; the handler itself is covered by the unit test and the RPC test.

## Not covered by automated tests / remaining manual steps

- Real tailnet end-to-end login from a phone/tablet (needs a real Serve mapping and a second
  device; the Lead/user should re-run after installing 0.4.3).
- `tailscale serve` enable/disable against the real Tailscale (deliberately not executed in
  tests: it changes the tailnet’s live Serve configuration). In tests the toggle path was
  exercised only through the stub binary / unit-level code.
- Real `HTTPS Certificates` behaviour is only read from the Serve status text.

## Test artifacts

- Unit tests: `test/core.test.js`, `test/command.test.js`, `test/client.test.js`.
- Screenshots: `D:\tmp\dshtest\agents\a-remote\screens\remote-settings-*.png`,
  `full-composition-*.png`, `real-tailscale-*.png`, `plugins-*.png`, `detail-*.png`.
- Logs: `D:\tmp\dshtest\logs\zt-a-*.log`.
