import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  applyDashboardDelta,
  parseDashboardVersion,
} from "../src/core/dashboard-delta";
import type { GitHubItem } from "../src/core/model";
import { Service } from "../src/core/service";
import { Store } from "../src/db/store";
import { createMcpServer } from "../src/mcp/server";

const item = (repository: string, number: number): GitHubItem => ({
  id: `${repository}#${number}`,
  repository,
  number,
  kind: "pr",
  title: `변경 ${number}`,
  body: "본문",
  author: "dev",
  assignees: [],
  reviewers: [],
  state: "open",
  url: `https://github.com/${repository}/pull/${number}`,
  updatedAt: "2026-12-30T00:00:00.000Z",
  files: [
    {
      path: "a.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "+",
    },
  ],
});
async function setup() {
  const store = new Store();
  const service = new Service(store, { name: "pm", role: "write" });
  for (const id of ["a", "b"]) {
    await service.saveProject({
      id,
      name: id,
      goal: "목표",
      repositories: [`org/${id}`],
    });
    await service.saveTask({
      id: `task-${id}`,
      project: id,
      title: "작업",
      assignee: "dev",
      status: "ready",
    });
    for (const number of [1, 2])
      await store.save(
        "github",
        `org/${id}#${number}`,
        item(`org/${id}`, number),
        "sync",
      );
    await service.linkTask(`task-${id}`, `org/${id}#1`);
  }
  // 변경분 조회의 겹침 구간보다 오래된 상태로 만든다.
  await store.query(
    "UPDATE records SET updated_at=now()-interval '1 day'+(row_number*interval '1 hour') FROM (SELECT kind k,id i,row_number() OVER (ORDER BY kind,id) FROM records) r WHERE kind=k AND id=i",
  );
  return { store, service };
}
type Full = Awaited<ReturnType<Service["dashboard"]>>;

test("화면은 바뀐 부분만 받고 병합 결과는 전체 조회와 같다", async () => {
  const { store, service } = await setup();
  try {
    const first = await service.dashboardUpdate();
    assert.ok(!("delta" in first.body));
    let data = first.body as Full;
    let version = first.version;
    const sync = async () => {
      const next = await service.dashboardUpdate(version);
      assert.ok("delta" in next.body);
      const merged = applyDashboardDelta(data, next.body);
      assert.ok(merged);
      const { briefing: _a, ...actual } = merged;
      const { briefing: _b, ...expected } = await service.dashboard();
      assert.deepEqual(actual, expected);
      data = merged;
      version = next.version;
      return next.body;
    };
    assert.deepEqual(await sync(), { delta: true });

    // 태스크와 연결되지 않은 PR 변경은 그 행만 보낸다.
    await store.upsert(
      "github",
      "org/a#2",
      { ...item("org/a", 2), title: "수정" },
      "sync",
    );
    let delta = await sync();
    assert.equal(delta.core, undefined);
    assert.deepEqual(
      delta.items?.rows.map((r) => r.data.id),
      // 직전 변경 시각과 겹치는 org/b#2는 누락 방지를 위해 다시 온다.
      ["org/a#2", "org/b#2"],
    );
    assert.equal("body" in delta.items!.rows[0]!.data, false);

    // 연결된 PR의 CI 실패는 확인 필요 목록에도 반영된다.
    await store.upsert(
      "github",
      "org/a#1",
      { ...item("org/a", 1), ci: { state: "failure", url: "" } },
      "sync",
    );
    delta = await sync();
    assert.match(JSON.stringify(delta.core?.attention), /연결 PR의 CI 실패/);

    await store.save("github", "org/a#3", item("org/a", 3), "sync");
    delta = await sync();
    assert.equal(delta.items?.count, 5);

    const task = (await service.readOne("task", "task-a"))!;
    await service.saveTask({ ...task.data, title: "새 제목" }, task.revision);
    delta = await sync();
    assert.ok(delta.core);
    assert.equal(delta.items, undefined);
  } finally {
    await store.close();
  }
});

test("버전이 없거나 맞지 않거나 접근 범위가 바뀌면 이전 자료를 남기지 않는다", async () => {
  const { store, service } = await setup();
  try {
    const first = await service.dashboardUpdate();
    for (const version of [undefined, "", "x", first.version + "0".repeat(20)])
      assert.ok(!("delta" in (await service.dashboardUpdate(version)).body));
    assert.equal(parseDashboardVersion("a.1.1.1"), null);

    // 저장소 권한이 줄면 전체 응답으로 교체한다.
    const limited = new Service(store, {
      name: "pm",
      role: "write",
      repositories: ["org/a"],
    });
    const reduced = (await limited.dashboardUpdate(first.version)).body as Full;
    assert.ok(!("delta" in reduced));
    assert.deepEqual(
      reduced.items.map((r) => r.data.repository),
      ["org/a", "org/a"],
    );

    // 항목 수와 revision 합이 같아도 저장소가 바뀌면 전체를 보낸다.
    const scoped = (repository: string) =>
      new Service(store, {
        name: "pm",
        role: "write",
        repositories: [repository],
      });
    const known = (await scoped("org/a").dashboardUpdate()).version;
    const moved = (await scoped("org/b").dashboardUpdate(known)).body as Full;
    assert.deepEqual(
      moved.items.map((r) => r.data.repository),
      ["org/b", "org/b"],
    );

    // 집계와 병합 결과가 다르면 화면이 전체를 다시 받도록 null을 반환한다.
    assert.equal(
      applyDashboardDelta(first.body as Full, {
        delta: true,
        items: { count: 4, revisions: 99, rows: [] },
      }),
      null,
    );
  } finally {
    await store.close();
  }
});

test("태스크·프로젝트 도구는 GitHub 항목을 읽지 않고 접근 범위를 지킨다", async () => {
  const { store } = await setup();
  const service = new Service(store, {
    name: "limited",
    role: "read",
    repositories: ["org/a"],
  });
  const server = createMcpServer(service),
    client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const read: string[] = [];
  const query = store.query.bind(store);
  store.query = (sql: string, values: unknown[] = []) => {
    if (/ data/.test(sql) && values.includes("github")) read.push(sql);
    return query(sql, values);
  };
  try {
    await server.connect(b);
    await client.connect(a);
    const call = async (name: string, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      return {
        error: !!response.isError,
        text: (response.content as { text: string }[])[0]!.text,
      };
    };
    for (const [name, args] of [
      ["get_task", { id: "task-a" }],
      ["get_project", { id: "a" }],
      ["list_projects", {}],
      ["list_tasks", {}],
      ["list_task_links", { task: "task-a" }],
      ["get_project_schedule", { project: "a" }],
      ["get_task_dependencies", { task: "task-a" }],
    ] as const) {
      const response = await call(name, args);
      assert.equal(response.error, false, name);
      assert.doesNotMatch(response.text, /org\/b|task-b/, name);
    }
    assert.deepEqual(read, []);
    for (const [name, args] of [
      ["get_task", { id: "task-b" }],
      ["get_project", { id: "b" }],
      ["list_task_links", { task: "task-b" }],
      ["get_project_schedule", { project: "b" }],
      ["get_task_dependencies", { task: "task-b" }],
    ] as const)
      assert.equal((await call(name, args)).error, true, name);
    assert.doesNotMatch(
      (await call("list_github_activities", { hideClosed: false })).text,
      /org\/b/,
    );
  } finally {
    await client.close();
    await server.close();
    await store.close();
  }
});
