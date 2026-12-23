import { readFileSync, writeFileSync } from "node:fs";
import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

export default defineConfig(
  definePackageConfig({
    // esbuild drops module directives when bundling; Next.js app-router needs "use client" on the
    // entry that holds useAgent. Only the root entry: ./client stays usable in server code.
    async onSuccess() {
      for (const file of ["dist/index.js", "dist/index.cjs"]) {
        const code = readFileSync(file, "utf8");
        if (!code.startsWith('"use client"')) writeFileSync(file, `"use client";\n${code}`);
      }
    },
  }),
);
