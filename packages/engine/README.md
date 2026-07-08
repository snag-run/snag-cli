# @snag-run/engine

> **⚠️ Deprecated / parked (2026-07-06).** Snag Map generation moved onto the
> user's own coding-agent subscription via the **`snag-map` agent skill**, so the
> `snag` CLI is now **key-free** and no longer depends on this engine (see
> `docs/prd/harness-deprecation.md`, #88). This package is **frozen at `0.2.5`**
> — it is no longer published or version-bumped with the CLI, but is kept in-tree
> and **revivable on demand** (the built-in harness returns if a qualified need
> for headless/BYO-key generation shows up). The map schema and deterministic
> machinery it relied on now live in
> [`@snag-run/core`](https://www.npmjs.com/package/@snag-run/core).
>
> **Want built-in / headless generation back?** That's exactly the signal that
> revives it — [open an issue](https://github.com/snag-run/snag-cli/issues/new) or
> email **dave@teeang.net** with your use case (a CI/headless need, or a setup
> where the coding-agent skill path doesn't fit).

Snag Map generation core (the **GENERATE** stage) — the LLM/agentic engine that
turns a PRD/spec into a Snag Map (Happy Path → Failure Map). The map schema and
deterministic machinery live in [`@snag-run/core`](https://www.npmjs.com/package/@snag-run/core).
Consumed by
[`@snag-run/cli`](https://www.npmjs.com/package/@snag-run/cli); usable directly
to embed map generation in your own tooling.

> Status: pre-v1.0.0 — early release. The map schema may change before `1.0`.

Part of [snag](https://snag.run) — see [snag.run/docs](https://snag.run/docs) for
the full documentation and a live demo.

## Install

```sh
npm install @snag-run/engine
```

## License

Apache-2.0 © David Taing. See [LICENSE](./LICENSE).
