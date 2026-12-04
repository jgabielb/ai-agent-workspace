# Live MCP adapter verification notes

The local workspace proxy and its Codex fixture integration are not a verified live MCP adapter. Live Claude and Codex tasks requiring MCP remain blocked. Complete the GUI simulation in `GUI_ACCEPTANCE.md` before testing either CLI with a real model.

Claude Code's [CLI reference](https://code.claude.com/docs/en/cli-reference) describes `--mcp-config`, `--strict-mcp-config`, tool permission flags, and `--safe-mode`. Its description of safe mode says MCP servers do not load; the workspace's current Claude text-only profile uses safe mode. Do not assume an explicitly supplied MCP server works with that profile. Verify the actual installed CLI's behavior before designing an MCP-enabled profile; do not simply drop isolation flags.

The installed Windows binary reported Claude Code `2.1.292` during a read-only version check. Its own `--help` likewise describes safe mode as disabling MCP customizations and strict MCP configuration as selecting only servers passed with `--mcp-config`. These flag descriptions do not establish their combined runtime behavior. The sandbox denied launching the binary; the version and help checks succeeded outside it and did not make a model call.

The [MCP configuration documentation](https://code.claude.com/docs/en/mcp) describes HTTP server headers and environment-variable substitution in `.mcp.json`. That documentation alone does not prove the same substitution and isolation behavior for the workspace's inline CLI configuration and installed version. The proxy bearer must not appear in command arguments or persisted records.

Before enabling an adapter for live work, verify with a harmless fixture that the actual CLI can call only the invocation-bound proxy, that denied or revoked tools cannot be dispatched, that credentials remain private, and that failures and uncertain outcomes do not cause automatic duplicate tool calls. Record the tested CLI version and result. A fixture runner or a green unit test is not proof of the real CLI's enforcement.
