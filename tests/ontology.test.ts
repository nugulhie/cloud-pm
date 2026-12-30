import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { Server } from "node:http";
import { once } from "node:events";
import test, { after, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { POST as postMcp, GET as getMcp } from "../src/app/api/mcp/route";
import { Store } from "../src/db/store";
import { Service } from "../src/core/service";
import { Users } from "../src/users/service";
import { DomainError, type Actor } from "../src/core/model";
import { createMcpServer } from "../src/mcp/server";
import { generatedId, caches, connection } from "../src/ontology/storage";
import { ontologyTick, syncProject } from "../src/ontology/sync";
import { checkOntology } from "../src/ontology/check";
import { documentMeta } from "../src/ontology/contract";
import { configuredOntology } from "../src/ontology/client";
import { GET, POST } from "../src/app/api/[...path]/route";

// 이 파일의 직렬 테스트만 사용하는 인메모리 DB. PGlite의 WASM 인스턴스는 한 번만 초기화한다.
const memory = new Store();
after(async () => memory.close());

const uuid = (n: number) =>
  String(n).padStart(8, "0") + "-1234-4123-8123-000000000000";
const topicId = uuid(2),
  term = generatedId(uuid(3)),
  base = generatedId(uuid(4)),
  fee = generatedId(uuid(5));
const actor: Actor = {
  role: "write",
  workspaceRole: "owner",
  name: "planner",
  userId: "authenticated-pm",
  repositories: ["org/web", "org/api", "org/mobile"],
};
const project = "p",
  link = { project, topicId, revision: 0 };
const create = {
  project,
  parentTopicId: uuid(1),
  title: " 예약 ",
  summary: " 예약·취소 ",
  bodyMd: "안내\r\n본문",
  revision: 0,
};
const code = (status: number) => (e: unknown) =>
  e instanceof DomainError &&
  e.status === status &&
  !e.message.includes("synthetic-private");
function useHttpStore(t: TestContext, store: Store) {
  const root = globalThis as typeof globalThis & { pmStore?: Store };
  const previous = root.pmStore;
  root.pmStore = store;
  t.after(() => {
    root.pmStore = previous;
  });
}
async function setup(t: TestContext) {
  const server: Server = createRequire(import.meta.url)(
    "../postman/mocks/ontology/default.cjs",
  )();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const old = { ...process.env };
  process.env.ONTOLOGY_BASE_URL = url;
  process.env.ONTOLOGY_SERVICE_TOKEN = "synthetic-ontology";
  delete process.env.DEMO_MODE;
  delete process.env.GITHUB_APP_ID;
  delete process.env.GITHUB_ORG;
  const store = memory;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    for (const name of [
      "ONTOLOGY_BASE_URL",
      "ONTOLOGY_SERVICE_TOKEN",
      "DEMO_MODE",
      "GITHUB_APP_ID",
      "GITHUB_ORG",
    ]) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
  });
  await store.query(
    "TRUNCATE records, events, record_deletions, ontology_cache, ontology_service_state, sync_leases, app_users CASCADE",
  );
  await fetch(url + "/__mock/reset", { method: "POST" });
  const service = new Service(store, actor);
  const state = async (input: object = {}) => {
    const response = await fetch(url + "/__mock/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return response.json();
  };
  const call = async (operation: string, input: object = {}) =>
    service.ontology(operation, { project, ...input }) as Promise<any>;
  const add = async (id: string, repositories: string[], target = service) =>
    target.saveProject({ id, name: "예약", goal: "", repositories });
  await add(project, ["org/web", "org/api"]);
  const sync = async () => {
    await call("link", link);
    return call("sync");
  };
  const config = async () =>
    (await service.getProjectConfiguration({ project })).connection;
  return { store, service, call, state, add, sync, config };
}

