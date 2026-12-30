import type { Store } from "../db/store";
import { DomainError, type Actor, type Stored } from "../core/model";
import { captureDocumentChange } from "../core/change-reviews";
import type { KnowledgeEntry } from "../core/knowledge-model";
import { acquireSyncLease } from "../jobs/lease";
import {
  configuredOntology,
  OntologyError,
  type OntologyClient,
} from "./client";
import {
  checkMerged,
  collectSnapshot,
  mergeTopics,
  type Snapshot,
  type TopicSnapshot,
} from "./snapshot";
import {
  caches,
  checkRevision,
  connection,
  linkedTopics,
  lockWorkspace,
  mappingKind,
  pollingInterval,
  projectDocuments,
  requireProject,
  type Connection,
  type Mapping,
} from "./storage";

export function ontologyLease(store: Store, project: string) {
  return acquireSyncLease(
    store,
    "ontology:" + store.workspaceId + ":" + project,
  );
}

export async function checkRate(store: Store, client: OntologyClient) {
  const [delay] = await store.query<{ retry_at: Date }>(
    "SELECT retry_at FROM ontology_service_state WHERE credential=$1 AND retry_at>now()",
    [client.fingerprint],
  );
  if (delay)
    throw new OntologyError(
      "limited",
      "온톨로지 호출 한도에 도달했습니다. 잠시 후 다시 시도하세요.",
      429,
      new Date(delay.retry_at).getTime(),
    );
}

// 수집 도중 다른 요청에서 권한 회수나 토픽 비공개를 감지한 경우 늦게 끝난 응답을 폐기한다.
async function generation(store: Store, client: OntologyClient, lock = false) {
  if (!lock)
    await store.query(
      "INSERT INTO ontology_service_state(credential) VALUES($1) ON CONFLICT DO NOTHING",
      [client.fingerprint],
    );
  const [row] = await store.query<{ generation: string }>(
    "SELECT generation FROM ontology_service_state WHERE credential=$1" +
      (lock ? " FOR SHARE" : ""),
    [client.fingerprint],
  );
  return row?.generation;
}

// 토픽 비공개를 확인하면 같은 토픽을 쓰는 캐시를 즉시 숨긴다. 다른 토픽도 연결한 프로젝트는 바로 재수집해 남은 자료만 보여 준다.
async function hideTopic(
  store: Store,
  client: OntologyClient,
  topicId: string,
) {
  await store.transaction(async (tx) => {
    await tx.query(
      "INSERT INTO ontology_service_state(credential,generation) VALUES($1,1) ON CONFLICT(credential) DO UPDATE SET generation=ontology_service_state.generation+1",
      [client.fingerprint],
    );
    await tx.query(
      `UPDATE ontology_cache c SET
         status=CASE WHEN jsonb_array_length(COALESCE(l.data->'topics','[]'))>1 THEN 'pending' ELSE 'missing' END,
         checked_at=CASE WHEN jsonb_array_length(COALESCE(l.data->'topics','[]'))>1 THEN NULL ELSE c.checked_at END
       FROM records l WHERE l.workspace_id=c.workspace_id AND l.kind='ontology-link' AND l.id=c.project_id
         AND (l.data->>'topicId'=$1 OR l.data->'topics' @> jsonb_build_array(jsonb_build_object('topicId',$1::text)))
         AND NOT COALESCE(c.snapshot->'topics' @> jsonb_build_array(jsonb_build_object('topicId',$1::text,'missing',true)),false)
         AND c.credential=$2`,
      [topicId, client.fingerprint],
    );
  });
}

