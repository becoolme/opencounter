// Builds the npm package in sdk/: ESM and CommonJS bundles plus type declarations.
// Publish with `pnpm build:sdk && cd sdk && npm publish`.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";

rmSync("sdk/dist", { recursive: true, force: true });
const common = { entryPoints: ["sdk/index.ts"], bundle: true, platform: "neutral", target: "es2020", logLevel: "warning" };
await build({ ...common, format: "esm", outfile: "sdk/dist/index.js" });
await build({ ...common, format: "cjs", outfile: "sdk/dist/index.cjs" });
execFileSync("pnpm", ["exec", "tsc", "-p", "sdk/tsconfig.build.json"], { stdio: "inherit" });
copyFileSync("LICENSE", "sdk/LICENSE");
