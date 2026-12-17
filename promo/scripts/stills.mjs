// Render inspection stills from both compositions with one bundle.
// Usage: node scripts/stills.mjs [Composition:frame ...]   Default: the review frames below.
import { bundle } from "@remotion/bundler";
import { renderStill, selectComposition } from "@remotion/renderer";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, "out", "stills");
mkdirSync(outDir, { recursive: true });

const DEFAULT = [
  // 16:9 at 3, 9, 17, 25 and 33 seconds.
  "HeijunkaLaunch16x9:90",
  "HeijunkaLaunch16x9:270",
  "HeijunkaLaunch16x9:510",
  "HeijunkaLaunch16x9:750",
  "HeijunkaLaunch16x9:990",
  // 9:16 at 3, 11 and 20 seconds.
  "HeijunkaShort9x16:90",
  "HeijunkaShort9x16:330",
  "HeijunkaShort9x16:600",
];

const targets = (process.argv.length > 2 ? process.argv.slice(2) : DEFAULT).map((arg) => {
  const [id, frame] = arg.split(":");
  return { id, frame: Number(frame) };
});

const serveUrl = await bundle({ entryPoint: path.join(root, "src", "index.ts"), publicDir: path.join(root, "public") });
const cache = new Map();
for (const { id, frame } of targets) {
  if (!cache.has(id)) cache.set(id, await selectComposition({ serveUrl, id }));
  const composition = cache.get(id);
  const seconds = String(Math.round((frame / composition.fps) * 10) / 10).replace(".", "_");
  const output = path.join(outDir, `${id === "HeijunkaLaunch16x9" ? "launch-16x9" : "short-9x16"}-${seconds}s-f${frame}.png`);
  await renderStill({ composition, serveUrl, output, frame, imageFormat: "png" });
  console.log(output);
}
