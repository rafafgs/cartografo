# t1972: what closes the MCP surface of a `copilot` session

Measured 2026-12-12 on macOS with `npx -y @github/copilot@1.0.95`, each run in a throwaway `COPILOT_HOME` and a throwaway working directory, against a loopback stub provider (BYOK). The observation is the `session.mcp_servers_loaded` frame (and `session.warning` frames) of `--output-format json`. Re-run the rows that decide the design; do not trust this file for another CLI version.

## Common command

```
COPILOT_HOME=<home> COPILOT_AUTO_UPDATE=false COPILOT_OFFLINE=true \
  COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:<port>/v1 COPILOT_PROVIDER_API_KEY=x COPILOT_MODEL=stub \
  copilot -p 'say ok' --output-format json --allow-all-tools --disable-builtin-mcps \
  --no-custom-instructions --no-ask-user --log-level none -C <workdir> [extra flags]
```

The stub answers `/v1/chat/completions` (streaming and not) with one assistant message `ok` and a `stop`. The MCP servers in the fixtures are `node -e 0`, which exits before the MCP handshake, so an attached server shows status `failed`; that still means the CLI tried to attach it.

## Fixtures

- operator home: `mcp-config.json` = `{"mcpServers":{"usersrv":{"type":"local","command":"node","args":["-e","0"],"tools":["*"]}}}`
- workdir: `.mcp.json` declares `wsserver`; `.github/mcp.json` declares `ghws`
- plugin: a git directory with `plugin.json` (`{"name":"mcpplug","version":"0.0.1"}`) and `.mcp.json` declaring `plugsrv`, installed with `copilot plugin install <local path>`

## Results

| # | Run | Servers named by the frame |
|---|---|---|
| 1 | operator home, no offline variable | only `WorkIQ`, `github-mcp-server`, `githubiq` (all `disabled`), plus a `session.warning`: Third-party MCP servers are disabled by your organization's Copilot policy; `usersrv` is `blocked by policy`. The same warning appears with an EMPTY home, so the policy comes from the account, not from the home |
| 2 | operator home, `COPILOT_OFFLINE=true` | the three above plus `usersrv` (`failed`). `wsserver` and `ghws` are not named |
| 3 | empty home, offline | the three only |
| 4 | empty home + `--additional-mcp-config '<inline json>'` | the three plus `listed` |
| 5 | empty home + `--additional-mcp-config @<abs path>` | the three plus `listedfile` |
| 6 | home whose `settings.json` has `trustedFolders` | no workspace server (wrong file) |
| 7 | home whose `config.json` has `{"trustedFolders":[<workdir>]}` | `wsserver` (`failed`, `source: workspace`); `ghws` still absent |
| 8 | empty home + `COPILOT_ALLOW_ALL=true` | `wsserver` (`source: workspace`) |
| 9 | trusted home with `mcp-config.json` + `--additional-mcp-config` | `listed` AND `usersrv`: the flag augments, it does not close |
| 10 | empty home + `COPILOT_ALLOW_ALL=true` + `--additional-mcp-config` | `listed` and `wsserver` |
| 11 | home with the plugin installed | `plugsrv` (`failed`, `source: plugin`) |
| 12 | fresh home + `--additional-mcp-config` (no plugin in it) | `listed` only |

Other facts: `copilot mcp list --json` names the user server and the built-in `github-mcp-server` but never a workspace server. `copilot plugin install file:///...` is refused (`Invalid plugin spec`); a plain local path installs (with a deprecation warning). A fresh home after one session holds `config.json`, `installed-plugins/`, `logs/`, `session-state/` and `session-store.db*`, 0.4 to 1.2 MB.

## Decision

A fresh per-session `COPILOT_HOME` removes the user file, the installed plugins and the home's trust list (rows 3, 12); `--additional-mcp-config @<file>` adds exactly the listed servers (rows 4, 5); `COPILOT_ALLOW_ALL` is already stripped by the adapter (row 8). `--additional-mcp-config` alone does not close (row 9). `--disable-mcp-server <name>` was not run as a closer: its names cannot be listed completely (`mcp list` omits workspace servers).

## Host caveat for tests

Row 1: on an account whose organization disables third-party MCP servers, every third-party server is hidden whatever the home holds, so a test must set `COPILOT_OFFLINE=true` and must first show, with a bare-CLI control run, that the three servers DO attach under the operator-like home; otherwise it cannot tell closed from open and must skip with that reason.
