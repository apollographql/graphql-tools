---
'@graphql-tools/executor': patch
---

Keep deferred fragments on repeated list items as one pending ID per item when nested fields resolve asynchronously. Shared AST field nodes no longer overwrite defer usage across items.
