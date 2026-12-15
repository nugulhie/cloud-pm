import assert from "node:assert/strict";
import test from "node:test";
import {
  knowledgeInput,
  type KnowledgeEntry,
} from "../src/core/knowledge-model";
import { Service } from "../src/core/service";
import { Store } from "../src/db/store";

const term = {
  id: "prd",
  kind: "glossary",
  name: "PRD",
  content: "제품 요구사항 문서",
};
const aliases = Array.from({ length: 30 }, (_, i) => `별칭${i + 1}`);

test("용어 입력은 별칭·약어를 합산하며 정책과 용어의 한도를 구분한다", () => {
  const input = (count: number) =>
    knowledgeInput.safeParse({ ...term, aliases: aliases.slice(0, count) });
  assert.equal(input(20).success, true);
  assert.equal(input(21).success, false);
  assert.equal(input(30).success, false);
  assert.equal(
    knowledgeInput.parse({ ...term, kind: "policy", aliases }).aliases.length,
    30,
  );
  assert.equal(
    knowledgeInput.safeParse({ ...term, aliases: ["a".repeat(101)] }).success,
    false,
  );
  assert.equal(
    knowledgeInput.safeParse({ ...term, status: "retired" }).success,
    false,
  );
});

test("기존 용어의 30개 별칭은 상태 변경·휴지통 복구 시 유지하고 목록을 바꿀 때만 20개로 제한한다", async () => {
  const store = new Store();
  const service = new Service(store, { name: "planner", role: "write" });
  try {
    const legacy = {
      ...knowledgeInput.parse(term),
      editor: "pm",
      aliases,
      dependsOn: [],
    };
    await store.save("knowledge", term.id, legacy, "pm");
    const get = async () =>
      (await store.get<KnowledgeEntry>("knowledge", term.id))!;
    const original = await get();
    const patch = {
      kind: "knowledge",
      id: term.id,
      revision: original.revision,
    };
    await assert.rejects(
      service.patchEntity({
        ...patch,
        patch: { aliases: aliases.slice(0, 21) },
      }),
      /20개/,
    );
    await assert.rejects(
      service.saveKnowledge(
        { ...term, aliases: [...aliases.slice(0, 29), "변경"] },
        original.revision,
      ),
      /20개/,
    );
    assert.deepEqual(await get(), original);
    await service.patchEntity({ ...patch, patch: { status: "active" } });
    const active = await get();
    assert.equal(active.data.status, "active");
    assert.deepEqual(active.data.aliases, aliases);
    await service.deleteKnowledge({ id: term.id, revision: active.revision });
    const batch = (await service.listTrash()).items[0]!;
    await service.restoreTrash({ id: batch.id });
    const restored = await get();
    assert.deepEqual(restored.data.aliases, aliases);
    const shortened = await service.saveKnowledge(
      { ...term, aliases: aliases.slice(0, 20) },
      restored.revision,
    );
    assert.ok(shortened);
    assert.deepEqual(shortened.data.aliases, aliases.slice(0, 20));
    await assert.rejects(
      service.saveKnowledge({ ...term, aliases }, shortened.revision),
      /20개/,
    );
    assert.deepEqual(await get(), shortened);
  } finally {
    await store.close();
  }
});