// 인증 회수가 확인되면 동일한 서비스 자격을 쓰는 다른 프로젝트의 캐시도 즉시 차단한다.
export async function recordFailure(
  store: Store,
  client: OntologyClient,
  link: Stored<Connection> | undefined,
  error: unknown,
  topicId = link?.data.topicId,
) {
  if (!(error instanceof OntologyError)) return;
  if (error.code === "missing" && link && topicId) {
    await hideTopic(store, client, topicId);
    if (linkedTopics(link.data).length > 1) return;
  }
  if (error.code === "denied") {
    await store.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO ontology_service_state(credential,generation) VALUES($1,1) ON CONFLICT(credential) DO UPDATE SET generation=ontology_service_state.generation+1",
        [client.fingerprint],
      );
      await tx.query(
        "UPDATE ontology_cache SET status='denied' WHERE credential=$1",
        [client.fingerprint],
      );
    });
  }
  if (error.code === "limited") {
    await store.query(
      "INSERT INTO ontology_service_state(credential,retry_at) VALUES($1,$2) ON CONFLICT(credential) DO UPDATE SET retry_at=GREATEST(ontology_service_state.retry_at,EXCLUDED.retry_at)",
      [client.fingerprint, new Date(error.retryAt!)],
    );
  }
  if (!link?.data.topicId) return;
  await store.query(
    "INSERT INTO ontology_cache(workspace_id,project_id,connection_revision,credential,status,retry_at) SELECT $1,$2,$3,$4,$5,$6 FROM records WHERE workspace_id=$1 AND kind='ontology-link' AND id=$2 AND revision=$3 ON CONFLICT(workspace_id,project_id) DO UPDATE SET credential=EXCLUDED.credential,status=EXCLUDED.status,retry_at=EXCLUDED.retry_at WHERE ontology_cache.connection_revision=EXCLUDED.connection_revision",
    [
      store.workspaceId,
      link.data.id,
      link.revision,
      client.fingerprint,
      error.code,
      new Date(error.retryAt ?? Date.now() + pollingInterval),
    ],
  );
}

// 한 토픽만 접근할 수 없으면 그 자료만 제외한다. 모든 토픽을 볼 수 없으면 실패로 처리한다.
async function collectTopics(
  store: Store,
  client: OntologyClient,
  source: OntologyClient,
  link: Stored<Connection>,
  previous: TopicSnapshot[],
  reuse: boolean,
) {
  const linked = linkedTopics(link.data);
  const topics: TopicSnapshot[] = [];
  const hidden: string[] = [];
  let failure: unknown;
  for (const { topicId } of linked) {
    const old = previous.find((t) => t.topicId === topicId);
    const usable = old?.missing ? undefined : old;
    try {
      const next = await collectSnapshot(source, topicId, usable, reuse);
      topics.push(next === usable ? usable! : { topicId, ...next });
    } catch (error) {
      const missing =
        error instanceof OntologyError && error.code === "missing";
      if (!missing || linked.length === 1) {
        await recordFailure(store, client, link, error, topicId);
        throw error;
      }
      failure = error;
      if (!old?.missing) hidden.push(topicId);
      topics.push(
        old?.missing
          ? old
          : { topicId, revision: "missing", documents: [], missing: true },
      );
    }
  }
  for (const topicId of hidden) await hideTopic(store, client, topicId);
  if (topics.every((t) => t.missing)) throw failure;
  return { topics, hidden: hidden.length };
}

async function reviewChanges(
  store: Store,
  project: string,
  previous: Snapshot,
  current: Snapshot,
) {
  const mappings = (await store.list<Mapping>(mappingKind)).map((m) => m.data);
  const ids = new Set(mappings.map((m) => m.id));
  const local = (await store.list<KnowledgeEntry>("knowledge")).filter(
    (r) => !ids.has(r.data.id),
  );
  const before = projectDocuments(project, previous.documents, mappings);
  const after = projectDocuments(project, current.documents, mappings);
  const scope = {
    project,
    before: [...local, ...before],
    after: [...local, ...after],
  };
  const originals = new Map(before.map((r) => [r.data.id, r]));
  for (const next of after) {
    const old = originals.get(next.data.id);
    // 내용이 같은 문서는 captureDocumentChange에서 제외한다.
    if (!old) continue;
    await captureDocumentChange(
      store,
      { name: "온톨로지", role: "write" },
      "knowledge",
      old,
      next,
      scope,
    );
  }
}

