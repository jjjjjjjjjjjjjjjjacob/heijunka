// Preloaded into a detached `heijunka __run` (bun --preload): the claude and codex harness names run
// the model-free fake adapter, so a test can wake a "claude" or "codex" run without a model.
import { fakeRunner } from "../../src/adapters/fake/run.ts";
import { RUNNERS } from "../../src/adapters/runners.ts";

RUNNERS.claude = fakeRunner;
RUNNERS.codex = fakeRunner;
