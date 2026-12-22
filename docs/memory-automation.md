# Collaborative memory: native storage and optional AI processing

These options are off by default. They are independent of scheduled conversation distillation.
Use a trusted account and storage on a local filesystem. Do not point a preview at a live memory directory.

## Stage a native directory

Stop concurrent writers or use stable source snapshots. Run as the service user:

    node scripts/memory-stage.mjs DATA_DIR NATIVE_DIR NEW_OUTPUT [PROFILE_DRAFT]

Use absolute paths. NEW_OUTPUT must not exist. Its parent must be outside both inputs. DATA_DIR
contains the current MambaBot memory/ directory. NATIVE_DIR contains the existing native Markdown notes.
The command does not activate the result. Check report.json, review native/MEMORY.md and preview
the new native/ folder before adopting it. Keep the private backup and staging directories off
shared drives: they contain history, card bodies and connector metadata.

- Same ID, content revision and status: keep the native copy. Divergent IDs with the same slug
  become separate candidates for manual review. No date-based deletion or automatic course archival.
- A fresh managed index covers pinned and recent active cards first. It is limited to 100 lines
  and 12 KiB; all other notes remain in the directory. The original index remains in backup/native.
- PROFILE_DRAFT, if supplied, is a checked-out profile copy. The script creates profile-draft.md
  with the enabled kernel between managed markers. It refuses truncated kernels and profiles
  exceeding 8192 bytes. Review and publish separately; no sync targets are edited by this script.
- To activate, point both clients at the same reviewed native tree; set AW_MEMORY_DIR to its absolute
  path and restart MambaBot. Existing legacy cards are not merged on boot. To switch back, retain a
  snapshot of any subsequent writes, unset AW_MEMORY_DIR and restart with the prior configuration.

Native cards use lowercase ASCII slugs with digits, dots, underscores or hyphens (1–64 characters,
start with a letter or number). MEMORY.md is reserved. Other filenames are retained but not indexed.
Root, candidates/ and archive/ represent active, candidate and archived status. Manually created
cards are private by default. The store preserves unknown YAML fields and adds a mambabot_v1 scalar.
It scans for external edits before HTTP/MCP operations and every five seconds. Concurrent writes to
the same file from independent clients are not a distributed transaction. Use baseRev for updates.
Legacy history remains in the backup; the new directory starts its own history.

## Configure trusted model services

AW_MEMORY_AI_BASES is a comma-separated allowlist of OpenAI-compatible base URLs including the API
version path, for example https://models.example.invalid/v1. Only HTTPS and loopback HTTP are allowed.
Set AW_MEMORY_AI_KEY in the service environment if needed. This key is used for all listed endpoints;
only list services trusted with the same key and shared memory data. Redirects are disabled.

Open **共享记忆 → 蒸馏与编译**, choose an endpoint, enter model names and save. Settings and
approvals are owner-session only, never exposed by the external memory connector. The embedding
and compiler controls are separate.

- Semantic search sends query text and up to eight uncached visible shared cards per request to
  the embeddings endpoint. During cold start the coverage count grows over successive searches.
  Private cards remain lexical only. Incremental vectors are cached in memory/embeddings.json;
  endpoint or model changes invalidate the cache. Failure falls back to BM25F and link expansion.
- The compiler calls chat/completions only for eligible shared candidates, duplicate titles,
  similar bodies, broken links and oversized pages. Candidate merges use explicit links or
  matching titles within the same project. Without a matching target the candidate itself is
  proposed for activation. Each pass calls the model at most four times. The schedule can be
  disabled independently of manual scanning.
- Review before approving. A merge archives the source and records its successor. A rejected
  proposal does not trigger another request for the same evidence versions. Rollback restores
  the original bodies and statuses if no one has subsequently edited them. Concurrent changes
  invalidate approval and rollback. A failed multi-file write may require per-card history recovery.

## Verification

    node --test test/memory.test.js test/kernel-wiki.test.js test/memory-automation.test.js
    node scripts/archscan.mjs
    node scripts/e2e-memory.mjs

The browser test needs Playwright and Chromium. Set CHROME_CHANNEL to chrome for installed Chrome.
The test uses an isolated data directory and an in-process model fixture, not the configured service.
