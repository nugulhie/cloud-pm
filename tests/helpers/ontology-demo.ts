import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedDemo } from "../../src/core/demo";
import { Service } from "../../src/core/service";
import { Store } from "../../src/db/store";

const require = createRequire(import.meta.url);
const host = "127.0.0.1",
  port = "3108";
const app = "http://" + host + ":" + port;
const mock: Server = require("../../postman/mocks/ontology/default.cjs")();
const directory = await mkdtemp(join(tmpdir(), "cloud-pm-ontology-demo-"));

async function prepare(base: string) {
  const store = new Store(undefined, directory);
  try {
    await seedDemo(store);
    const service = new Service(store, { name: "demo", role: "write" });
    const project = "customer-platform";
    const topics = await service.ontology("topics", {
      project,
      q: "예약 플랫폼",
    });
    if (!topics || !("items" in topics) || !topics.items[0])
      throw new Error("데모 프로젝트가 없습니다.");
    await service.ontology("link", {
      project,
      topicId: topics.items[0].topicId,
      revision: 0,
    });
    await service.ontology("sync", { project });
    const { knowledge } = await service.dashboard();
    const id = (name: string) =>
      knowledge.find((r) => r.data.name === name)!.data.id;
    const prd = await service.saveRequirement({
      id: "booking-change",
      project,
      featureName: "예약 변경",
      description:
        "취소 시점에 따라 예약금에서 차감할 수수료를 계산하고 변경 전에 안내한다.",
      policyIds: [id("취소 수수료")],
      glossaryIds: [id("예약금")],
    });
    await service.convertRequirements({
      entries: [{ id: prd!.data.id, revision: prd!.revision }],
      tasks: [
        {
          id: "booking-api",
          title: "취소 수수료 계산 API",
          repository: "demo/backend",
          assignee: "minji",
        },
        {
          id: "booking-web",
          title: "예약 변경 수수료 안내",
          repository: "demo/frontend",
          assignee: "junho",
        },
      ],
    });
    // 본문 변경을 한 번 수집해 간접 참조 PRD와 담당 태스크의 검토를 미리 만든다.
    const update = await fetch(base + "/__mock/state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rev: 3 }),
    });
    if (!update.ok) throw new Error("데모 정책을 준비하지 못했습니다.");
    await service.ontology("sync", { project });
  } finally {
    await store.close();
  }
}

let web: ChildProcess | undefined;
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  web?.kill("SIGTERM");
}
// npm도 종료 신호를 전달할 수 있어 중복 신호는 무시하고 서버 종료를 기다린다.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, stop);

try {
  mock.listen(0, host);
  await once(mock, "listening");
  const address = mock.address();
  if (!address || typeof address === "string")
    throw new Error("모의 서버를 실행하지 못했습니다.");
  const base = "http://" + host + ":" + address.port;
  Object.assign(process.env, {
    NODE_ENV: "development",
    NEXT_DIST_DIR: ".next-e2e",
    NEXT_TELEMETRY_DISABLED: "1",
    APP_URL: app,
    DEMO_MODE: "true",
    DATA_DIR: directory,
    DATABASE_URL: "",
    GITHUB_ORG: "",
    GITHUB_TOKEN: "",
    GITHUB_APP_ID: "",
    GITHUB_SYNC_SINCE: "",
    GITHUB_WEBHOOK_SECRET: "",
    GITHUB_APP_WEBHOOK_SECRET: "",
    ANTHROPIC_API_KEY: "",
    ONTOLOGY_BASE_URL: base,
    ONTOLOGY_SERVICE_TOKEN: "synthetic-ontology",
  });
  await prepare(base);
  if (!stopping) {
    console.log("온톨로지 데모 · " + app + "/?view=policies");
    console.log(
      "‘취소 기준’에서 ‘연결·영향 보기’를 선택하세요. 종료하면 데모 자료가 삭제됩니다.",
    );
    web = spawn(
      process.execPath,
      [require.resolve("next/dist/bin/next"), "dev", "-H", host, "-p", port],
      { stdio: "inherit" },
    );
    const [code] = await once(web, "exit");
    process.exitCode = code ?? 0;
  }
} finally {
  mock.close();
  mock.closeAllConnections();
  await rm(directory, { recursive: true, maxRetries: 3 });
}
