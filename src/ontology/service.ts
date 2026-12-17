import { randomUUID } from "node:crypto";
import type { Store } from "../db/store";
import { DomainError, type Actor, type Stored } from "../core/model";
import { requireWrite } from "../core/auth";
import * as api from "./contract";
import {
  configuredOntology,
  malformed,
  OntologyError,
  type OntologyClient,
} from "./client";
import {
  assertEditor,
  caches,
  cachedSnapshot,
  checkRevision,
  connection,
  linkKind,
  lockWorkspace,
  manager,
  projectDocuments,
  requireProject,
  mappingKind,
  type Connection,
  type Mapping,
} from "./storage";
import { checkRate, ontologyLease, recordFailure, syncProject } from "./sync";
import { mapDocument } from "./migration";

function remote() {
  const client = configuredOntology();
  if (!client)
    throw new DomainError(
      "서버에서 온톨로지 주소와 서비스 자격을 설정해야 합니다.",
      503,
    );
  return client;
}

export class Ontology {
  constructor(
    private store: Store,
    private actor: Actor,
  ) {}
  async topics(input: unknown) {
    const query = api.topicsQuery.parse(input);
    await requireProject(this.store, this.actor, query.project);
    assertEditor(this.actor, await connection(this.store, query.project));
    const client = remote();
    await checkRate(this.store, client);
    try {
      const page = await client.topics(query);
      await requireProject(this.store, this.actor, query.project);
      assertEditor(this.actor, await connection(this.store, query.project));
      return page;
    } catch (error) {
      await recordFailure(this.store, client, undefined, error);
      throw error;
    }
  }

  async search(input: unknown) {
    const query = api.searchInput.parse(input);
    await requireProject(this.store, this.actor, query.project);
    const client = remote();
    const link = await connection(this.store, query.project);
    const [cache] = await caches(this.store, [query.project]);
    const snapshot = cachedSnapshot(cache, client.fingerprint);
    if (!link?.data.topicId || !snapshot)
      throw new DomainError("프로젝트 연결과 동기화 상태를 확인하세요.", 409);
    await checkRate(this.store, client);
    try {
      const result = await client.search(
        link.data.topicId,
        snapshot.revision,
        query,
      );
      const mappings = (await this.store.list<Mapping>(mappingKind)).map(
        (m) => m.data,
      );
      const docs = projectDocuments(
        query.project,
        snapshot.documents,
        mappings,
      );
      const seen = new Set<string>();
      const items = result.results.map((r) => {
        const match = docs.find((d) => d.data.ontology?.docId === r.docId);
        if (
          !match ||
          match.data.ontology?.versionId !== r.versionId ||
          match.data.ontology.sourceStatus !== r.status ||
          match.data.name !== r.title ||
          match.data.kind !==
            (query.type === "policy" ? "policy" : "glossary") ||
          (query.status && match.data.status !== query.status) ||
          seen.has(r.docId)
        )
          malformed();
        seen.add(r.docId);
        return { ...r, id: match.data.id };
      });
      await requireProject(this.store, this.actor, query.project);
      checkRevision(await connection(this.store, query.project), link.revision);
      if (
        cachedSnapshot(
          (await caches(this.store, [query.project]))[0],
          client.fingerprint,
        )?.revision !== result.revision
      )
        throw new DomainError("문서가 변경되었습니다. 다시 검색하세요.", 409);
      return { revision: result.revision, results: items };
    } catch (error) {
      if (
        error instanceof OntologyError &&
        ["missing", "denied", "limited", "changed"].includes(error.code)
      )
        await recordFailure(this.store, client, link, error);
      throw error;
    }
  }

  async sync(input: unknown) {
    requireWrite(this.actor);
    const { project } = api.projectQuery.parse(input);
    await requireProject(this.store, this.actor, project);
    return syncProject(this.store, remote(), project, this.actor);
  }

  async map(input: unknown) {
    const query = api.mapInput.parse(input);
    await requireProject(this.store, this.actor, query.project);
    if (!manager(this.actor))
      throw new DomainError(
        "워크스페이스 관리자만 원본을 전환할 수 있습니다.",
        403,
      );
    return mapDocument(this.store, this.actor, remote(), query);
  }

