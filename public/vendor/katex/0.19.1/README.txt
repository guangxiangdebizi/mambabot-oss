KaTeX 0.19.1 (npm package katex), MIT, https://github.com/KaTeX/KaTeX
Copied unmodified from the npm package: dist/katex.min.js, dist/katex.min.css and the .woff2
fonts in dist/fonts/ (every browser MambaBot supports takes woff2, so the .woff/.ttf copies the
stylesheet also names are never requested and are left out).
Loaded by public/md-rich.js only when a text has math.
Upgrade: replace this directory with a new version and update KATEX in public/md-rich.js.
