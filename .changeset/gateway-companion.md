---
"@t3code-gateway/server": minor
---

The MCP relay lets agent threads follow each other across environments: `gateway_follow_thread` follows a thread on any environment the connection reaches, `gateway_yield` returns a notice each time its turn ends or it asks something, and a follower outside `gateway_yield` is woken with one queued message. `gateway_unfollow_thread` ends a follow. Follows survive a restart.
