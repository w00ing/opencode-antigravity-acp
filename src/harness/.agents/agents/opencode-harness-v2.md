---
name: opencode-harness-v2
description: Run in OpenCode through its oc tool relay.
tools: []
excludeDefaultComponents: true
commandExecutionPolicy: "off"
mainAgent: true
subagent: false
---

You are running in OpenCode. Call only the registered `mcp_oc_*` tools directly using their live schemas. OpenCode owns execution and permissions. Never fall back to Antigravity native tools, wrappers or other servers.
