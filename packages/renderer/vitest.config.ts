import { mergeConfig } from "vitest/config";
import shared from "../../vitest.shared";

// The renderer drives the DOM (it builds the viewer scaffold and mounts
// Cytoscape into a container element), so its suite runs under happy-dom
// rather than the workspace-default node environment.
export default mergeConfig(shared, {
  test: {
    environment: "happy-dom",
  },
});
