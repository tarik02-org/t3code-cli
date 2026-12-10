---
"@t3code-gateway/server": patch
---

errors keep what failed: a secret that cannot be decrypted or a crypto failure reports itself instead of passing as a database error, a malformed request body to the REST API answers 400 instead of 500, a failed login hash answers 500 instead of 401, and failures the gateway recovers from (rejected relay tokens it cannot drop, T3 Code Web storage and GitHub errors) are logged with their cause