// 같은 DB 시각과 조건으로 후보 조회와 잠금 획득 후 재확인을 수행한다.
function dueProjects(store: Store, client: OntologyClient, project?: string) {
  return store.query<{ workspace_id: string; id: string }>(
    `SELECT l.workspace_id, l.id
     FROM records l
     JOIN records p ON p.workspace_id=l.workspace_id AND p.kind='project'
       AND p.id=l.id AND NOT (p.data ? '_deleted')
     LEFT JOIN ontology_cache c ON c.workspace_id=l.workspace_id
       AND c.project_id=l.id AND c.connection_revision=l.revision
     WHERE l.kind='ontology-link' AND l.data->>'topicId' IS NOT NULL
       ${project ? "AND l.workspace_id=$3 AND l.id=$4" : ""}
       AND (c.credential IS DISTINCT FROM $2 OR (
         (c.checked_at IS NULL OR c.checked_at<=now()-($1::int*interval '1 millisecond'))
         AND (c.retry_at IS NULL OR c.retry_at<=now())
       ))
     ORDER BY c.checked_at NULLS FIRST, l.workspace_id, l.id`,
    [
      pollingInterval,
      client.fingerprint,
      ...(project ? [store.workspaceId, project] : []),
    ],
  );
}

export async function syncProject(
  store: Store,
  client: OntologyClient,
  project: string,
  actor?: Actor,
) {
  const lease = await ontologyLease(store, project);
  try {
    if (actor) await requireProject(store, actor, project);
    else if (!(await dueProjects(store, client, project)).length) return;
    const link = await connection(store, project);
    if (!link?.data.topicId || !(await store.get("project", project)))
      throw new DomainError("온톨로지 프로젝트를 먼저 연결하세요.", 409);
    await checkRate(store, client);
    const initialGeneration = await generation(store, client);
    const [cache] = await caches(store, [project]);
    const previous = cache?.snapshot ?? undefined;
    const source = actor
      ? client
      : client.forWorker((error) =>
          recordFailure(store, client, undefined, error),
        );
    const { topics, hidden } = await collectTopics(
      store,
      client,
      source,
      link,
      previous?.topics ?? [],
      cache?.status === "ready" && cache.credential === client.fingerprint,
    );
    const changed =
      topics.length !== previous?.topics.length ||
      topics.some((t, i) => t !== previous.topics[i]);
    const snapshot = changed ? mergeTopics({ topics }) : previous!;
    if (changed && topics.length > 1) {
      try {
        checkMerged(snapshot);
      } catch (error) {
        await recordFailure(store, client, link, error);
        throw error;
      }
    }
    // 위에서 직접 숨긴 토픽 수만큼만 세대가 늘어야 한다.
    const expectedGeneration = String(
      BigInt(initialGeneration!) + BigInt(hidden),
    );
    await store.transaction(async (tx) => {
      await lockWorkspace(tx);
      if (actor) await requireProject(tx, actor, project);
      if (!(await tx.get("project", project)))
        throw new DomainError("프로젝트가 없습니다.", 404);
      checkRevision(await connection(tx, project), link.revision);
      await lease.check(tx);
      if (String(await generation(tx, client, true)) !== expectedGeneration)
        throw new DomainError(
          "수집 중 온톨로지 접근 범위가 변경되었습니다. 다시 동기화하세요.",
          409,
        );
      if (previous && changed)
        await reviewChanges(tx, project, previous, snapshot);
      await tx.query(
        "INSERT INTO ontology_cache(workspace_id,project_id,connection_revision,credential,status,checked_at,snapshot) VALUES ($1,$2,$3,$4,'ready',now(),$5::jsonb) ON CONFLICT(workspace_id,project_id) DO UPDATE SET credential=EXCLUDED.credential,status='ready',checked_at=now(),retry_at=NULL,snapshot=COALESCE(EXCLUDED.snapshot,ontology_cache.snapshot),connection_revision=EXCLUDED.connection_revision",
        [
          store.workspaceId,
          project,
          link.revision,
          client.fingerprint,
          changed ? JSON.stringify({ topics }) : null,
        ],
      );
    });
    return {
      project,
      revision: snapshot.revision,
      count: snapshot.documents.length,
      changed,
    };
  } finally {
    await lease.close();
  }
}

export async function ontologyTick(store: Store) {
  const client = configuredOntology();
  if (!client) return;
  const projects = await dueProjects(store, client);
  for (const row of projects) {
    try {
      await syncProject(store.forWorkspace(row.workspace_id), client, row.id);
    } catch (error) {
      if (
        error instanceof OntologyError &&
        (error.code === "limited" || error.code === "denied")
      )
        break;
      if (!(error instanceof DomainError))
        console.error("온톨로지 동기화에 실패했습니다.");
    }
  }
}
