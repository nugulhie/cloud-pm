import { createHash } from "node:crypto";
import {
  changed,
  malformed,
  OntologyError,
  type OntologyClient,
} from "./client";
import { documentMeta, type DocumentMeta } from "./contract";

export type SourceDocument = DocumentMeta & {
  bodyMd: string;
  dependsOn: string[];
  revision: number;
};
export type Snapshot = { revision: string; documents: SourceDocument[] };
export type TopicSnapshot = Snapshot & { topicId: string; missing?: true };
export type StoredSnapshot = { topics: TopicSnapshot[] };
export type MergedSnapshot = Snapshot & StoredSnapshot;

async function pages<T>(
  revision: string,
  read: (offset: number) => Promise<{
    items: T[];
    total: number;
    offset: number;
    limit: number;
    revision: string;
  }>,
) {
  const items: T[] = [];
  let total: number | undefined;
  do {
    const page = await read(items.length);
    if (page.revision !== revision) changed();
    if (
      page.offset !== items.length ||
      page.items.length > page.limit ||
      (total !== undefined && page.total !== total) ||
      items.length + page.items.length > page.total ||
      (items.length < page.total && !page.items.length)
    )
      malformed();
    total = page.total;
    items.push(...page.items);
  } while (items.length < total);
  return items;
}

function checkGraph(docs: Map<string, SourceDocument>) {
  const remaining = new Map<string, number>();
  const reverse = new Map<string, string[]>();
  const ready: string[] = [];
  for (const doc of docs.values()) {
    doc.dependsOn.sort();
    remaining.set(doc.docId, doc.dependsOn.length);
    if (!doc.dependsOn.length) ready.push(doc.docId);
    for (const id of doc.dependsOn) {
      const parents = reverse.get(id) ?? [];
      parents.push(doc.docId);
      reverse.set(id, parents);
    }
  }
  for (let i = 0; i < ready.length; i++)
    for (const parent of reverse.get(ready[i]!) ?? []) {
      const n = remaining.get(parent)! - 1;
      if (!n) ready.push(parent);
      remaining.set(parent, n);
    }
  if (ready.length !== docs.size) malformed();
}

// 여러 토픽에 속한 문서는 한 번만 보여 준다. 수집 시점이 달라 버전이 다르면 최신 문서를 쓰고 의존관계는 합친다.
export function mergeTopics({ topics }: StoredSnapshot): MergedSnapshot {
  const docs = new Map<string, SourceDocument>();
  for (const doc of topics.flatMap((t) => t.documents)) {
    const other = docs.get(doc.docId);
    if (!other) {
      docs.set(doc.docId, { ...doc, dependsOn: [...doc.dependsOn] });
      continue;
    }
    const latest =
      Date.parse(doc.documentUpdatedAt) > Date.parse(other.documentUpdatedAt)
        ? doc
        : other;
    docs.set(doc.docId, {
      ...latest,
      dependsOn: [...new Set([...other.dependsOn, ...doc.dependsOn])].sort(),
      revision: doc.revision + other.revision,
    });
  }
  return {
    topics,
    documents: [...docs.values()],
    revision:
      topics.length === 1
        ? topics[0]!.revision
        : "topics:" +
          createHash("sha256")
            .update(
              JSON.stringify(
                topics.map((t) => [t.topicId, t.missing ? null : t.revision]),
              ),
            )
            .digest("hex"),
  };
}
export function checkMerged(snapshot: MergedSnapshot) {
  checkGraph(new Map(snapshot.documents.map((d) => [d.docId, d])));
}

function sameBusinessVersion(a: SourceDocument, b: SourceDocument) {
  return (
    a.title === b.title &&
    a.summary === b.summary &&
    a.bodyMd === b.bodyMd &&
    a.status === b.status &&
    a.dependsOn.join(",") === b.dependsOn.join(",")
  );
}

async function collect(
  client: OntologyClient,
  topicId: string,
  revision: string,
  previous: Snapshot | undefined,
  reuse: boolean,
): Promise<Snapshot> {
  const all = await pages(revision, (offset) =>
    client.documents(topicId, revision, offset),
  );
  const edges = await pages(revision, (offset) =>
    client.dependencies(topicId, revision, offset),
  );
  const old = new Map(previous?.documents.map((d) => [d.docId, d]));
  const docs = new Map<string, SourceDocument>();
  const seen = new Set<string>();
  for (const row of all) {
    if (seen.has(row.docId)) malformed();
    seen.add(row.docId);
    if (row.type !== "term" && row.type !== "policy") continue;
    const result = documentMeta.safeParse(row);
    if (!result.success) malformed();
    const doc = result.data;
    const before = old.get(doc.docId);
    if (before && before.type !== doc.type) malformed();
    if (doc.type === "term" && doc.summary !== doc.frontmatter.definition)
      malformed();
    // 정의 전문은 목록에 있다. 정책 본문만 공개 버전이 바뀔 때 다시 조회한다.
    const bodyMd =
      doc.type === "term"
        ? ""
        : reuse && before?.versionId === doc.versionId
          ? before.bodyMd
          : await client.policy(topicId, doc, revision);
    docs.set(doc.docId, { ...doc, bodyMd, dependsOn: [], revision: 1 });
  }
  for (const edge of edges) {
    const from = docs.get(edge.fromDocId),
      to = docs.get(edge.toDocId);
    if (
      from?.type !== "policy" ||
      to?.type !== "policy" ||
      from === to ||
      from.dependsOn.includes(to.docId)
    )
      malformed();
    from.dependsOn.push(to.docId);
  }
  checkGraph(docs);
  for (const doc of docs.values()) {
    const before = old.get(doc.docId);
    if (before)
      doc.revision =
        before.revision + Number(!sameBusinessVersion(before, doc));
  }
  if ((await client.revision(topicId)) !== revision) changed();
  return { revision, documents: [...docs.values()] };
}

// 서로 다른 시점의 페이지를 합치지 않는다. 충돌이 계속되면 이전 스냅샷을 유지한다.
export async function collectSnapshot(
  client: OntologyClient,
  topicId: string,
  previous?: Snapshot,
  reuse = true,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const revision = await client.revision(
        topicId,
        reuse && attempt === 0 ? previous?.revision : undefined,
      );
      if (reuse && previous?.revision === revision) return previous;
      return await collect(client, topicId, revision, previous, reuse);
    } catch (error) {
      if (
        !(error instanceof OntologyError) ||
        error.code !== "changed" ||
        attempt === 2
      )
        throw error;
    }
  }
  return changed();
}
