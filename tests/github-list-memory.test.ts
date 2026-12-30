import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Service } from "../src/core/service";
import { Store } from "../src/db/store";
import type { GitHubItem } from "../src/core/model";

const pr = (repository: string, number: number, body: string): GitHubItem => ({
  id: `${repository}#${number}`,
  repository,
  number,
  kind: "pr",
  title: "변경",
  body,
  author: "dev",
  assignees: [],
  reviewers: [],
  state: "open",
  url: `https://github.com/${repository}/pull/${number}`,
  updatedAt: "2026-12-30T00:00:00.000Z",
  files: Array.from({ length: 25 }, (_, i) => ({
    path: `src/${i}.ts`,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: "가".repeat(20000),
  })),
});

test("목록은 PR 본문과 diff를 읽지 않고 필요한 기능에서만 제한해서 읽는다", async () => {
  const store = new Store(
    undefined,
    join(await mkdtemp(join(tmpdir(), "pm-")), "db"),
  );
  try {
    const service = new Service(store, { name: "pm", role: "write" });
    await service.saveProject({
      id: "p",
      name: "프로젝트",
      goal: "목표",
      repositories: ["org/repo"],
    });
    for (const item of [
      pr("org/repo", 1, "예약 취소"),
      pr("org/other", 2, "예약 취소"),
    ])
      await store.save("github", item.id, item, "sync");

    const { items } = await service.dashboard();
    assert.equal(items.length, 2);
    for (const { data } of items) {
      assert.equal("body" in data, false);
      assert.equal("files" in data, false);
    }

    // 작업으로 가져올 때는 원본 본문을 그대로 사용한다.
    await service.importItems({ project: "p", items: ["org/repo#1"] });
    const task = (await service.dashboard()).tasks[0]!.data;
    assert.equal(task.description, "예약 취소");

    // 본문 키워드로 찾되 프로젝트 저장소로 범위를 제한한다.
    await service.saveTask({
      id: "t",
      project: "p",
      title: "취소",
      assignee: "dev",
      status: "ready",
    });
    assert.deepEqual(
      (await service.suggestLinks("t")).map((l) => l.item),
      ["org/repo#1"],
    );

    let input: { items: GitHubItem[] } | undefined;
    const analysis = await service.analyzeProject("p", {
      json: async (_: string, value: unknown) => {
        input = value as { items: GitHubItem[] };
        return {
          summary: "요약",
          facts: [],
          interpretations: [],
          unknowns: [],
        };
      },
    });
    assert.deepEqual(
      input?.items.map((i) => i.id),
      ["org/repo#1"],
    );
    assert.equal(input?.items[0]?.body, "예약 취소");
    assert.equal(input?.items[0]?.files?.length, 20);
    assert.equal(input?.items[0]?.files?.[0]?.patch, "가".repeat(5000));
    assert.equal(analysis.truncated, true);

    const limited = new Service(store, {
      name: "limited",
      role: "write",
      repositories: ["org/repo"],
    });
    assert.deepEqual(
      [...(await limited.githubBodies(["org/repo#1", "org/other#2"])).keys()],
      ["org/repo#1"],
    );
    // 목록 조회가 원본 레코드를 바꾸지 않는다.
    assert.equal((await service.githubItem("org/repo#1")).files?.length, 25);
  } finally {
    await store.close();
  }
});
