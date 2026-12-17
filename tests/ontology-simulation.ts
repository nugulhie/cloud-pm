import assert from "node:assert/strict";
import { Service } from "../src/core/service";
import { Store } from "../src/db/store";
import { DomainError } from "../src/core/model";

process.env.ONTOLOGY_BASE_URL = "https://ontology.example.test";
process.env.ONTOLOGY_SERVICE_TOKEN = "synthetic-ontology";
delete process.env.DEMO_MODE;
const store = new Store();
try {
  const service = new Service(store, {
    role: "write",
    workspaceRole: "owner",
    userId: "test",
    name: "pm",
    repositories: ["demo/api"],
  });
  const project = "booking";
  await service.saveProject({
    id: project,
    name: "예약",
    goal: "",
    repositories: ["demo/api"],
  });
  const call = async (op: string, values = {}) =>
    service.ontology(op, { project, ...values }) as Promise<any>;
  const state = async (values: object) => {
    const result = await fetch("https://ontology.example.test/__mock/state", {
      method: "POST",
      body: JSON.stringify(values),
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(result.status, 200);
    return result.json();
  };
  assert.ok((await call("topics", { q: "예약" })).items.length);
  const area = (await call("topics", { kind: "area" })).items[0];
  assert.equal(area.canCreateProject, true);
  await state({ mode: "lostOnce" });
  await call("create", {
    parentTopicId: area.topicId,
    title: "통합 예약",
    summary: "예약",
    bodyMd: "# 예약",
    revision: 0,
  });
  assert.equal((await state({ mode: "", conflicts: 1 })).creates.length, 1);
  assert.equal((await call("sync")).count, 3);
  assert.equal(
    (await call("search", { type: "term", query: "결제" })).results[0].title,
    "예약금",
  );
  assert.equal((await call("sync")).changed, false);
  assert.equal((await state({ mode: "denied" })).etag, 1);
  await assert.rejects(
    call("sync"),
    (e: unknown) => e instanceof DomainError && e.status === 403,
  );
  assert.equal((await service.dashboard()).knowledge.length, 0);
  console.log("온톨로지 생성 복구·일관된 수집·검색·304·권한 회수 확인");
} finally {
  await store.close();
}
