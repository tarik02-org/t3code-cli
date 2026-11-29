---
"t3code-cli": minor
---

add `t3cli thread disconnect [--continue]`: drops the thread's agent session like T3 Code's "Disconnect agent session", so its next turn starts a fresh agent process with reloaded MCP servers and tools; `--continue` sends T3 Code's Resume message so the thread goes on by itself, also when it disconnects itself
