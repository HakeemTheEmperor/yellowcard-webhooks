import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    express: "src/express.ts",
    nestjs: "src/nestjs.ts",
    next: "src/next.ts",
    postgres: "src/postgres.ts",
  },
  format: ["esm", "cjs"],
  // Shared code goes into common chunks rather than being copied into every entry.
  splitting: true,
  external: ["@nestjs/common"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "node22",
});
