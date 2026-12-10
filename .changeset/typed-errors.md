---
"@tarik02/t3code-client": patch
"t3code-cli": patch
---

errors keep their types: `NodeHostDpop.DpopKeyError`'s `cause` is the `CryptoError` or `SchemaError` that made the key fail instead of `unknown`; t3cli warns on stderr when it cannot detach from a background `thread handoff` or `thread callback` process or cannot write the handoff log, instead of ignoring it