test("직원과 모든 저장소 권한을 확인하고 서버 UUID를 YAML, 태스크와 대조한다", async (t) => {
  const { store, service, call, config, state } = await setup(t);
  const member = new Service(store, { ...actor, workspaceRole: "member" });
  const viewer = new Service(store, {
    ...actor,
    role: "read",
    workspaceRole: "viewer",
  });
  const outsider = new Service(store, { ...actor, repositories: ["org/api"] });
  await assert.rejects(outsider.ontology("topics", { project }), code(404));
  await assert.rejects(viewer.ontology("topics", { project }), code(403));
  await assert.rejects(viewer.ontology("link", link), code(403));
  await assert.rejects(
    new Service(store, { name: "legacy", role: "write" }).ontology(
      "link",
      link,
    ),
    code(404),
  );
  assert.equal((await state()).calls.length, 0);
  assert.equal(
    (await call("topics", { kind: "area" })).items[0].canCreateProject,
    true,
  );
  assert.equal((await call("topics", { q: "예약" })).items[0].topicId, topicId);
  await member.ontology("link", link);
  await assert.rejects(member.ontology("topics", { project }), code(403));
  await assert.rejects(
    member.ontology("unlink", { project, revision: 1 }),
    code(403),
  );
  await assert.rejects(
    member.ontology("link", { ...link, topicId: uuid(8), revision: 1 }),
    code(403),
  );
  await assert.rejects(call("link", link), code(409));
  for (const repository of ["org/api", "org/web"]) {
    const source = {
      repository,
      branch: "main",
      commitSha: "a".repeat(40),
      path: ".cloud-pm/project.yaml",
    };
    const definition = {
      version: 1,
      workspace: "main",
      project,
      tasks: [],
      ontology: { topicId: repository === "org/api" ? topicId : uuid(8) },
    };
    await store.save(
      "completion-config",
      repository,
      { ...source, project: { source, definition }, tasks: [], errors: [] },
      "index",
    );
  }
  assert.deepEqual(
    (await config()).repositories.map((r) => r.status),
    ["mismatch", "match"],
  );
  await service.saveTask({ id: "parent", project, title: "상위" });
  await service.saveTask({
    id: "child",
    project,
    title: "하위",
    parentId: "parent",
  });
  const ctx = await viewer.getTaskConfiguration({ task: "child" });
  assert.equal(ctx.ontology?.topicId, topicId);
  assert.equal(ctx.connection.canConfigure, false);
  assert.equal(ctx.configuration.status, "conflict");
  await call("sync");
  assert.equal((await viewer.dashboard()).knowledge.length, 3);
  assert.equal((await outsider.dashboard()).knowledge.length, 0);
  await assert.rejects(outsider.getKnowledgeImpact({ id: term }), code(404));
  await assert.rejects(
    viewer.ontology("search", {
      project,
      type: "term",
      query: "예약",
      topicId: uuid(8),
    }),
  );
  await call("unlink", { revision: 1 });
  await call("link", { topicId: uuid(8), revision: 2 });
  assert.equal((await viewer.dashboard()).knowledge.length, 0);
  await call("sync");
  await assert.rejects(service.getKnowledgeImpact({ id: base }), code(404));
  await call("unlink", { revision: 3 });
  assert.equal((await config()).topicId, null);
  assert.equal((await viewer.dashboard()).knowledge.length, 0);
  assert.ok(!JSON.stringify(await config()).includes("synthetic-ontology"));
});

test("신규 생성은 정규화된 요청을 먼저 저장하고 응답 유실 뒤 생성 권한 없이 같은 UUID를 복구한다", async (t) => {
  const { store, state, call, config } = await setup(t);
  await state({ mode: "lost" });
  await assert.rejects(call("create", create), code(503));
  const pending = (await connection(store, project))!;
  assert.equal((await config()).pending, true);
  const original = (await state()).creates[0];
  assert.deepEqual(pending.data.pending, original);
  assert.deepEqual(original.requestedBy, {
    externalUserId: actor.userId,
    displayName: actor.name,
  });
  assert.equal(original.title, "예약");
  assert.equal(original.bodyMd, "안내\n본문");
  assert.equal(original.summary, "예약·취소");
  await assert.rejects(call("create", { ...create, revision: 1 }), code(409));
  await state({ mode: "readOnly" });
  const result = await call("recover", { revision: 1 });
  assert.equal(result.topicId, uuid(71));
  assert.equal((await state()).creates.length, 1);
  assert.equal(
    (await connection(store, project))!.data.externalTopicKey,
    original.externalTopicKey,
  );
  await call("unlink", { revision: 2 });
  await state({ mode: "conflict" });
  await assert.rejects(call("create", { ...create, revision: 3 }), code(409));
  assert.notEqual(
    (await state()).creates[1].externalTopicKey,
    original.externalTopicKey,
  );
  assert.equal((await config()).conflict, true);
  await assert.rejects(
    call("recover", { revision: (await config()).revision }),
    code(409),
  );
  assert.equal((await config()).topicId, null);
});

