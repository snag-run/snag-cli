# @snag-run/core

Snag Map deterministic core — the `failure-map/v1` Zod schema plus the pure map
machinery (severity banding, source-anchor normalization, lint, and
embedding-free reconciliation). Browser-safe by construction (zod only, no Node
built-ins), so both [`@snag-run/cli`](https://www.npmjs.com/package/@snag-run/cli)
and the browser renderer depend on it directly.

> Status: pre-v1.0.0 — early release. The map schema may change before `1.0`.

Part of [snag](https://snag.run) — see [snag.run/docs](https://snag.run/docs) for
the full documentation and a live demo.

## Install

```sh
npm install @snag-run/core
```

## License

Apache-2.0 © David Taing. See [LICENSE](./LICENSE).
