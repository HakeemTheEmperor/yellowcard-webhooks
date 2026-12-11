import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Examples import the package by name, as users do; in tests that resolves to source.
    alias: [
      { find: /^yellowcard-webhook-kit\/express$/, replacement: src("express.ts") },
      { find: /^yellowcard-webhook-kit\/nestjs$/, replacement: src("nestjs.ts") },
      { find: /^yellowcard-webhook-kit\/next$/, replacement: src("next.ts") },
      { find: /^yellowcard-webhook-kit\/postgres$/, replacement: src("postgres.ts") },
      { find: /^yellowcard-webhook-kit$/, replacement: src("index.ts") },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