test("수집 충돌 3회와 잘못된 페이지·순환은 이전 자료를 보존하고 재수집, ETag와 최종 버전 재확인을 지킨다", async (t) => {
  const { store, state, call, sync, config } = await setup(t);
  assert.equal((await sync()).count, 3);
  assert.equal((await call("sync")).changed, false);
  assert.equal((await state()).etag, 1);
  await state({ rev: 2, conflicts: 4 });
  await assert.rejects(call("sync"), code(409));
  assert.equal((await state()).conflicts, 1);
  assert.equal((await config()).availability, "changed");
  const snapshot = async () => (await caches(store, [project]))[0]!.snapshot;
  assert.equal((await snapshot())?.revision, "kr_1");
  assert.equal((await call("sync")).revision, "kr_6");
  for (const mode of ["incorrect", "partial", "cycle"]) {
    await state({ mode, rev: 7 });
    await assert.rejects(call("sync"), code(502));
    assert.equal((await snapshot())?.revision, "kr_6");
  }
  await state({ mode: "lateChange", rev: 7 });
  assert.equal((await call("sync")).revision, "kr_8");
  const calls = (await state()).calls as string[][];
  for (const [, path, r] of calls)
    if (path!.includes("/documents") || path!.includes("/dependencies"))
      assert.match(r!, /^kr_\d+$/);
  await state({ mode: "slow", rev: 9 });
  const first = call("sync");
  for (let i = 0; i < 80; i++) {
    if ((await state()).calls.some((c: string[]) => c[2] === "kr_9")) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await assert.rejects(call("sync"), code(409));
  await first;
});

test("정책 역방향 검토와 하위 작업을 연결하고 별칭만 바뀔 때는 검색만 갱신한다", async (t) => {
  const { store, service, state, call, sync } = await setup(t);
  await sync();
  const docs = (await service.dashboard()).knowledge;
  const glossary = docs.find((d) => d.data.id === term)!;
  assert.equal(glossary.data.status, null);
  assert.equal(glossary.data.ontology?.codeName, "booking_deposit");
  assert.equal(glossary.data.content, "예약 확정을 위해 미리 받는 금액");
  assert.deepEqual(docs.find((r) => r.data.id === fee)?.data.dependsOn, [base]);
  const prd = await service.saveRequirement({
    id: "r",
    project,
    featureName: "수수료 계산",
    policyIds: [fee],
    glossaryIds: [term],
  });
  assert.equal(prd!.data.ontologyReferences?.length, 2);
  await service.convertRequirements({
    entries: [{ id: "r", revision: 1 }],
    tasks: [{ id: "t", title: "계산" }],
  });
  await service.saveTask({ id: "sub", parentId: "t", title: "하위", project });
  const impact = await service.getKnowledgeImpact({ id: base });
  assert.equal(impact.summary.tasks, 2);
  assert.equal(impact.summary.requirements, 1);
  assert.equal(
    (await service.getKnowledgeImpact({ id: base, scope: "direct" })).summary
      .tasks,
    0,
  );
  await state({ rev: 2 });
  await call("sync");
  assert.equal((await store.list("change-review")).length, 0);
  const search = await call("search", { type: "term", query: "사전 결제" });
  assert.equal(search.results[0].id, term);
  await state({ rev: 3 });
  await call("sync");
  const changes = async () =>
    (await service.readWorkflow("changes", { project })) as any;
  const updated = (await changes()).items[0];
  assert.equal(updated.data.sourceId, base);
  assert.deepEqual(updated.data.targets.map((v: any) => v.id).sort(), [
    "r",
    "sub",
    "t",
  ]);
  assert.match(updated.data.before.content, /24시간 전/);
  assert.match(updated.data.after.content, /48시간 전/);
  await service.writeWorkflow("changes/update", {
    id: updated.data.id,
    revision: updated.revision,
    kind: "task",
    target: "t",
    targetRecordRevision: 1,
    status: "reviewed",
  });
  await state({ rev: 4 });
  await call("sync");
  assert.equal((await changes()).items.length, 2);
  const termChange = (await changes()).items.find(
    (r: any) => r.data.sourceId === term,
  );
  assert.equal(termChange.data.before.status, null);
  assert.equal(termChange.data.after.status, "active");
  assert.deepEqual(
    (await service.dashboard()).requirements[0]?.data.ontologyReferences,
    prd!.data.ontologyReferences,
  );
  await state({ mode: "denied" });
  await assert.rejects(call("sync"), code(403));
  assert.equal((await changes()).items.length, 0);
  assert.equal((await service.dashboard()).knowledge.length, 0);
  assert.ok(!JSON.stringify(await service.history()).includes("취소 기준"));
  assert.equal((await store.list("change-review")).length, 2);
});

test("공유 정책은 모든 참조 프로젝트 검증 후에만 잠그고 ID·원본·이력과 기존 용어 21개 별칭을 보존한다", async (t) => {
  const { store, service, call, add, sync } = await setup(t);
  await add("other", ["org/mobile"]);
  const legacy = {
    id: "legacy",
    name: "기준",
    kind: "policy",
    content: "예전 기준",
    status: "active",
  };
  const saved = await service.saveKnowledge(legacy);
  await service.saveKnowledge({
    ...legacy,
    id: "local",
    name: "관련 정책",
    content: "관련 지침",
    dependsOn: ["legacy"],
  });
  await service.saveRequirement({
    id: "r",
    project,
    featureName: "취소",
    policyIds: ["legacy"],
  });
  await service.saveRequirement({
    id: "other-r",
    project: "other",
    featureName: "모바일",
    policyIds: ["local"],
  });
  await sync();
  const map = { id: "legacy", revision: 1, docId: uuid(4), ifRevision: "kr_1" };
  await assert.rejects(call("map", map), code(409));
  await call("link", { ...link, project: "other", topicId: uuid(8) });
  await call("sync", { project: "other" });
  await assert.rejects(call("map", map), code(409));
  await call("link", { project: "other", topicId, revision: 1 });
  await call("sync", { project: "other" });
  const partial = new Service(store, {
    ...actor,
    repositories: ["org/web", "org/api"],
  });
  await assert.rejects(partial.ontology("map", { ...map, project }), code(404));
  const result = await call("map", map);
  assert.equal(result.projects, 2);
  assert.deepEqual(await store.get("knowledge", "legacy"), saved);
  const dash = await service.dashboard();
  assert.deepEqual(
    dash.requirements.find((r) => r.data.id === "r")?.data.policyIds,
    ["legacy"],
  );
  const mapped = dash.knowledge.filter((r) => r.data.id === "legacy");
  assert.equal(mapped.length, 2);
  assert.ok(mapped.every((r) => r.data.ontology?.docId === uuid(4)));
  assert.equal(
    (await service.getKnowledgeImpact({ id: "legacy" })).summary.requirements,
    2,
  );
  assert.equal(
    (await partial.getKnowledgeImpact({ id: "legacy" })).summary.requirements,
    1,
  );
  assert.equal((await store.list("change-review")).length, 2);
  await assert.rejects(service.saveKnowledge(legacy, 1), code(409));
  await assert.rejects(
    service.patchEntity({
      kind: "knowledge",
      id: "legacy",
      revision: mapped[0]!.revision,
      patch: { name: "변경" },
    }),
    code(409),
  );
  await assert.rejects(
    service.deleteKnowledge({ id: "legacy", revision: 1 }),
    code(409),
  );
  await assert.rejects(
    service.saveKnowledge({ ...legacy, id: fee }),
    code(409),
  );
  const oldTerm = {
    ...legacy,
    id: "old-term",
    kind: "glossary",
    content: "용어 설명",
    aliases: Array.from({ length: 21 }, (_, i) => "별칭" + i),
    editor: "기존",
  };
  await store.save("knowledge", oldTerm.id, oldTerm, "기존");
  await assert.rejects(
    call("map", { ...map, id: oldTerm.id, docId: uuid(3) }),
    /20개/,
  );
  assert.deepEqual((await store.get("knowledge", oldTerm.id))?.data, oldTerm);
  await call("unlink", { revision: 1 });
  assert.ok(
    !(await partial.dashboard()).knowledge.some((k) => k.data.id === "legacy"),
  );
  assert.ok(!JSON.stringify(await partial.history()).includes("예전 기준"));
  assert.ok(
    !JSON.stringify(await partial.readWorkflow("changes")).includes(
      "예전 기준",
    ),
  );
  assert.ok(JSON.stringify(await service.history()).includes("예전 기준"));
  await assert.rejects(
    partial.saveRequirement({
      id: "new-prd",
      project,
      featureName: "취소",
      policyIds: ["local"],
    }),
    /기준 정책을 볼 수 없습니다/,
  );
  const preserved = await partial.saveRequirement(
    { id: "r", project, featureName: "원래 참조 유지" },
    1,
  );
  assert.deepEqual(preserved?.data.policyIds, ["legacy"]);
  assert.deepEqual(await store.get("knowledge", "legacy"), saved);
});

test("여러 토픽의 문서를 합치고 추가·일부 해제·한 토픽의 비공개에도 나머지 정책을 유지한다", async (t) => {
  const { store, service, call, state, config, add } = await setup(t);
  await call("link", { topicId: uuid(8), revision: 0 });
  await call("sync");
  assert.equal((await service.dashboard()).knowledge.length, 2);
  await service.saveRequirement({
    id: "r",
    project,
    featureName: "예약",
    policyIds: [fee],
  });
  const member = new Service(store, { ...actor, workspaceRole: "member" });
  await assert.rejects(
    member.ontology("link", { ...link, revision: 1 }),
    code(403),
  );
  const added = await call("link", { ...link, revision: 1 });
  assert.deepEqual(added.topicIds, [uuid(8), topicId]);
  assert.equal(added.revision, 2);
  assert.equal((await call("link", { ...link, revision: 2 })).revision, 2);
  assert.equal((await config()).availability, "pending");
  assert.equal((await service.dashboard()).knowledge.length, 0);
  await call("sync");

  // 두 토픽에 모두 있는 문서는 하나로 보이고 의존관계는 합쳐진다.
  const rows = (await service.dashboard()).knowledge;
  assert.deepEqual(rows.map((r) => r.data.id).sort(), [term, base, fee].sort());
  assert.deepEqual(rows.find((r) => r.data.id === fee)?.data.dependsOn, [base]);
  assert.deepEqual(
    (await config()).topics.map((x) => [
      x.topicId,
      x.availability,
      x.documentCount,
    ]),
    [
      [uuid(8), "ready", 2],
      [topicId, "ready", 3],
    ],
  );
  const reviews = async () =>
    (await store.list<{ sourceId: string }>("change-review")).filter(
      (r) => r.data.sourceId === base,
    ).length;
  assert.equal(await reviews(), 0);
  const search = await call("search", { type: "policy", query: "취소" });
  assert.deepEqual(
    search.results.map((r: { id: string }) => r.id).sort(),
    [base, fee].sort(),
  );
  assert.equal(
    (await call("search", { type: "policy", query: "취소", topK: 1 })).results
      .length,
    1,
  );
  for (const [repository, topicIds] of [
    ["org/web", [topicId, uuid(8)]],
    ["org/api", [topicId]],
  ] as const) {
    const source = {
      repository,
      branch: "main",
      commitSha: "a".repeat(40),
      path: ".cloud-pm/project.yaml",
    };
    const definition = {
      version: 1,
      workspace: "main",
      project,
      tasks: [],
      ontology: { topicIds },
    };
    await store.save(
      "completion-config",
      repository,
      { ...source, project: { source, definition }, tasks: [], errors: [] },
      "index",
    );
  }
  assert.deepEqual(
    (await config()).repositories.map((r) => r.status),
    ["match", "mismatch"],
  );
  await state({ rev: 3 });
  await call("sync");
  assert.equal(await reviews(), 1);
  assert.equal((await call("sync")).changed, false);

  // 한 토픽이 비공개가 되면 그 토픽에만 있는 정책을 숨긴다. 다른 프로젝트의 같은 토픽도 즉시 숨긴다.
  await add("shared", ["org/mobile"]);
  await service.ontology("link", { project: "shared", topicId, revision: 0 });
  await service.ontology("sync", { project: "shared" });
  await state({ hiddenTopics: [topicId] });
  const partial = await call("sync");
  assert.equal(partial.count, 2);
  assert.deepEqual(
    (await config()).topics.map((x) => x.availability),
    ["ready", "missing"],
  );
  assert.deepEqual(
    (await service.dashboard()).knowledge.map((r) => r.data.id).sort(),
    [term, fee].sort(),
  );
  assert.equal(
    (await service.getProjectConfiguration({ project: "shared" })).connection
      .availability,
    "missing",
  );
  assert.equal(
    (await call("search", { type: "policy", query: "취소" })).results.length,
    1,
  );
  assert.equal((await call("sync")).changed, false);
  await state({ hiddenTopics: [] });
  assert.equal((await call("sync")).count, 3);

  await state({ hiddenTopics: [topicId, uuid(8)] });
  await assert.rejects(call("sync"), code(404));
  assert.equal((await service.dashboard()).knowledge.length, 0);
  await state({ hiddenTopics: [] });
  await call("sync");
  await assert.rejects(
    call("unlink", { topicId: uuid(9), revision: 2 }),
    code(409),
  );
  const removed = await call("unlink", { topicId: uuid(8), revision: 2 });
  assert.deepEqual(removed.topicIds, [topicId]);
  await call("sync");
  assert.equal((await service.dashboard()).knowledge.length, 3);
  const last = await call("unlink", { topicId, revision: 3 });
  assert.equal(last.topicId, null);
  assert.equal((await caches(store, [project])).length, 0);
});

test("토픽 하나만 저장한 기존 연결과 캐시를 그대로 읽고 두 번째 토픽을 추가한다", async (t) => {
  const { store, sync, call, config, service } = await setup(t);
  await sync();
  await store.query(
    "UPDATE records SET data=data-'topics' WHERE kind='ontology-link'",
  );
  await store.query(
    "UPDATE ontology_cache SET snapshot=jsonb_build_object('revision',snapshot#>'{topics,0,revision}','documents',snapshot#>'{topics,0,documents}')",
  );
  assert.equal((await service.dashboard()).knowledge.length, 3);
  assert.deepEqual(
    (await config()).topics.map((x) => [x.topicId, x.title, x.documentCount]),
    [[topicId, "예약 플랫폼", 3]],
  );
  assert.equal((await call("sync")).changed, false);
  const added = await call("link", { topicId: uuid(8), revision: 1 });
  assert.deepEqual(added.topicIds, [topicId, uuid(8)]);
  assert.equal((await call("sync")).count, 3);
});

test("작업자, 동일 UUID 공유, 프로젝트 간 격리 및 서비스 권한과 호출 한도를 검증한다", async (t) => {
  const { service, store, add, call, state, config } = await setup(t);
  await add("empty", ["org/mobile"]);
  await call("link", link);
  const other = new Service(store, { ...actor, workspaceId: "second" });
  await add(project, ["org/mobile"], other);
  await other.ontology("link", link);
  await state({ mode: "long" });
  await ontologyTick(store);
  const first = await service.dashboard(),
    second = await other.dashboard();
  assert.equal(
    first.knowledge.find((k) => k.data.id === term)?.data.content.length,
    12000,
  );
  assert.equal(second.knowledge.length, 3);
  const calls = (await state()).calls.length;
  await ontologyTick(store);
  assert.equal((await state()).calls.length, calls);
  await service.saveRequirement({
    id: "web-r",
    project,
    featureName: "웹",
    glossaryIds: [term],
  });
  await assert.rejects(
    service.saveRequirement({
      id: "bad",
      project: "empty",
      featureName: "비공개",
      glossaryIds: [term],
    }),
    code(400),
  );
  assert.equal(
    (await other.getKnowledgeImpact({ id: term })).summary.requirements,
    0,
  );
  await state({ mode: "expired" });
  await assert.rejects(call("sync"), code(403));
  assert.equal((await other.dashboard()).knowledge.length, 0);
  assert.equal((await config()).availability, "denied");
  await state({ mode: "" });
  await call("sync");
  assert.equal((await config()).availability, "ready");
  await state({ mode: "foreign" });
  await assert.rejects(
    call("search", { query: "예약", type: "term" }),
    code(502),
  );
  await state({ mode: "limited" });
  await assert.rejects(call("sync"), code(429));
  const after = (await state()).calls.length;
  await assert.rejects(call("sync"), code(429));
  await assert.rejects(other.ontology("sync", { project }), code(429));
  assert.equal((await state()).calls.length, after);
  assert.ok((await config()).retryAt);
  process.env.ONTOLOGY_BASE_URL = "http://ontology.example.test";
  assert.equal(configuredOntology(), null);
  assert.equal((await config()).availability, "disabled");
});

test("HTTP와 MCP의 원본 문서 조회·검색·연결 권한을 동일하게 적용한다", async (t) => {
  const { store, service } = await setup(t);
  useHttpStore(t, store);
  process.env.DEMO_MODE = "true";
  const request = async (op: string, body?: object) => {
    const path = ["ontology", op];
    const response = await (body ? POST : GET)(
      new Request(
        "http://localhost/api/ontology/" + op + "?project=p",
        body
          ? { method: "POST", body: JSON.stringify({ project, ...body }) }
          : {},
      ),
      { params: Promise.resolve({ path }) },
    );
    const data = await response.json();
    assert.doesNotMatch(
      JSON.stringify(data),
      /synthetic-ontology|synthetic-private|externalTopicKey/,
    );
    return { response, data };
  };
  assert.equal((await request("topics")).response.status, 200);
  assert.equal(
    (await request("link", { ...link, token: "forbidden" })).response.status,
    400,
  );
  const result = await request("link", link);
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get("cache-control"), "no-store");
  assert.equal((await request("sync", {})).data.count, 3);
  assert.equal(
    (await request("search", { type: "term", query: "booking_deposit" })).data
      .results[0].id,
    term,
  );
  for (const role of ["read", "write"] as const) {
    const target =
      role === "read" ? new Service(store, { ...actor, role }) : service;
    const server = createMcpServer(target),
      client = new Client({ name: "ontology-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      assert.ok(tools.includes("search_ontology"));
      assert.equal(tools.includes("list_ontology_topics"), role === "write");
      assert.equal(tools.includes("unlink_ontology_topic"), role === "write");
      const invoke = async (name: string, args: object) => {
        const res = await client.callTool({ name, arguments: { ...args } });
        assert.ok(!JSON.stringify(res).includes("synthetic-ontology"));
        return res;
      };
      const search = await invoke("search_ontology", {
        project,
        type: "term",
        query: "예약",
      });
      assert.ok(!search.isError, JSON.stringify(search));
      assert.ok(JSON.stringify(search).includes("예약금"));
      const outside = await invoke("search_ontology", {
        project,
        type: "term",
        query: "예약",
        topicId: uuid(8),
      });
      assert.equal(outside.isError, true);
      assert.equal(
        (await invoke("list_knowledge", { project: "no-such-project" }))
          .isError,
        true,
      );
      const detail = await invoke("get_knowledge", { project, id: base });
      assert.match(JSON.stringify(detail), /취소 기준/);
      if (role === "write") {
        const update = await invoke("update_knowledge_fields", {
          id: term,
          revision: 1,
          patch: { name: "다른 용어" },
        });
        assert.equal(update.isError, true);
        assert.equal(
          (await invoke("sync_ontology", { project })).isError,
          undefined,
        );
      }
    } finally {
      await client.close();
      await server.close();
    }
  }
});

test("작업자는 호출 한도 후 해당 페이지만 재개하고 자격 교체 뒤엔 같은 버전도 새로 검사한다", async (t) => {
  const { store, state, call, config, service } = await setup(t);
  await call("link", link);
  await state({ mode: "pauseOnce" });
  await ontologyTick(store);
  const calls = (await state()).calls as string[][];
  assert.equal((await config()).availability, "ready");
  assert.equal(calls.filter((r) => r[1]?.endsWith("/documents")).length, 2);
  assert.equal(calls.filter((r) => r[1]?.startsWith("/documents/")).length, 3);
  process.env.ONTOLOGY_SERVICE_TOKEN = "synthetic-rotated";
  assert.equal((await config()).availability, "pending");
  assert.equal((await service.dashboard()).knowledge.length, 0);
  await state({ calls: [] });
  await call("sync");
  const rotated = await state();
  assert.equal(rotated.etag, 0);
  assert.equal(
    rotated.calls.filter((r: string[]) => r[1]?.startsWith("/documents/"))
      .length,
    2,
  );
  await store.query(
    "UPDATE ontology_cache SET checked_at=now()-interval '5 minutes'",
  );
  assert.equal((await config()).availability, "stale");
  assert.equal((await service.dashboard()).knowledge.length, 0);
  await ontologyTick(store);
  assert.equal((await config()).availability, "ready");
  await state({ mode: "missing" });
  await assert.rejects(call("sync"), code(404));
  assert.equal((await config()).availability, "missing");
  assert.equal((await service.dashboard()).knowledge.length, 0);
});

test("최초 연결 전 후보 조회도 서비스 공통 Retry-After를 준수한다", async (t) => {
  const { state, call } = await setup(t);
  await state({ mode: "limited" });
  await assert.rejects(call("topics", {}), code(429));
  const before = (await state()).calls.length;
  await assert.rejects(call("topics", { q: "다시" }), code(429));
  assert.equal((await state()).calls.length, before);
});

test("수집 마지막 응답보다 권한 회수가 먼저 반영되면 기존과 신규 자료를 모두 숨긴다", async (t) => {
  const { sync, state, call, service, config } = await setup(t);
  await sync();
  await state({ rev: 2 });
  const original = globalThis.fetch;
  const ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let seen = 0;
  globalThis.fetch = async (url, init) => {
    const response = await original(url, init);
    if (String(url).endsWith("/knowledge-revision") && ++seen === 2) {
      ready.resolve();
      await release.promise;
    }
    return response;
  };
  t.after(() => {
    globalThis.fetch = original;
    release.resolve();
  });
  const collecting = call("sync");
  try {
    await Promise.race([
      ready.promise,
      collecting.then(() => assert.fail("최종 확인 누락")),
    ]);
    await state({ mode: "denied" });
    await assert.rejects(call("topics"), code(403));
  } finally {
    release.resolve();
  }
  await assert.rejects(collecting, /접근 범위가 변경/);
  assert.equal((await config()).availability, "denied");
  assert.equal((await service.dashboard()).knowledge.length, 0);
  await state({ mode: "" });
  assert.equal((await call("sync")).revision, "kr_2");
});

test("사용 중단된 정책도 표시하고 GitHub 미리보기에는 원격 본문 대신 문서와 버전만 넣는다", async (t) => {
  const { sync, state, call, service } = await setup(t);
  await state({ mode: "retired" });
  await sync();
  const policy = (await service.dashboard()).knowledge.find(
    (d) => d.data.id === base,
  )!;
  assert.equal(policy.data.status, "deprecated");
  assert.equal(policy.data.ontology?.sourceStatus, "retired");
  assert.equal(
    (
      await call("search", {
        query: "기준",
        type: "policy",
        status: "deprecated",
      })
    ).results[0].id,
    base,
  );
  await service.saveRequirement({
    id: "preview",
    project,
    featureName: "미리보기",
    policyIds: [base],
    glossaryIds: [term],
  });
  await service.convertRequirements({
    entries: [{ id: "preview", revision: 1 }],
    tasks: [{ id: "task", title: "취소" }],
  });
  const input = {
    id: "preview",
    revision: 2,
    repository: "org/api",
    taskId: "task",
  };
  const issue = await service.previewRequirementIssue(input);
  assert.ok(issue.body.includes(uuid(4)) && issue.body.includes(uuid(40)));
  assert.ok(issue.body.includes(uuid(3)) && issue.body.includes(uuid(30)));
  assert.ok(!issue.body.includes(policy.data.content));
  assert.doesNotMatch(issue.body, /예약 확정을 위해 미리/);
  await call("unlink", { revision: 1 });
  await assert.rejects(
    service.previewRequirementIssue(input),
    /참조 문서를 확인/,
  );
});

test("운영 점검은 지정한 시험 토픽을 GET으로만 읽고 원문이나 자격을 출력하지 않는다", async (t) => {
  const { state, store } = await setup(t);
  await assert.rejects(checkOntology("untrusted"), /UUID/);
  assert.equal((await state()).calls.length, 0);
  assert.deepEqual(await checkOntology(topicId), {
    policies: 2,
    terms: 1,
    dependencies: 1,
  });
  const calls = (await state()).calls as string[][];
  assert.ok(calls.length > 0 && calls.every((c) => c[0] === "GET"));
  assert.equal((await store.list("ontology-link")).length, 0);
  await state({ mode: "denied" });
  await assert.rejects(checkOntology(topicId), code(403));
});

test("재연결 후 문서 수정 번호가 같아도 상태와 내용이 다르면 과거 검토를 완료할 수 없다", async (t) => {
  const { service, call, state, sync } = await setup(t);
  await sync();
  await service.saveRequirement({
    id: "r",
    project,
    featureName: "환불",
    policyIds: [base],
  });
  await state({ rev: 3 });
  await call("sync");
  const list = async () =>
    ((await service.readWorkflow("changes", { project })) as any).items;
  const review = (await list())[0];
  await call("unlink", { revision: 1 });
  await call("link", { topicId, revision: 2 });
  await call("sync");
  await state({ rev: 4, mode: "retired" });
  await call("sync");
  const updated = await list();
  assert.equal(updated.length, 2);
  const old = updated.find((r: any) => r.data.id === review.data.id);
  assert.equal(old.data.sourceRevision, updated[0].data.sourceRevision);
  assert.equal(old.sourceCurrentRevision, null);
  await assert.rejects(
    service.writeWorkflow("changes/update", {
      id: review.data.id,
      revision: review.revision,
      kind: "requirement",
      target: "r",
      targetRecordRevision: 1,
      status: "reviewed",
    }),
    /후속 변경/,
  );
});

test("새 자격의 첫 수집이 실패해도 작업자는 재시도 시각을 지키고 이전 자격의 자료를 재사용하지 않는다", async (t) => {
  const { store, call, sync, state, config } = await setup(t);
  await sync();
  process.env.ONTOLOGY_SERVICE_TOKEN = "synthetic-rotated";
  await state({ mode: "offline", calls: [] });
  await ontologyTick(store);
  assert.equal((await config()).availability, "unavailable");
  await state({ mode: "" });
  await ontologyTick(store);
  assert.equal((await state()).calls.length, 1);
  await call("sync");
  const calls = await state();
  assert.equal(calls.etag, 0);
  assert.equal(
    calls.calls.filter((r: string[]) => r[1]?.startsWith("/documents/")).length,
    2,
  );
  assert.equal((await config()).availability, "ready");
});

test("정책 본문과 버전이 같아도 의존 관계 제거는 영향과 검토에 반영하고 본문을 재사용한다", async (t) => {
  const { service, call, sync, state } = await setup(t);
  await sync();
  await service.saveRequirement({
    id: "fee-r",
    project,
    featureName: "수수료 계산",
    policyIds: [fee],
  });
  const impact = async () =>
    (await service.getKnowledgeImpact({ id: base })).summary.requirements;
  assert.equal(await impact(), 1);
  await state({ rev: 2, mode: "noDependency", calls: [] });
  await call("sync");
  const changes = (await service.readWorkflow("changes", { project })) as any;
  assert.equal(changes.items.length, 1);
  const { sourceId, before, after, targets } = changes.items[0].data;
  assert.equal(sourceId, fee);
  assert.deepEqual(before.dependsOn, [base]);
  assert.deepEqual(after.dependsOn, []);
  assert.equal(before.content, after.content);
  assert.equal(targets[0].id, "fee-r");
  assert.equal(await impact(), 0);
  assert.equal(
    (await state()).calls.some((c: string[]) =>
      c[1]?.startsWith("/documents/"),
    ),
    false,
  );
});

test("로그인한 PM의 세션과 조회용 MCP 토큰 모두 저장소 권한 회수를 즉시 반영한다", async (t) => {
  const { store, sync, state } = await setup(t);
  useHttpStore(t, store);
  await sync();
  const users = new Users(store);
  const pm = await users.register({
    login: "ontology-pm",
    displayName: "기획자",
    password: "synthetic-browser-password",
  });
  const grant = (repositories: string[]) =>
    store.query("UPDATE app_users SET repositories=$2::jsonb WHERE id=$1", [
      pm.user.id,
      JSON.stringify(repositories),
    ]);
  await grant(["org/web", "org/api"]);
  const session = new Request("http://localhost/api/dashboard", {
    headers: { cookie: "pm_session=" + pm.token },
  });
  const connect = async (role: "read" | "write") => {
    const { token } = await users.rotateApiToken(session, role);
    const client = new Client({ name: "ontology-http-test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/api/mcp"), {
        requestInit: { headers: { authorization: "Bearer " + token } },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          assert.equal(request.url, "http://localhost/api/mcp");
          const res =
            request.method === "POST" ? await postMcp(request) : await getMcp();
          assert.equal(res.headers.get("Cache-Control"), "no-store");
          return res;
        },
      }),
    );
    t.after(async () => client.close());
    return { client, token };
  };
  const writer = await connect("write");
  const syncRequest = { name: "sync_ontology", arguments: { project } };
  assert.equal((await writer.client.callTool(syncRequest)).isError, undefined);
  const token = await connect("read");
  await assert.rejects(writer.client.listTools());
  const names = (await token.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes("search_ontology"));
  assert.ok(!names.includes("sync_ontology"));
  assert.equal((await token.client.callTool(syncRequest)).isError, true);
  const searchRequest = {
    name: "search_ontology",
    arguments: { project, type: "term", query: "예약금" },
  };
  assert.match(
    JSON.stringify(await token.client.callTool(searchRequest)),
    /예약금/,
  );
  await state({ mode: "searchDown" });
  const unavailable = await token.client.callTool(searchRequest);
  assert.equal(unavailable.isError, true);
  assert.doesNotMatch(
    JSON.stringify(unavailable),
    /synthetic-private|synthetic-ontology/,
  );
  await state({ mode: "" });
  const bearer = new Request("http://localhost/api/mcp", {
    headers: { authorization: "Bearer " + token.token },
  });
  const resolve = async (req: Request) =>
    new Service(store, (await users.resolve(req)).actor);
  await state({ calls: [] });
  for (const request of [session, bearer]) {
    const service = await resolve(request);
    assert.equal((await service.dashboard()).knowledge.length, 3);
  }
  await assert.rejects(
    (await resolve(bearer)).ontology("sync", { project }),
    code(403),
  );
  await grant(["org/api"]);
  const denied = await token.client.callTool(searchRequest);
  assert.equal(denied.isError, true);
  assert.doesNotMatch(JSON.stringify(denied), /예약금/);
  for (const request of [session, bearer]) {
    const service = await resolve(request);
    assert.equal((await service.dashboard()).knowledge.length, 0);
    await assert.rejects(
      service.ontology("search", { project, type: "term", query: "예약" }),
      code(404),
    );
  }
  assert.equal((await state()).calls.length, 0);
});

