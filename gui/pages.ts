import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const out = join(root, "docs");
const assets = join(out, "assets");
await mkdir(assets, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "gui/client.ts"), join(root, "gui/worker.ts")],
  target: "browser",
  format: "esm",
  naming: "[name].[ext]",
  outdir: assets,
});
if (!result.success) {
  console.error("gui bundle failed");
  process.exit(1);
}

const html = await readFile(join(root, "gui/index.html"), "utf8");
await writeFile(join(out, "index.html"), html, "utf8");
await writeFile(join(out, ".nojekyll"), "", "utf8");
