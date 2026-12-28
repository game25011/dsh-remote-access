# Changelog

## 0.4.4 — 2026-12-28

Compatibility release for DSH **0.4.0-rc.1**. No user-facing feature was added.

- `engines.dsh` changed from `^0.3.0-rc.1` to `^0.4.0-rc.1`. The 0.4 upgrade guides were checked against the plugin's surfaces (`webServer`, `connection.admit`, `connection.authentication`, `webserver/entry-url`, `connection.rpc.handle`, commands); none were removed or renamed.
- Verified on DSH 0.4.0-rc.1: scratch Web host with `serve: false` and a harmless `tailscalePath` stub started with no diagnostics, the Settings → 远程操控（Tailscale） page rendered all checks, and console errors were 0; unit tests `node --test test/core.test.js test/command.test.js test/client.test.js` passed 21/21. In the desktop profile the reloaded plugin is active and re-created the real Serve mapping (443 → current Web port, verified with `tailscale serve status`).
- Host and client `VERSION` constants updated to 0.4.4.

## 0.4.3 — 2026-12-14

Compatibility release for DSH **0.3.0-rc.1**: the goal of this version is to keep the plugin
usable after the host upgrade. No user-facing feature was added.

- `connection` service migration (upgrade guides `v0.2.2-rc.2/connection-page-peer` and
  `v0.2.1-alpha.1/web-listener-trust-config`):
  - The login token is now taken from the authenticated entry URL the Host publishes on
    `webserver/entry-url` (contributed by `@deepseek-ai/dsh-host-authentication-token`),
    replacing the removed `connection.authenticatedUrl`. The plugin actively collects the
    entry URL when it needs the token, so row activation order does not matter; before the
    token exists the link degrades to a token-less address and the end-to-end check fails
    honestly instead of showing a fake ready state.
  - The trusted-host self-check probes the browser fence through `connection.admit` (a
    loopback/trusted Host returns 401, a fence refusal returns 403), because
    `connection.trustedHosts` is no longer exposed to plugins. The plugin also injects
    `connection.authentication`, which `admit` needs.
  - The `webServer` prefix-route fallback RPC transport (built on the removed
    `connection.requestRejection`) is deleted; the settings RPC channel always registers
    through `connection.rpc.handle`.
  - The bundle patch merges `--trusted-host` authorities (`ctx.webStartup.trustedHosts`) with
    `DSH_REMOTE_TRUSTED_HOSTS` when it overrides `connection.config.trustedHosts`.
- `engines.dsh` is now `^0.3.0-rc.1`; the 0.2.x contract this plugin used no longer exists, so
  no dual-generation claim is made. `dsh-plugin.json` and the client bundle version follow.
- Docs (previously unreleased): README now carries real-device screenshots (settings preflight
  checklist, phone viewport over the tailnet), a "Why this one" section stating what this plugin
  does differently, and a long-term maintenance and compatibility commitment. Authorship is
  re-stated as human-led, AI-assisted in README and AI-DISCLOSURE.
- Verified on DSH 0.3.0-rc.1: 21 unit tests; scratch `base + web-app` profiles (row active,
  settings page checklist + link + QR, RPC status payload with the process token, no console
  exceptions); a full desktop-minus-desktop-host composition (row active among 23 bundles,
  plugin page shows "0.4.3 / 运行中", settings page all green); and a real-Tailscale profile
  (trust fence accepts the MagicDNS name; without a Serve mapping the page correctly stays
  not-ready). The real tailnet end-to-end run remains the user-side manual step — see
  docs/TEST-REPORT.md.

## 0.4.2 — 2026-11-16

- Use "手机或平板" in the first-time login copy instead of assuming a tablet.

## 0.4.1 — 2026-11-16

- Polish the settings-page copy: clearer first-time login steps, plain security wording for the
  login credential, and actionable guidance when checks fail.

## 0.4.0 — 2026-11-16

- Add an **end-to-end verification**: the host performs the real login through the tailnet
  (token exchange → browser cookie → WebUI index with `__DSH_BOOT__`) before reporting ready.
- The settings page shows the verification row and its failure reason; link and QR appear only
  when every prerequisite and the end-to-end check pass.

## 0.3.0 — 2026-11-16

- The settings page is now a preflight checklist: Web UI running, Tailscale running, node online,
  MagicDNS name, trusted host, serve mapping, HTTPS. The login link and QR are shown only after
  the core checks pass; "开启 tailnet 入口" and "重新检测" are available in place.
- Fallback Connection-RPC transport via a `webServer` prefix route when
  `connection.rpc.handle` is unavailable; fixes the HTTP 405 on the settings page.
- `parseServeStatus` helper and enriched status payload (`checks`, `ready`).

## 0.2.2 — 2026-11-16

- Fix the client bundle registration id: it must equal the package name
  (`@game25011/dsh-remote-access`), otherwise the shell never instantiates the client module and
  the settings page is missing.

## 0.2.1 — 2026-11-15

- Add a dedicated settings icon (monitor + signal motif) and an explicit "远程操控分支" scope
  declaration on the settings page.
- Add the plugin icon assets (`assets/icon.svg`, `assets/icon-180.png`) for storefronts.

## 0.2.0 — 2026-11-15

- Add the Web Client half: a settings page `远程访问（Tailscale）` showing the login link,
  a copy button, the serve status/toggle and the trusted-host self-check.
- Add a QR code for the login link (vendored MIT `qrcode-generator`, no runtime dependency).
- New Connection RPC channel `/dsh-remote-access` (`status`, `serve`).
- `/remote` command kept; serve state now reflects the actual tailscale result.
- Documented prerequisites (Web UI running, Tailscale link up, PC powered on) and authorship.

## 0.1.0 — 2026-11-15

- Initial release.
- Exposes the local DSH Web UI to a Tailscale tailnet through `tailscale serve`.
- `/remote` shows the authenticated login link; `/remote on|off` toggles the serve mapping.
- Writes the bootstrap link to `$DSH_HOME/remote-access/url.txt`.
- Self-checks `connection.trustedHosts` and prints the host to add when missing.
- Zero runtime dependencies; host-only plugin.
