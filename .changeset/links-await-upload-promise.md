---
'@graphql-tools/links': patch
---

`AwaitVariablesLink` now unwraps `graphql-upload` `Upload` wrappers (the `.promise` field) before looking for `createReadStream`. This keeps multipart forwarding working when a stitched gateway on GraphQL 17 passes wire/source Upload values into the link instead of the coerced FileUpload promise.