  private async save(value: Connection, revision: number) {
    return this.store.transaction(async (tx) => {
      await lockWorkspace(tx);
      await requireProject(tx, this.actor, value.id);
      const current = await connection(tx, value.id);
      assertEditor(this.actor, current);
      checkRevision(current, revision);
      const saved = await tx.save(
        linkKind,
        value.id,
        value,
        this.actor.name,
        current?.revision,
      );
      await tx.query(
        "DELETE FROM ontology_cache WHERE workspace_id=$1 AND project_id=$2",
        [tx.workspaceId, value.id],
      );
      return saved!;
    });
  }
  private async createOrRecover(
    client: OntologyClient,
    link: Stored<Connection>,
    retry: boolean,
  ) {
    const payload = link.data.pending!;
    if (link.data.conflict)
      throw new DomainError(
        "생성 키가 충돌했습니다. 관리자에게 연결 해제를 요청하세요.",
        409,
      );
    if (retry) {
      try {
        return await client.recover(payload.externalTopicKey);
      } catch (error) {
        if (!(error instanceof OntologyError && error.code === "missing"))
          throw error;
      }
    }
    try {
      return await client.create(payload);
    } catch (error) {
      if (!(error instanceof OntologyError)) throw error;
      if (error.code === "conflict") {
        await this.save({ ...link.data, conflict: true }, link.revision);
      } else if (error.code === "invalid" && !retry) {
        await this.save({ id: link.data.id, topicId: null }, link.revision);
      } else if (["unavailable", "malformed", "denied"].includes(error.code)) {
        try {
          return await client.recover(payload.externalTopicKey);
        } catch (recovery) {
          if (recovery instanceof OntologyError && recovery.code !== "missing")
            throw recovery;
        }
      }
      throw error;
    }
  }
  async configure(
    operation: "link" | "create" | "recover" | "unlink",
    input: unknown,
  ) {
    requireWrite(this.actor);
    const linkInput = operation === "link" ? api.linkInput.parse(input) : null;
    const createInput =
      operation === "create" ? api.createInput.parse(input) : null;
    const { project, revision } =
      linkInput ?? createInput ?? api.connectionInput.parse(input);
    await requireProject(this.store, this.actor, project);
    const lease = await ontologyLease(this.store, project);
    try {
      const current = await connection(this.store, project);
      assertEditor(this.actor, current);
      checkRevision(current, revision);
      if (operation === "unlink") {
        if (!manager(this.actor))
          throw new DomainError("연결 해제 권한이 필요합니다.", 403);
        if (!current?.data.topicId && !current?.data.pending)
          throw new DomainError("연결이 없습니다.", 409);
        const saved = await this.save({ id: project, topicId: null }, revision);
        return { project, topicId: null, revision: saved.revision };
      }
      const client = remote();
      await checkRate(this.store, client);
      try {
        let link = current;
        if (createInput) {
          if (current?.data.topicId || current?.data.pending)
            throw new DomainError(
              "기존 연결 또는 진행 중인 생성을 먼저 확인하세요.",
              409,
            );
          const { parentTopicId, title, summary, bodyMd } = createInput;
          const pending: api.CreatePayload = {
            externalTopicKey: "cloud-pm." + randomUUID(),
            kind: "project",
            parentTopicId,
            title,
            summary,
            bodyMd,
            requestedBy: {
              externalUserId: this.actor.userId ?? this.actor.name,
              displayName: this.actor.name.slice(0, 100),
            },
          };
          // 원격 생성보다 먼저 영구 키와 정규화된 요청을 저장한다.
          link = await this.save(
            { id: project, topicId: null, pending },
            revision,
          );
        }
        if (operation === "recover" && !link?.data.pending)
          throw new DomainError("복구할 생성 요청이 없습니다.", 409);
        if (operation === "link" && link?.data.pending)
          throw new DomainError("진행 중인 생성을 먼저 확인하세요.", 409);
        const topicId =
          linkInput?.topicId ??
          (await this.createOrRecover(client, link!, operation === "recover"));
        const topic = await client.project(topicId);
        if (topicId === current?.data.topicId)
          return { project, topicId, revision };
        await lease.check();
        const saved = await this.save(
          {
            id: project,
            topicId,
            title: topic.title,
            ...(link?.data.pending
              ? { externalTopicKey: link.data.pending.externalTopicKey }
              : {}),
          },
          link?.revision ?? 0,
        );
        return { project, topicId, revision: saved.revision };
      } catch (error) {
        await recordFailure(this.store, client, undefined, error);
        throw error;
      }
    } finally {
      await lease.close();
    }
  }
}
