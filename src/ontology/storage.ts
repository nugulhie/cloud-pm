import type { Store } from "../db/store";
import { demoMode, requireWrite } from "../core/auth";
import {
  DomainError,
  type Actor,
  type Project,
  type Stored,
} from "../core/model";
import type { KnowledgeEntry } from "../core/knowledge-model";
import { configuredOntology, type OntologyError } from "./client";
import type { CreatePayload } from "./contract";
import {
  mergeTopics,
  type MergedSnapshot,
  type Snapshot,
  type SourceDocument,
  type StoredSnapshot,
} from "./snapshot";

export type LinkedTopic = { topicId: string; title?: string };
export type Connection = {
  id: string;
  // 첫 번째 토픽. 단일 연결만 저장하던 기존 자료와 조회 조건을 함께 지원한다.
  topicId: string | null;
  title?: string;
  topics?: LinkedTopic[];
  pending?: CreatePayload;
  conflict?: boolean;
  externalTopicKey?: string;
};
export type Mapping = { id: string; docId: string; localRevision: number };
export type Cache = {
  project_id: string;
  connection_revision: number;
  credential: string;
  status: "pending" | "ready" | OntologyError["code"];
  checked_at: Date | string | null;
  retry_at: Date | string | null;
  snapshot: MergedSnapshot | null;
};
export function linkedTopics(link: Connection | undefined): LinkedTopic[] {
  if (!link?.topicId) return [];
  return link.topics ?? [{ topicId: link.topicId, title: link.title }];
}
export const pollingInterval = 60000;
export const linkKind = "ontology-link";
export const mappingKind = "ontology-mapping";

export function staff(actor: Actor) {
  return (
    !!(actor.userId && actor.workspaceRole) ||
    (demoMode() && actor.name === "demo")
  );
}
export function manager(actor: Actor) {
  return (
    actor.role === "write" &&
    (actor.workspaceRole === "owner" ||
      actor.workspaceRole === "admin" ||
      (demoMode() && actor.name === "demo"))
  );
}
export function canSeeProject(actor: Actor, project: Project) {
  return (
    !actor.repositories ||
    project.repositories.every((r) =>
      actor.repositories!.includes(r.toLowerCase()),
    )
  );
}
export function assertEditor(actor: Actor, link?: Stored<Connection>) {
  requireWrite(actor);
  if (
    !staff(actor) ||
    actor.workspaceRole === "viewer" ||
    ((link?.data.topicId ||
      (link?.data.pending &&
        link.data.pending.requestedBy.externalUserId !==
          (actor.userId ?? actor.name))) &&
      !manager(actor))
  )
    throw new DomainError("온톨로지 연결 설정 권한이 필요합니다.", 403);
}
export async function requireProject(store: Store, actor: Actor, id: string) {
  const project = await store.get<Project>("project", id);
  if (!staff(actor) || !project || !canSeeProject(actor, project.data))
    throw new DomainError("프로젝트가 없거나 접근할 수 없습니다.", 404);
  return project.data;
}
export async function lockWorkspace(store: Store) {
  await store.query(
    "SELECT id FROM records WHERE workspace_id=$1 AND kind='project' ORDER BY id FOR UPDATE",
    [store.workspaceId],
  );
}
export function connection(store: Store, project: string) {
  return store.get<Connection>(linkKind, project);
}
export function checkRevision(
  link: Stored<Connection> | undefined,
  revision: number,
) {
  if ((link?.revision ?? 0) !== revision)
    throw new DomainError(
      "연결 설정이 바뀌었습니다. 새로고침 후 다시 시도하세요.",
      409,
    );
}
export async function caches(store: Store, projects: string[]) {
  if (!projects.length) return [];
  const rows = await store.query<
    Omit<Cache, "snapshot"> & {
      topic_id: string;
      snapshot: StoredSnapshot | Snapshot | null;
    }
  >(
    "SELECT c.*,l.data->>'topicId' AS topic_id FROM ontology_cache c JOIN records l ON l.workspace_id=c.workspace_id AND l.kind='ontology-link' AND l.id=c.project_id AND l.revision=c.connection_revision WHERE c.workspace_id=$1 AND c.project_id=ANY($2::text[]) AND l.data->>'topicId' IS NOT NULL",
    [store.workspaceId, projects],
  );
  return rows.map(({ topic_id: topicId, snapshot, ...row }): Cache => ({
    ...row,
    snapshot:
      snapshot &&
      mergeTopics(
        "topics" in snapshot
          ? snapshot
          : { topics: [{ topicId, ...snapshot }] },
      ),
  }));
}
export function cacheState(cache: Cache | undefined, fingerprint?: string) {
  if (!fingerprint) return "disabled";
  if (!cache || cache.credential !== fingerprint) return "pending";
  if (cache.status !== "ready") return cache.status;
  return cache.snapshot &&
    cache.checked_at &&
    Date.now() - new Date(cache.checked_at).getTime() <= pollingInterval * 3
    ? "ready"
    : "stale";
}
export function cachedSnapshot(cache: Cache | undefined, fingerprint?: string) {
  return cacheState(cache, fingerprint) === "ready" ? cache?.snapshot : null;
}
export function generatedId(docId: string) {
  return "onto-" + docId;
}
export function projectDocuments(
  project: string,
  docs: SourceDocument[],
  mappings: Mapping[],
) {
  const byDoc = new Map(mappings.map((m) => [m.docId, m]));
  const idFor = (id: string) => byDoc.get(id)?.id ?? generatedId(id);
  return docs.map((doc): Stored<KnowledgeEntry> => {
    const mapping = byDoc.get(doc.docId);
    const term = doc.type === "term" ? doc.frontmatter : undefined;
    const policy = doc.type === "policy" ? doc.frontmatter : undefined;
    return {
      data: {
        id: idFor(doc.docId),
        name: doc.title,
        kind: term ? "glossary" : "policy",
        content: term?.definition ?? doc.bodyMd,
        ...(policy ? { summary: doc.summary ?? "" } : {}),
        category: "온톨로지",
        aliases: term?.aliases ?? [],
        status: doc.status === "retired" ? "deprecated" : doc.status,
        dependsOn: doc.dependsOn.map(idFor).sort(),
        owner: policy?.owner ?? "",
        editor: "온톨로지",
        remarks: "",
        ontology: {
          project,
          docId: doc.docId,
          versionId: doc.versionId,
          sourceStatus: doc.status,
          membership: doc.membership,
          mapped: !!mapping,
          ...(term?.code_name ? { codeName: term.code_name } : {}),
          ...(policy?.effective_from
            ? { effectiveFrom: policy.effective_from }
            : {}),
          ...(policy?.effective_to ? { effectiveTo: policy.effective_to } : {}),
        },
      },
      revision: doc.revision + (mapping?.localRevision ?? 0),
      updatedAt: doc.documentUpdatedAt,
    };
  });
}

