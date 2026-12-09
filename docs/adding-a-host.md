# Adding a host

A host integration has two independent parts. Registering the MCP server only gives the host read and write access to memory through the tools. Capturing lifecycle events needs a hook or plugin as well. Keep the two apart: registration never implies capture.

Read `docs/architecture.md` first. Memory Core knows nothing about hosts, and the host layer depends only on the contracts in `src/contracts/`.

## 1. Choose the shape

| Host offers | You need |
| --- | --- |
| A project MCP config file and nothing else | One `HostDefinition` in `src/integrations/registry.ts`. |
| An MCP config plus a hook file or plugin | A dedicated `HostConfigurationAdapter`, like `src/integrations/cursor.ts`, registered in the `DEDICATED` map of `src/integrations/configurations.ts`. |

A dedicated adapter owns every file it writes. It plans all writes before it returns, so a refused file leaves the project untouched. A file the kit did not write is never overwritten or removed, and the kit's entries are identified by a marker, such as the hook script's file name, or the kit's own top-level key.

## 2. Register the MCP server

The entry the host starts is the same for every host, from `serverSpec(root)` in `src/integrations/shared/server-spec.ts`. Only the key that holds it differs between hosts.

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/agent-memory-kit/dist/src/mcp/server.js"],
      "env": {
        "AGENT_MEMORY_PROJECT_ID": "/absolute/path/to/project",
        "AGENT_MEMORY_DB": "/absolute/path/to/project/.agent-memory/memory.db"
      }
    }
  }
}
```

This is the generic template for a client that reads `mcpServers`. Put it in the client's own MCP configuration file. Check the client's documentation for the file name and key, because they differ. OpenCode, for example, uses `mcp.servers` with `type: "local"` and a `command` array, and the kit's OpenCode writer shows that shape.

Set `"AGENT_MEMORY_MCP_READ_ONLY": "true"` in `env` to hide and refuse the write tools.

The paths are machine-specific. Do not commit a file that contains them, and do not paste the template into a shared document without replacing them.

## 3. Capture lifecycle events, if the host has a hook or plugin

1. **Translate the payload.** Write one translator that turns each host payload into `HostLifecycleEvent` values from `src/contracts/lifecycle.ts`. Validate each event with `parseLifecycleEvent`. Malformed payloads throw. Payloads the kit does not register yield nothing, and no event is invented.
2. **Declare the capabilities.** Export a `HostCapabilities` object with every key in `CAPABILITY_KEYS`. Each value is `verified`, `unverified` or `unsupported`:
   - `unsupported`: the host has no such event. The translator must never emit it.
   - `unverified`: the host probably has the event, but no run inside the host has confirmed it.
   - `verified`: only with an evidence reference, a test or a recorded manual run. Nothing in this repository is `verified` yet.
3. **Write the hook entry point.** It reads stdin, translates, writes the state, and always exits 0. A memory failure goes to stderr and never blocks the host. Write the answer the host expects on stdout, even when the answer is an empty object.
4. **Resolve the project with `hookProjectId`.** Use `hookProjectId(hostCwd)` from `src/core/project-identity.ts`. It applies an explicit `AGENT_MEMORY_PROJECT_ID` first, and otherwise the checkout root of the directory the host reported, the same rule as the CLI and the MCP server. Do not use the raw working directory.
5. **Create sessions once.** Create the session on the host's first prompt, or on its first tool call if no prompt arrives, and never rename it afterwards. Cursor's hook follows this rule. Antigravity creates its session on session start, because that event carries the prompt. `session.ended` summarises only a session this project owns.

## 4. Test it

- Add the host to the table in `test/host-conformance.test.ts`. It then runs the shared rules: complete capability keys, no `verified` without evidence, and no emitted event the host declares unsupported.
- Add host-specific tests for the translator, the hook, and the installer, following `test/cursor-capture.test.ts` and `test/cursor-install.test.ts`.
- Add a test that runs the hook from a subdirectory of a checkout, without `AGENT_MEMORY_PROJECT_ID`, and checks the project. `test/hook-project-identity.test.ts` shows the pattern.
- Run `npm test` and `npm run typecheck`. Both must pass before you push.

## 5. Record what was verified

Verification is a recorded fact, not a claim. A host is verified only after a run inside that host has shown the events it captures. Record the host version, the steps and the result, and only then change a capability to `verified` with its evidence reference. The README's "Verification status" section is where those runs are written down.

Until then, document the host as `unverified`, and say which parts have not been run.
