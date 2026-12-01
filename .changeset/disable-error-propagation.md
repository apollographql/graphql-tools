---
'@graphql-tools/executor': minor
---

Support `@experimental_disableErrorPropagation`, as in graphql-js 17. When an operation carries the directive, a field error nulls only its own position, also on a non-null field. The schema must define the directive.
