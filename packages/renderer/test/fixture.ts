import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseGeneration, type Edge, type Node } from "@snag-run/core";

export interface FixtureDoc {
  subject?: { title?: string };
  nodes: Node[];
  edges: Edge[];
}

const FIXTURE_REL = "spikes/failure-map/failure-map.v1.json";

// Walk up from a starting dir to the repo root (the dir holding `spikes/`), so
// the fixture resolves whether Vitest runs from the package dir (`pnpm
// --filter`) or the workspace root (`pnpm test`, projects mode).
function findFixture(): string {
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(dir, FIXTURE_REL);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate ${FIXTURE_REL} from ${process.cwd()}`);
}

// Loads the spike's golden fixture. The spike file is the analysis surface
// ({ schema, subject, nodes, edges }) without the engine-stamped `meta`
// envelope, so we validate the { nodes, edges } the renderer actually consumes
// via parseGeneration and carry the subject through verbatim.
export function loadFixture(): FixtureDoc {
  const path = findFixture();
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    subject?: { title?: string };
    nodes: unknown[];
    edges: unknown[];
  };
  const { nodes, edges } = parseGeneration({
    nodes: raw.nodes,
    edges: raw.edges,
  });
  return { subject: raw.subject, nodes, edges };
}
