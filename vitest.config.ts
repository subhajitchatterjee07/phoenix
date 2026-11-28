import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Locally, tests read DATABASE_URL from .env; in CI the workflow sets it.
if (existsSync(".env")) process.loadEnvFile(".env");

// Every test file creates and migrates its own database; under parallel load (27 files) that
// took over the 5 s default once (B-53). Generous limits for DB work; a real hang still fails.
export default defineConfig({ test: { testTimeout: 15_000, hookTimeout: 30_000 } });
