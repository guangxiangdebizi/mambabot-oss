# Rust upload reference scanner

MambaBot checks which upload IDs are mentioned anywhere in saved text before
showing its storage report and again before cleanup. This optional helper
scans those files in one short-lived child process. It only reads files.
The existing Node code still handles previews, cleanup, restores, origin
lookup and the last in-memory check for messages changed during the scan.

## Build and try locally

Run these commands from the repository root with Cargo and Node 22+.

```sh
cargo build --release --locked --manifest-path native/upload-refs/Cargo.toml
cargo test --locked --manifest-path native/upload-refs/Cargo.toml
AW_UPLOAD_REFS="$PWD/native/upload-refs/target/release/mamba-upload-refs" \
  node --test test/upload-refs-native.test.js test/uploads.test.js test/upload-cleanup.test.js
```

To enable the scanner, set `AW_UPLOAD_REFS` for the server to an absolute
path to the trusted executable built for that machine. Keep it outside any
writable project or upload directory. Unset the variable to use the existing
JavaScript worker. There is no build or download step at server startup.

The child reads JSON over stdin and returns one `upload-refs/1` JSON report
on stdout. It reuses a 256 KiB block, retaining the last 35 bytes between
reads so IDs can cross a boundary. Memory also scales with the requested
IDs, directory listings and results. The scanner skips excluded top-level
names and their temporary siblings. It follows no nested symlinks. A
Markdown-only location is flat, with case-insensitive extension matching.
A missing location is ignored. Other I/O errors and non-UTF-8 names count
as unread so the storage report holds off on marking uploads unused.

A custom regular expression, missing executable, nonzero exit, timeout
(120 s), oversized output (16 MiB) or invalid report sends the entire job
back to the original worker. No partial report is used.

## Measure locally on Linux

After building, run `node scripts/bench-upload-refs.mjs`. It creates 96 MiB
of synthetic files and looks for 2,000 IDs. Three fresh Node processes per
mode each perform one scan. The script checks every result and samples
the combined RSS of Node and the Rust child where applicable via
`/proc` every 2 ms. It prints individual timings and sampled peaks.
The scanner runs directly for the Rust samples, so failure cannot silently
use the worker. These measurements cover this scan in isolation. They do
not measure steady-state memory of a running server.
