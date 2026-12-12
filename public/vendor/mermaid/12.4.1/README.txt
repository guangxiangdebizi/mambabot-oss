Mermaid 12.4.1 (npm package mermaid), MIT, https://github.com/mermaid-js/mermaid
Copied unmodified from the npm package: dist/mermaid.esm.min.mjs and dist/chunks/mermaid.esm.min/*.mjs
(source maps left out), LICENSE, THIRD_PARTY_NOTICES. The ESM build loads only the chunks a diagram
type needs (a flowchart plus a sequence diagram: ~290 KB brotli), where the single-file builds are
~780 KB (mermaid.tiny.js) to ~1.6 MB (mermaid.min.js) for any diagram.
Loaded by public/mermaid-frame.js (inside public/mermaid-frame.html) only when a reply has a
```mermaid block. Layout 'dagre' is set there: the default ELK layout alone is ~490 KB more.
Upgrade: replace this directory with a new version and update MERMAID in public/mermaid-frame.js.
