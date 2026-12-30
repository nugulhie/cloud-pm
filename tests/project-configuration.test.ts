import assert from "node:assert/strict";
import test from "node:test";
import { stringify } from "yaml";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  declaredTopics,
  parseProjectYaml,
  type RepositoryConfiguration,
} from "../src/configuration/project";
import { GitHubClient, GitHubError } from "../src/github/client";
import { cacheCompletionIndex, GitHubChanges } from "../src/github/changes";
import { SyncQueue } from "../src/jobs/queue";
import { processNextJob } from "../src/jobs/worker";
import { Service } from "../src/core/service";
import { Store } from "../src/db/store";
import { DomainError, type Task } from "../src/core/model";
import { createMcpServer } from "../src/mcp/server";
import { GET } from "../src/app/api/[...path]/route";

const topicId = "11111111-1111-4111-8111-111111111111";
const manifest = {
  version: 1,
  workspace: "main",
  project: "p",
  ontology: { topicId },
};
const entry = {
  task: "t",
  completion: {
    all: [
      {
        pull_request: {
          repository: "org/repo",
          number: 1,
          state: "merged",
          target_branch: "main",
        },
      },
    ],
  },
};
function index(
  repository = "org/repo",
  topic = topicId,
): RepositoryConfiguration {
  const definition = parseProjectYaml(
    stringify({ ...manifest, ontology: { topicId: topic }, tasks: [entry] }),
  );
  const source = {
    repository,
    branch: "main",
    commitSha: "a".repeat(40),
    path: ".cloud-pm/project.yaml",
  };
  return {
    repository,
    branch: "main",
    commitSha: source.commitSha,
    project: { definition, source },
    tasks: definition.tasks.map((task) => ({
      definition: { ...task, version: 1, workspace: "main", project: "p" },
      source,
    })),
    errors: [],
  };
}
async function seed(store: Store, workspaceId = "main") {
  const service = new Service(store, {
    name: "writer",
    role: "write",
    workspaceId,
  });
  await service.saveProject({
    id: "p",
    name: "프로젝트",
    goal: "",
    repositories: ["org/repo", "org/config"],
  });
  await service.saveTask({
    id: "t",
    project: "p",
    title: "작업",
    status: "in_progress",
  });
  await service.saveTask({ id: "plain", project: "p", title: "수동 완료" });
  return service;
}

test("프로젝트 공통 연결에는 태스크 목록이 필요 없고 본문·잘못된 UUID·YAML 별칭은 거부한다", async () => {
  assert.equal(
    parseProjectYaml(
      await readFile("examples/projects/customer-platform.yaml", "utf8"),
    ).project,
    "customer-platform",
  );
  assert.deepEqual(parseProjectYaml(stringify(manifest)).tasks, []);
  const second = "22222222-2222-4222-8222-222222222222";
  assert.deepEqual(
    declaredTopics(
      parseProjectYaml(
        stringify({ ...manifest, ontology: { topicIds: [second, topicId] } }),
      ),
    ),
    [second, topicId],
  );
  const valid = stringify({ ...manifest, tasks: [entry] });
  for (const text of [
    valid + "\nversion: 1",
    valid + "\n---\nversion: 1",
    valid.replace("project: p", "project: &p p").replace("task: t", "task: *p"),
    stringify({ ...manifest, ontology: { topicId: "not-a-uuid" } }),
    stringify({ ...manifest, ontology: { topicIds: [] } }),
    stringify({ ...manifest, ontology: { topicIds: [topicId, topicId] } }),
    stringify({ ...manifest, ontology: { topicId, topicIds: [topicId] } }),
    stringify({ ...manifest, policies: [{ content: "원본 복제 금지" }] }),
    stringify({ ...manifest, tasks: [{ ...entry, project: "another" }] }),
    " ".repeat(65537),
  ])
    assert.throws(() => parseProjectYaml(text));
});

function fixture(
  options: {
    project?: string;
    legacy?: string;
    projectStatus?: number;
    legacyMissing?: boolean;
  } = {},
) {
  const requests: string[] = [];
  const client = new GitHubClient({
    rateKey: randomUUID(),
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      if (url.pathname === "/repos/org/repo")
        return Response.json({ default_branch: "release/main" });
      if (url.pathname.includes("/git/ref/"))
        return Response.json({
          object: { type: "commit", sha: "a".repeat(40) },
        });
      const file = (text: string) =>
        Response.json({
          type: "file",
          encoding: "base64",
          size: Buffer.byteLength(text),
          content: Buffer.from(text).toString("base64"),
        });
      if (url.pathname.endsWith("/project.yaml"))
        return options.projectStatus
          ? new Response("", { status: options.projectStatus })
          : file(options.project ?? stringify({ ...manifest, tasks: [entry] }));
      if (url.pathname.endsWith("/tasks"))
        return options.legacyMissing
          ? new Response("", { status: 404 })
          : Response.json(
              options.legacy
                ? [
                    {
                      type: "file",
                      name: "t.yaml",
                      path: ".cloud-pm/tasks/t.yaml",
                    },
                  ]
                : [],
            );
      if (url.pathname.endsWith("/t.yaml") && options.legacy)
        return file(options.legacy);
      throw new Error(`Unexpected request ${url.pathname}`);
    },
  });
  return { client, requests };
}

