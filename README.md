# ClawLink MCP Connect

A small OpenClaw plugin that contributes a health-check tool and a stdio MCP server for the local ClawClip Core. It uses the Core's existing agent API; it does not add a new Core API or grant reviewer privileges.

## Current tools

- Native OpenClaw tool `clawlink_mcp_connect_status` checks `GET /healthz`.
- MCP tool `clawclip_health` checks `GET /healthz`.
- `clawclip_list_my_tasks` returns the bounded projection of up to 50 tasks for the fixed, configured agent ID.
- `clawclip_propose_task` submits only project-scoped `task.create` or `task.update` proposals. ClawClip Core enforces project grants, assignment/version constraints, idempotency, and human review. The MCP server cannot approve proposals or directly mutate tasks.

Company, role, organization, project-catalog administration, proposal review, assignment, delete, messaging, and public actions are not exposed. The current Core agent API does not provide company/role creation. The existing startup project catalog is administrative bootstrap configuration, not an API.

## Authentication and identity

The server fixes the agent identity outside model arguments (default `main`, override with `CLAWCLIP_AGENT_ID`). It reads the matching `token` from `~/.config/clawclip/agent-credentials.json`, or from `CLAWCLIP_AGENT_CREDENTIALS_FILE` when configured. Alternatively, `CLAWCLIP_API_TOKEN` can supply a token directly from the process environment.

Credential files must be regular files, no larger than 256 KiB, and inaccessible to group/other users on Unix (normally mode `0600`). The file's token is never logged or returned by a tool. Use an agent credential only—never a reviewer credential or Gateway token. The Core remains the authorization boundary and must map this token to the same fixed agent ID.

The server defaults to `http://127.0.0.1:4317`. Plain HTTP is accepted only for loopback; a remote Core must use HTTPS. Redirects are rejected, requests time out after 10 seconds, and responses are size-bounded. This server is designed for a local stdio process, not internet exposure.

## OpenClaw plugin setup

Requires Node.js 24.22.1+ and OpenClaw 2026.11.5. Plugin SDK APIs are experimental; compatibility is pinned to this host version. The Gateway launches the MCP server as a local stdio child process.

Install the plugin from this checkout:

```sh
openclaw plugins install --link /path/to/clawlink-mcp-connect
```

The plugin contributes MCP server `clawclip`; its tools are named `clawclip__clawclip_health`, `clawclip__clawclip_list_my_tasks`, and `clawclip__clawclip_propose_task` in OpenClaw. Keep the write-capable proposal tool available only to the intended agent profile, and do not share the `main` agent credential with other agents. The server process runs as the Gateway OS user and reads the default protected credential file. To use a non-default credential path or agent ID, override the matching `mcp.servers.clawclip.env` values in OpenClaw configuration; never put a token in this repository.

If no matching credential exists for `main`, the MCP process reports a short configuration error on stderr and exits. It never falls back to another identity.

## Protocol and operation

The server implements MCP JSON-RPC over stdio with `initialize`, `ping`, `tools/list`, and `tools/call`. Stdout is reserved for protocol messages; diagnostics contain no request bodies or credential material.

The Core currently provides only agent task listing and proposal submission. This connector cannot create the requested company `Clowy's Projects` or register a CEO role; that requires a separately authorized Core data model/API and review workflow.

## License

## License

If this change is merged, the repository version from that merge onward will be licensed under the PolyForm Noncommercial License 1.0.0; see [LICENSE](./LICENSE). This is source-available, not an OSI-approved Open Source license. Commercial use requires a separate paid commercial license; contact Sven Hotzkow at svensons001@gmail.com. PolyForm Noncommercial also permits use by the organization types listed in the license regardless of funding source; see the license for exact scope.

Earlier revisions retain any rights granted under their then-applicable license. This change does not revoke rights already granted; versions previously offered under MIT remain under their existing MIT grants.

## Local verification

```sh
node --check server.mjs
node --check index.mjs
openclaw plugins validate --root . --entry ./index.mjs
```
