---
"t3code-cli": minor
---

add `t3cli companion run`: an MCP daemon whose `follow` tool wakes a thread with one `DONE`, `FAILED` or `ASKS` message each time a thread it follows ends its turn or waits on a question or approval, batched per follower while it is in a turn, or returned by a blocking `yield` call, across restarts and stored environments
