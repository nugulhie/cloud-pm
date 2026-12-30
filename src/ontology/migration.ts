import type { z } from "zod";
import type { Store } from "../db/store";
import { DomainError, type Actor } from "../core/model";
import {
  glossaryAliasLimit,
  type KnowledgeEntry,
} from "../core/knowledge-model";
import { policyDependents, policyGraph } from "../core/policy-dependencies";
import type { Requirement } from "../core/requirement-model";
import { captureDocumentChange } from "../core/change-reviews";
import { changed, type OntologyClient } from "./client";
import type { mapInput } from "./contract";
import {
  cachedSnapshot,
  caches,
  connection,
  generatedId,
  lockWorkspace,
  mappingKind,
  projectDocuments,
  requireProject,
  type Mapping,
} from "./storage";
import { checkRate, recordFailure } from "./sync";

type Input = z.output<typeof mapInput>;
async function migrationPlan(
  store: Store,
  actor: Actor,
  client: OntologyClient,
  input: Input,
) {
  const rows = await store.list<KnowledgeEntry>("knowledge");
  const original = rows.find((r) => r.data.id === input.id);
  if (!original || original.revision !== input.revision)
    throw new DomainError("변경할 원본을 다시 확인하세요.", 409);
  if (
    original.data.kind === "glossary" &&
    original.data.aliases.length > glossaryAliasLimit
  )
    throw new DomainError(
      "별칭이 20개를 초과해 이 용어의 전환을 보류했습니다. 기존 별칭과 참조를 유지합니다.",
      409,
    );
  const mappings = (await store.list<Mapping>(mappingKind)).map((r) => r.data);
  if (mappings.some((m) => m.id === input.id || m.docId === input.docId))
    throw new DomainError("이미 전환된 문서입니다.", 409);
  const affected = new Set([
    input.id,
    ...policyDependents(policyGraph(rows), input.id).keys(),
  ]);
  const projects = new Set([input.project]);
  for (const row of await store.list<Requirement>("requirement")) {
    const ids = [
      ...(row.data.policyIds ?? []),
      ...(row.data.glossaryIds ?? []),
    ];
    if (ids.includes(generatedId(input.docId)))
      throw new DomainError(
        "이미 별도 ID로 참조하는 원격 문서입니다. 중복 참조를 먼저 정리하세요.",
        409,
      );
    if (ids.some((id) => affected.has(id))) projects.add(row.data.project);
  }
  const sources = await caches(store, [...projects]);
  let signature: string | undefined;
  const checked = [];
  for (const project of [...projects].sort()) {
    await requireProject(store, actor, project);
    const link = await connection(store, project);
    const cache = sources.find((c) => c.project_id === project);
    const snapshot = cachedSnapshot(cache, client.fingerprint);
    const doc = snapshot?.documents.find((d) => d.docId === input.docId);
    if (
      !link?.data.topicId ||
      !snapshot ||
      !doc ||
      (doc.type === "policy" ? "policy" : "glossary") !== original.data.kind ||
      (input.project === project && snapshot.revision !== input.ifRevision)
    )
      throw new DomainError(
        "참조하는 모든 프로젝트에서 같은 종류의 최신 원본을 확인한 뒤 전환하세요.",
        409,
      );
    const current = JSON.stringify([
      doc.versionId,
      doc.title,
      doc.bodyMd,
      doc.summary,
      doc.status,
      doc.frontmatter,
    ]);
    if (signature && signature !== current)
      throw new DomainError(
        "프로젝트별 원본이 다릅니다. 동기화 후 확인하세요.",
        409,
      );
    signature = current;
    for (const id of original.data.dependsOn ?? []) {
      const target = mappings.find((m) => m.id === id);
      if (!target || !doc.dependsOn.includes(target.docId))
        throw new DomainError(
          "기준 정책을 먼저 전환하고 온톨로지의 의존관계를 확인하세요.",
          409,
        );
    }
    const topics = snapshot.topics.filter((t) =>
      t.documents.some((d) => d.docId === input.docId),
    );
    checked.push({ project, link, topics, snapshot });
  }
  const key = JSON.stringify(
    checked.map((c) => [c.project, c.link.revision, c.snapshot.revision]),
  );
  return { checked, key, original, rows, mappings };
}

// 원격 확인 중 DB 잠금을 잡지 않는다. 잠금 후에 최신 참조 집합과 원본 버전을 다시 대조한다.
export async function mapDocument(
  store: Store,
  actor: Actor,
  client: OntologyClient,
  input: Input,
) {
  const plan = await migrationPlan(store, actor, client, input);
  await checkRate(store, client);
  for (const { link, topics } of plan.checked) {
    for (const { topicId, revision } of topics) {
      try {
        if ((await client.revision(topicId, revision)) !== revision) changed();
      } catch (error) {
        await recordFailure(store, client, link, error, topicId);
        throw error;
      }
    }
  }
  return store.transaction(async (tx) => {
    await lockWorkspace(tx);
    const next = await migrationPlan(tx, actor, client, input);
    if (next.key !== plan.key)
      throw new DomainError(
        "참조 프로젝트가 변경되었습니다. 다시 확인하세요.",
        409,
      );
    const mapping: Mapping = {
      id: input.id,
      docId: input.docId,
      localRevision: input.revision,
    };
    await tx.save(mappingKind, input.id, mapping, actor.name);
    const mapped = new Set(next.mappings.map((m) => m.id));
    const local = next.rows.filter((r) => !mapped.has(r.data.id));
    for (const { project, snapshot } of next.checked) {
      const docs = projectDocuments(project, snapshot.documents, [
        ...next.mappings,
        mapping,
      ]);
      const target = docs.find((r) => r.data.id === input.id)!;
      const after = [...local.filter((r) => r.data.id !== input.id), ...docs];
      const before = after.map((r) =>
        r.data.id === input.id ? next.original : r,
      );
      await captureDocumentChange(
        tx,
        actor,
        "knowledge",
        next.original,
        target,
        { project, before, after },
      );
    }
    return { id: input.id, docId: input.docId, projects: next.checked.length };
  });
}
