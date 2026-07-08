# PROTOTYPE — source panel for `snag view` (issue #141)

**Throwaway.** Not committed to a merging branch. Delete once the verdict is folded
into `@snag-run/renderer`.

## Question

What should the source panel look like / how should it interact? The panel shows
the source a map was generated from — the original doc for a spec subject, the
cited `path:line` code fragment for a code subject — live-read from disk, read-only,
with a "source changed since map generated" flag via `subject.sourceSha`.

## How to run

Open `source-panel.html` directly in a browser, or:

```
npx -y serve packages/renderer/prototype
```

Switch variants with the floating bottom bar (← →) or arrow keys. Toggle the
subject kind (code/doc) and the source-changed flag in the top bar. Click a failure
node to ground it in its source.

## Variants

- **A — Side-by-side split.** Map left, persistent source panel right. Source always
  visible; selecting a node jumps the panel to the cited line.
- **B — Slide-over drawer.** Map full-width; source slides in from the right on node
  select, dismissible. Map stays primary, source on demand.
- **C — Inline-under-node.** Source fragment expands directly beneath the selected
  node — spatially tied to the node it grounds.

## Verdict

_(pending — capture which variant won and why, then fold into the renderer and delete this dir)_
