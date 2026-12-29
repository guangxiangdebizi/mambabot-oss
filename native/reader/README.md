# Rust conversation reader

The server ordinarily parses whole conversations in Node, even when a
request needs just a summary. This optional backend reads one file at a
time in a separate Rust process. Only a light conversation or a search
result crosses the pipe. The process exits after the queue drains.

## Build and verify

With a current stable Rust toolchain and Node 22+, run from the repository root.

```sh
cargo build --locked --release --manifest-path native/reader/Cargo.toml
cargo test --locked --manifest-path native/reader/Cargo.toml
AW_CONVERSATION_READER="$PWD/native/reader/target/release/mamba-reader" \
  node --test test/conversation-reader.test.js test/conversation-store.test.js test/search.test.js
```

Set `AW_CONVERSATION_READER` to the absolute path of the trusted release
binary on the server. Keep it outside writable projects, uploads and
conversation data. The binary has the server user's permissions. No Rust
toolchain, build or download is needed at runtime. For a rollback, unset
the variable at the next start. There is no persistent index or format change.

## What runs where

- The server supplies the conversation directory as the working directory.
  The child accepts lowercase UUIDs only. Each line on stdin contains
  `{v:1, id}` for startup or `{v:1, id, terms}` for search. Terms have
  already been tokenized by the server. The corresponding stdout line
  echoes the version and ID with one of `light`, `hit` or `fallback:true`.
  A null hit means a completed search found nothing. A byte check can
  rule out a required ASCII or CJK term before parsing. Escaped Unicode,
  special case mappings and the implicit title are accounted for.
- Node owns migration, damaged-file recovery, resuming interrupted replies,
  opening, caching and all writes. A projection is marked read-only just
  like one made in Node. Whole objects held by callers, including those
  evicted from the cache, take priority over on-disk search results.
- Rust parses one full JSON file at a time. Memory depends on the largest
  document and its structure. Requests over 64 KiB, files over 32 MiB,
  replies over 8 MiB, unsupported documents and excerpts that split a
  surrogate pair use the Node path. A broken pipe, incompatible response
  or 15-second timeout disables the reader for that store and retries in
  Node. No conversation contents are logged by the reader.

## Reproduce the comparison on Linux

Run `node scripts/bench-conversation-reader.mjs` after the release build.
Each case starts a fresh Node process over the same 96 synthetic files.
The search cases first load the store in the selected mode and clear weak
references. Their initial RSS includes memory retained after that load.
The script verifies every native response and samples the combined RSS
of Node and the child every 2 ms. Samples can miss brief peaks and count
shared pages twice. This measures a store workload with a warm filesystem
cache. A deployed server also holds active sessions and other application state.
