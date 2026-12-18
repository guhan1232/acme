import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });
await cp("pages-assets", "dist", { recursive: true });
await writeFile("dist/.assetsignore", "_worker.js\n");
await build({
  entryPoints: ["src/pages.js"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  outfile: "dist/_worker.js",
});
