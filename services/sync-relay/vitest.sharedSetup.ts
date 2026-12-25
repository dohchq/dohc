import { afterAll, vi } from "vitest";
import { resetOpSeq } from "./src/testing";

// Files that share a worker run one after another in it, and this runs before
// each. The test helpers count log ops in one module, so the count starts again,
// and spies on objects that outlive a file go back after it.
resetOpSeq();
afterAll(() => {
  vi.restoreAllMocks();
});
