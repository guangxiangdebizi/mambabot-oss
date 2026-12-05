# Gemini account switching

MambaBot can use either Claude Code or Google's official Antigravity CLI. Google
AI subscriptions authenticate through the CLI's own Google sign-in flow. MambaBot
does not accept Google passwords or read OAuth tokens.

Protocol support is not subscription eligibility. Google's FAQ does not support
wrapping consumer Antigravity subscriptions in third-party applications. For a
supported third-party integration, use an eligible Gemini API or Enterprise
setup. This adapter must not be described as an officially supported use of a
consumer Pro subscription.

Install Antigravity CLI from its official site. Sign in as the service user:

```sh
agy acp --login --gemini-dir /absolute/private/google-profile
```

Add these values to the private `~/.config/assistant-web/gemini.env` used by
`scripts/serve.sh` (override its path with `AW_GEMINI_ENV` when needed):

```sh
AW_GEMINI_BIN=/absolute/path/to/agy
AW_GEMINI_DIR=/absolute/private/google-profile
AW_GEMINI_EMAIL=your-account@example.com
AW_GEMINI_PLAN='Google AI Pro'
```

The email and plan are display labels. Set them only after verifying the account;
they are not an entitlement check. Keep the profile directory private (mode 700).
Account verification, when requested by Google, must be completed through Google.

Select **AI service and account** in Settings. Model choices come from the
authenticated CLI. Switching affects subsequent replies, not replies in progress.
The application preserves each service's default model separately.

Gemini stays disabled until a real server-side model request passes. The Settings
panel shows the latest connection status and a separate Gemini web link. The
**Check Gemini connection** button makes one small model request; it cannot
complete Google's account or age verification. `VALIDATION_REQUIRED` can persist
after browser sign-in or a successful phone scan; it does not establish the exact
missing eligibility condition or an account ban. A failed check leaves Claude selected.
Connection checks are limited to once per minute and are not run on a timer.

Gemini uses ACP for streamed replies, tool events, allow/deny requests, images,
session continuation (`session/resume`), and per-run MCP servers. Follow-up
messages are queued for the next turn of the same running Gemini session. Stop
cancels that session.

Continuing along the active branch resumes the native Gemini ACP session via
`session/resume` without replaying history text. Branching from an earlier reply
or switching from Claude/Codex starts a fresh Gemini session with the visible
text of the selected branch.

Subscription quota usage is read via `agy usage --json` (cached for 1 minute)
and the plan tier is read from the ACP session metadata (`_meta.antigravity.tier`),
with `AW_GEMINI_PLAN` as fallback. Per-reply token counts and context window
usage (`usage_update`) are shown in `/status`. Side questions (`/btw`) and
manual context compression (`/compact`) are not implemented for Gemini. No API
billing is enabled.

References:
- https://antigravity.google/docs/faq
- https://antigravity.google/docs/cli/acp/
- https://antigravity.google/docs/ide/extensions/acp
- https://antigravity.google/docs/install?tab=cli