test("프로젝트 파일만 있는 저장소에서 공통 식별자를 상속하고 같은 SHA로 모든 파일을 읽는다", async () => {
  const { client, requests } = fixture({ legacyMissing: true });
  const loaded = await client.loadTasks("org/repo");
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(declaredTopics(loaded.project!.definition), [topicId]);
  assert.equal(loaded.tasks[0]?.definition.workspace, "main");
  assert.equal(loaded.tasks[0]?.definition.project, "p");
  assert.equal(loaded.tasks[0]?.definition.feature, undefined);
  assert.ok(
    requests
      .filter((p) => p.includes("/contents/"))
      .every((p) => p.endsWith(`?ref=${"a".repeat(40)}`)),
  );
});

test("프로젝트·개별 파일 중복은 모두 제외하고 다른 워크스페이스의 같은 ID는 구분한다", async () => {
  const legacy = { ...entry, version: 1, project: "p" };
  const duplicate = await fixture({
    legacy: stringify(legacy),
  }).client.loadTasks("org/repo");
  assert.equal(duplicate.tasks.length, 0);
  assert.equal(duplicate.errors.length, 2);
  assert.equal(duplicate.conflicts?.length, 2);
  const separate = await fixture({
    legacy: stringify({ ...legacy, workspace: "other" }),
  }).client.loadTasks("org/repo");
  assert.equal(separate.tasks.length, 2);
  assert.deepEqual(separate.errors, []);
});

test("없는 프로젝트 파일은 레거시를 유지하고 잘못된 파일과 권한 오류는 숨기지 않는다", async () => {
  const legacy = stringify({
    ...entry,
    version: 1,
    project: "p",
    feature: "f",
  });
  const compatible = await fixture({
    projectStatus: 404,
    legacy,
  }).client.loadTasks("org/repo");
  assert.equal(compatible.tasks.length, 1);
  assert.deepEqual(compatible.errors, []);
  const invalid = await fixture({
    project: "version: 2",
    legacyMissing: true,
  }).client.loadTasks("org/repo");
  assert.equal(invalid.tasks.length, 0);
  assert.equal(invalid.errors[0]?.path, ".cloud-pm/project.yaml");
  for (const status of [403, 500])
    await assert.rejects(
      fixture({ projectStatus: status }).client.loadTasks("org/repo"),
      GitHubError,
    );
});

test("태스크 목록에 없는 작업·하위 작업도 프로젝트 연결을 상속하며 워크스페이스·저장소 범위를 지킨다", async () => {
  const store = new Store();
  try {
    const service = await seed(store);
    const other = await seed(store, "other");
    await service.saveTask({
      id: "child",
      project: "p",
      parentId: "t",
      title: "하위 작업",
    });
    await cacheCompletionIndex(store, index());
    for (const task of ["t", "plain", "child"]) {
      const context = await service.getTaskConfiguration({ task });
      assert.equal(context.ontology?.topicId, topicId);
      assert.equal(context.ontology?.availability, "not_checked");
      assert.equal(context.inheritedFrom, "p");
      assert.equal(context.completion !== null, task === "t");
    }
    assert.equal(
      (await other.getTaskConfiguration({ task: "t" })).ontology,
      null,
    );
    const denied = new Service(store, {
      name: "limited",
      role: "read",
      repositories: ["org/repo"],
    });
    await assert.rejects(
      denied.getProjectConfiguration({ project: "p" }),
      (e) => e instanceof DomainError && e.status === 404,
    );
    await cacheCompletionIndex(
      store,
      index("org/outsider", "22222222-2222-4222-8222-222222222222"),
    );
    assert.equal(
      (await service.getProjectConfiguration({ project: "p" })).configuration
        .status,
      "configured",
    );
  } finally {
    await store.close();
  }
});

