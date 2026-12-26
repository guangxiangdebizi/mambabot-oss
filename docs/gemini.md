# Gemini & Antigravity CLI integration

MambaBot supports Google's official **Antigravity CLI (`agy`)** as well as the
open-source **`@google/gemini-cli` (`gemini`)** over the Agent Client Protocol
(ACP). OAuth subscriptions sign in through the CLI's own login flow; MambaBot
never asks for Google passwords or exports OAuth tokens.

Protocol support is not subscription eligibility. Google's FAQ does not support
wrapping consumer Antigravity subscriptions in third-party applications. For
commercial or third-party integrations, use `@google/gemini-cli` with an
eligible Gemini API key or Vertex AI setup.

## 1. Antigravity CLI (`agy`)

Sign in as the service user:

```sh
agy acp --login --gemini-dir /absolute/private/google-profile
```

Configure `~/.config/assistant-web/gemini.env` (read by `scripts/serve.sh`):

```sh
AW_GEMINI_BIN=/absolute/path/to/agy
AW_GEMINI_DIR=/absolute/private/google-profile
# Optional: multiple Antigravity profiles on the same host (unauthenticated secondary slots stay hidden)
# AW_GEMINI_ACCOUNTS="Primary|/absolute/private/google-profile,Secondary|/absolute/private/google-profile-2"
```

MambaBot automatically reads the signed-in email from the profile, the plan tier
from ACP `_meta.antigravity.tier`, and the 5-hour / weekly subscription quota
buckets via `agy usage --json` (zero token usage; when it is asked: `src/plan-usage.js`).

## 2. `@google/gemini-cli` / Gemini API Key / Vertex AI

To run with the open-source `@google/gemini-cli` (`gemini --experimental-acp`),
point `AW_GEMINI_BIN` at `gemini` (or set `AW_GEMINI_FLAVOR=gemini-cli`):

```sh
AW_GEMINI_BIN=/usr/local/bin/gemini
AW_GEMINI_FLAVOR=gemini-cli
# Optional API Key or Vertex AI authentication (passed only to the child process):
# AW_GEMINI_AUTH=env
# AW_GEMINI_API_KEY=your-gemini-api-key
# Or Vertex AI:
# AW_GEMINI_AUTH=vertex
# GOOGLE_CLOUD_PROJECT=your-gcp-project
# GOOGLE_CLOUD_LOCATION=us-central1
```

Each CLI flavor runs inside its own isolated shadow home (`.agy-home` vs
`.gcli-home`) so `@google/gemini-cli` never overwrites Antigravity's settings.

## Capabilities

- **Grouped base models & reasoning effort**: flat ACP `(model, effort)` variants
  are grouped into base models with per-model effort selectors (`低 / 中 / 高 / 超高`).
- **Permission mode negotiation**: automatically checks `session.modes.availableModes`
  (falling back from `auto` to `accept-edits` / `default` when `auto` is absent).
- **Persistent ACP sessions**: active branch continuations resume via `session/resume`;
  branching from older messages or switching services replays visible branch text
  (starting from the latest `/compact` summary when present).
- **`/status`, `/btw`, and `/compact`**: `/status` reports live ACP context window
  usage; `/btw` runs in an isolated read-only or allowlisted-inspection forked
  session; `/compact` summarizes the branch into a compaction checkpoint and
  rotates to a clean ACP session.

References:
- https://antigravity.google/docs/faq
- https://antigravity.google/docs/cli/acp/
- https://github.com/google-gemini/gemini-cli