test("용어 정의와 별칭 한도는 유니코드 문자 단위로 검사하고 초과분을 자르지 않는다", () => {
  const metadata = (definition: string, aliases: string[]) =>
    documentMeta.safeParse({
      type: "term",
      docId: uuid(3),
      versionId: uuid(30),
      title: "결제",
      documentState: "active",
      documentUpdatedAt: "2026-12-15T00:00:00Z",
      membership: "about",
      status: "draft",
      summary: definition,
      frontmatter: { definition, aliases },
    });
  const full = "한".repeat(11999) + "💳";
  const aliases = Array.from({ length: 20 }, (_, i) => "별칭" + i);
  aliases[0] = "가".repeat(99) + "💳";
  const result = metadata(full, aliases);
  assert.equal(result.success, true);
  assert.equal(result.data.summary, full);
  assert.deepEqual(result.data.frontmatter, { definition: full, aliases });
  assert.equal(metadata(full + "가", aliases).success, false);
  assert.equal(metadata(full, [...aliases, "초과"]).success, false);
  assert.equal(metadata(full, [aliases[0] + "가"]).success, false);
});

test("먼저 끝난 작업자의 확인 시각과 재시도 대기를 뒤늦게 시작한 수집도 지킨다", async (t) => {
  const { store, call, state, sync, config } = await setup(t);
  const client = configuredOntology()!;
  await sync();
  await state({ calls: [] });
  // 두 작업자가 이미 같은 프로젝트를 대기열에 넣었다. 두 번째가 잠금을 얻기 전에 첫 번째가 끝났다.
  await syncProject(store, client, project);
  assert.equal((await state()).calls.length, 0);
  await call("sync");
  assert.equal((await state()).calls.length, 1);
  await store.query(
    "UPDATE ontology_cache SET checked_at=now()-interval '2 minutes'",
  );
  await state({ mode: "offline", calls: [] });
  await ontologyTick(store);
  assert.equal((await config()).availability, "unavailable");
  await state({ mode: "" });
  await syncProject(store, client, project);
  assert.equal((await state()).calls.length, 1);
  await store.query(
    "UPDATE ontology_cache SET retry_at=now()-interval '1 minute'",
  );
  await ontologyTick(store);
  assert.equal((await config()).availability, "ready");
});