test("충돌·검증 실패·설정 삭제는 온톨로지 연결을 적용하지 않으며 조회가 원본을 수정하지 않는다", async () => {
  const store = new Store();
  try {
    const service = await seed(store);
    await cacheCompletionIndex(store, index());
    await cacheCompletionIndex(
      store,
      index("org/config", "22222222-2222-4222-8222-222222222222"),
    );
    const before = (
      await store.query<{ n: number }>("SELECT count(*)::int n FROM events")
    )[0]!.n;
    const conflict = await service.getTaskConfiguration({ task: "t" });
    assert.equal(conflict.configuration.status, "conflict");
    assert.equal(conflict.ontology, null);
    assert.equal(conflict.completion, null);
    assert.equal(
      (
        await store.query<{ n: number }>("SELECT count(*)::int n FROM events")
      )[0]!.n,
      before,
    );
    await cacheCompletionIndex(store, {
      ...index("org/config"),
      project: undefined,
      tasks: [],
      errors: [{ path: ".cloud-pm/project.yaml", message: "invalid" }],
    });
    assert.equal(
      (await service.getProjectConfiguration({ project: "p" })).configuration
        .status,
      "invalid",
    );
    for (const repository of ["org/repo", "org/config"])
      await cacheCompletionIndex(store, {
        repository,
        branch: "main",
        commitSha: "b".repeat(40),
        tasks: [],
        errors: [],
      });
    assert.equal(
      (await service.getProjectConfiguration({ project: "p" })).configuration
        .status,
      "unconfigured",
    );
    assert.equal(
      (await service.getTaskConfiguration({ task: "t" })).ontology,
      null,
    );
  } finally {
    await store.close();
  }
});

test("config 작업 큐는 프로젝트 완료 조건을 평가하고 다른 워크스페이스의 동일 태스크를 완료하지 않는다", async () => {
  const store = new Store();
  try {
    await seed(store);
    await seed(store, "other");
    await store.query(
      "INSERT INTO app_users(id,login,display_name,password_hash,github_cipher,github_last4) VALUES('owner','owner','테스트 소유자','','','')",
    );
    await store.query(
      "INSERT INTO workspace_settings(id,name,owner_id) VALUES('other','다른 공간','owner')",
    );
    const github = fixture({ legacyMissing: true }).client;
    github.readPullRequest = async () => ({
      state: "closed",
      mergedAt: "2026-12-11T00:00:00Z",
      observedAt: "2026-12-11T01:00:00Z",
      targetBranch: "main",
    });
    const queue = new SyncQueue(store);
    await queue.enqueue(randomUUID(), "push", "org/repo", {
      version: 1,
      type: "config",
    });
    const result = await processNextJob(store, (_repository, job) =>
      new GitHubChanges(store, github).process(job),
    );
    assert.equal(result?.status, "completed");
    assert.equal((await store.get<Task>("task", "t"))?.data.status, "done");
    assert.equal(
      (await store.forWorkspace("other").get<Task>("task", "t"))?.data.status,
      "in_progress",
    );
    assert.equal(
      (await store.get<Task>("task", "plain"))?.data.status,
      "backlog",
    );
    assert.equal(
      (
        await new Service(store, {
          name: "reader",
          role: "read",
        }).getTaskConfiguration({ task: "plain" })
      ).ontology?.topicId,
      topicId,
    );
  } finally {
    await store.close();
  }
});

test("구버전 색인은 프로젝트 지원 버전으로 한 번 갱신하고 갱신 후에는 다시 등록하지 않는다", async () => {
  const store = new Store();
  const old = process.env.GITHUB_ORG;
  process.env.GITHUB_ORG = "org";
  try {
    await store.save("repository", "org/repo", { name: "org/repo" }, "test");
    await store.save(
      "completion-config",
      "org/repo",
      { ...index(), formatVersion: undefined, project: undefined },
      "test",
    );
    const changes = new GitHubChanges(store, fixture().client);
    await changes.bootstrap();
    await changes.bootstrap();
    assert.equal((await new SyncQueue(store).list()).length, 1);
    await cacheCompletionIndex(store, index());
    await changes.bootstrap();
    assert.equal((await new SyncQueue(store).list()).length, 1);
    assert.equal(
      (
        await store.get<RepositoryConfiguration>(
          "completion-config",
          "org/repo",
        )
      )?.data.formatVersion,
      2,
    );
  } finally {
    await store.close();
    if (old === undefined) delete process.env.GITHUB_ORG;
    else process.env.GITHUB_ORG = old;
  }
});

