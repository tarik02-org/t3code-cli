---
"t3code-cli": minor
---

add `t3cli companion run`: an MCP daemon whose `follow` and `yield` tools tell a thread when threads it follows end their turn or wait on a question or approval: `yield` returns the `DONE`, `FAILED` and `ASKS` notices, batched, and a thread outside `yield` gets one static wake message telling it to call `yield`; follows survive restarts and span stored environments
