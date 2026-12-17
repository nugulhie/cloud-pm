import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = "http://127.0.0.1:3107",
  ontology = "http://127.0.0.1:4937";
const directory = (process.env.ONTOLOGY_E2E_DIR ??= mkdtempSync(
  join(tmpdir(), "cloud-pm-e2e-"),
));
export default defineConfig({
  testDir: "./tests/helpers",
  testMatch: "ontology.spec.ts",
  timeout: 90000,
  workers: 1,
  outputDir: join(directory, "results"),
  use: {
    baseURL: url,
    channel: "chrome",
    viewport: { width: 1440, height: 960 },
  },
  webServer: [
    {
      command: "node postman/mocks/ontology/default.cjs",
      env: { PORT: "4937" },
      url: ontology + "/__mock/state",
      reuseExistingServer: false,
    },
    {
      command: "next dev -H 127.0.0.1 -p 3107",
      url,
      reuseExistingServer: false,
      timeout: 120000,
      env: {
        NEXT_DIST_DIR: ".next-e2e",
        APP_URL: url,
        DEMO_MODE: "true",
        DATABASE_URL: "",
        DATA_DIR: join(directory, "db"),
        GITHUB_ORG: "",
        GITHUB_TOKEN: "",
        GITHUB_APP_ID: "",
        GITHUB_SYNC_SINCE: "",
        ONTOLOGY_BASE_URL: ontology,
        ONTOLOGY_SERVICE_TOKEN: "synthetic-ontology",
      },
    },
  ],
});