export async function loadKnowledge(
  store: Store,
  actor: Actor,
  projectIds: string[],
) {
  return (await knowledgeView(store, actor, projectIds)).rows;
}

export async function linkedProjects(store: Store) {
  const links = await store.query<{ id: string }>(
    `SELECT l.id FROM records l JOIN records p ON p.workspace_id=l.workspace_id AND p.kind='project'
      AND p.id=l.id AND NOT (p.data ? '_deleted')
      WHERE l.workspace_id=$1 AND l.kind='ontology-link' AND l.data->>'topicId' IS NOT NULL`,
    [store.workspaceId],
  );
  return links.map((l) => l.id);
}
export async function knowledgeView(
  store: Store,
  actor: Actor,
  projectIds: string[],
  local?: Stored<KnowledgeEntry>[],
) {
  const original = local ?? (await store.list<KnowledgeEntry>("knowledge"));
  const mappings = (await store.list<Mapping>(mappingKind)).map((r) => r.data);
  const mappedIds = new Set(mappings.map((m) => m.id));
  const rows = original.filter((r) => !mappedIds.has(r.data.id));
  const member = staff(actor);
  const client = member ? configuredOntology() : null;
  const links = await linkedProjects(store);
  const visible = member ? links.filter((id) => projectIds.includes(id)) : [];
  const active = client ? await caches(store, visible) : [];
  const linkRows = visible.length ? await store.list<Connection>(linkKind) : [];
  const connections = visible.map((project) => {
    const cache = active.find((c) => c.project_id === project);
    const snapshot = cachedSnapshot(cache, client?.fingerprint);
    if (snapshot)
      rows.push(...projectDocuments(project, snapshot.documents, mappings));
    return {
      project,
      status: cacheState(cache, client?.fingerprint),
      revision: snapshot?.revision ?? null,
      topics: snapshot
        ? linkedTopics(
            linkRows.find((l) => l.data.id === project)?.data,
          ).flatMap((t) => {
            const source = snapshot.topics.find((s) => s.topicId === t.topicId);
            return source && !source.missing
              ? [
                  {
                    title: t.title ?? "",
                    docIds: source.documents.map((d) => d.docId),
                  },
                ]
              : [];
          })
        : [],
      checkedAt: cache?.checked_at
        ? new Date(cache.checked_at).toISOString()
        : null,
    };
  });
  return {
    rows,
    ontology: {
      connections,
      canManage: member && manager(actor),
      enabled: !!client,
      localCreation: !links.length && !mappings.length,
    },
  };
}
// 이전 로컬 ID로 남은 이력도 전환 후에는 같은 원본의 열람 범위를 따른다.
export async function knowledgeHistoryAccess(
  store: Store,
  documents: Stored<KnowledgeEntry>[],
) {
  const mappings = new Map(
    (await store.list<Mapping>(mappingKind)).map((r) => [
      r.data.id,
      r.data.docId,
    ]),
  );
  const visible = new Map<string, Set<string>>();
  for (const {
    data: { ontology },
  } of documents) {
    if (!ontology) continue;
    const projects = visible.get(ontology.docId) ?? new Set<string>();
    projects.add(ontology.project);
    visible.set(ontology.docId, projects);
  }
  return (id: string, project?: string, sourceDocId?: string) => {
    const docId = sourceDocId ?? mappings.get(id);
    if (!docId) return true;
    return project ? !!visible.get(docId)?.has(project) : visible.has(docId);
  };
}
export async function assertLocalDocument(store: Store, id: string) {
  if (/^onto-[a-f0-9-]{36}$/.test(id) || (await store.get(mappingKind, id)))
    throw new DomainError(
      "온톨로지에서 관리하는 문서입니다. 원본에서 변경하세요.",
      409,
    );
}