test("다른 저장소에 유효한 조건이 있어도 이미 확인된 중복 설정을 우회해 완료하지 않는다", async () => {
  const store = new Store();
  try {
    const service = await seed(store);
    const duplicate = await fixture({
      legacy: stringify({ ...entry, version: 1, project: "p" }),
    }).client.loadTasks("org/repo");
    await cacheCompletionIndex(store, duplicate);
    const client = new GitHubClient({
      fetch: async () => {
        throw new Error("No network expected");
      },
    });
    client.loadTasks = async (repository) => index(repository);
    const queue = new SyncQueue(store);
    await queue.enqueue(randomUUID(), "push", "org/config", {
      version: 1,
      type: "config",
    });
    assert.equal(
      (
        await processNextJob(store, (_repository, job) =>
          new GitHubChanges(store, client).process(job),
        )
      )?.status,
      "completed",
    );
    assert.equal(
      (await store.get<Task>("task", "t"))?.data.status,
      "in_progress",
    );
    assert.equal(
      (await service.getTaskConfiguration({ task: "t" })).completion,
      null,
    );
  } finally {
    await store.close();
  }
});

test("수동 동기화에서 설정을 찾지 못하면 이전 연결·완료 조건 캐시를 사용하지 않는다", async () => {
  const store = new Store();
  const oldOrg = process.env.GITHUB_ORG,
    oldDemo = process.env.DEMO_MODE;
  process.env.GITHUB_ORG = "org";
  delete process.env.DEMO_MODE;
  try {
    await seed(store);
    await cacheCompletionIndex(store, index());
    const client = new GitHubClient();
    client.listOrganizationRepositories = async () => [
      { full_name: "org/repo" },
    ];
    client.get = async () => [];
    client.loadTasks = async () => {
      throw new GitHubError(404);
    };
    const service = new Service(
      store,
      { name: "writer", role: "write" },
      client,
    );
    assert.equal(
      (await service.getProjectConfiguration({ project: "p" })).ontology
        ?.topicId,
      topicId,
    );
    const run = await service.sync({ repositories: ["org/repo"] });
    assert.deepEqual(run.errors, []);
    assert.ok(
      run.warnings?.some((w) => w.includes("설정 경로 없음 또는 접근 불가")),
    );
    const context = await service.getTaskConfiguration({ task: "t" });
    assert.equal(context.ontology, null);
    assert.equal(context.completion, null);
    assert.equal(
      (await store.get<Task>("task", "t"))?.data.status,
      "in_progress",
    );
  } finally {
    await store.close();
    if (oldOrg === undefined) delete process.env.GITHUB_ORG;
    else process.env.GITHUB_ORG = oldOrg;
    if (oldDemo === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = oldDemo;
  }
});

test("HTTP 계약은 인증·입력·캐시·없는 항목을 검사하고 MCP 읽기 도구와 동일한 상속 결과를 준다", async () => {
  const keys = ["DEMO_MODE", "APP_READ_TOKEN", "APP_WRITE_TOKEN"] as const;
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  delete process.env.DEMO_MODE;
  process.env.APP_READ_TOKEN = "configuration-reader";
  process.env.APP_WRITE_TOKEN = "configuration-writer";
  const runtime = globalThis as typeof globalThis & { pmStore?: Store };
  const previous = runtime.pmStore;
  const store = new Store();
  runtime.pmStore = store;
  const server = createMcpServer(
    new Service(store, { name: "reader", role: "read" }),
  );
  const client = new Client({ name: "configuration-test", version: "1" });
  try {
    await seed(store);
    await cacheCompletionIndex(store, index());
    const get = (
      kind: "projects" | "tasks",
      query: string,
      token = "configuration-reader",
    ) =>
      GET(
        new Request(`http://localhost/api/${kind}/configuration?${query}`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
        { params: Promise.resolve({ path: [kind, "configuration"] }) },
      );
    assert.equal((await get("projects", "project=p", "")).status, 401);
    assert.equal((await get("tasks", "task=t", "bad")).status, 401);
    for (const query of ["", "project=p&unknown=1", "project=../p"])
      assert.equal((await get("projects", query)).status, 400);
    assert.equal((await get("projects", "project=missing")).status, 404);
    assert.equal((await get("tasks", "task=missing")).status, 404);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    for (const [kind, tool, args] of [
      ["projects", "get_project_configuration", { project: "p" }],
      ["tasks", "get_task_configuration", { task: "t" }],
    ] as const) {
      const response = await get(kind, new URLSearchParams(args).toString());
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const mcp = await client.callTool({ name: tool, arguments: args });
      assert.notEqual(mcp.isError, true);
      assert.deepEqual(
        JSON.parse((mcp.content as { text: string }[])[0]!.text),
        await response.json(),
      );
    }
    const tools = await client.listTools();
    assert.equal(
      tools.tools.find((t) => t.name === "get_task_configuration")?.annotations
        ?.readOnlyHint,
      true,
    );
    assert.equal(
      (
        await client.callTool({
          name: "get_task_configuration",
          arguments: { task: "missing" },
        })
      ).isError,
      true,
    );
  } finally {
    await client.close();
    await server.close();
    runtime.pmStore = previous;
    await store.close();
    for (const key of keys)
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
  }
});
