---
'@graphql-tools/resolvers-composition': patch
---

Fix brace-list path patterns with spaces after commas (for example `Mutation.{foo, bar, baz, quux}`) so every listed field is composed, not only the first two.
