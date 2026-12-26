# schema-gate

Zero-dependency JSON Schema & OpenAPI 3.x breaking-change detector (Node.js CLI + Cloudflare Worker + Web Playground).

## Quick Start

```bash
node src/cli.mjs old.json new.json
node src/cli.mjs old.json new.json --json --strict
```

## Run Tests

```bash
npm test
```

## Roadmap
- [x] Core JSON Schema & OpenAPI 3.x diff engine (`src/diff.mjs`)
- [x] Node.js CLI (`src/cli.mjs`)
- [ ] Cloudflare Worker API (`worker/index.mjs`)
- [ ] GitHub Pages interactive playground (`docs/index.html`)
