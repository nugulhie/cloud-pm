"use client";
import { useState } from "react";
import { knowledgeLabel, type KnowledgeEntry } from "../core/knowledge-model";
import type { Stored } from "../core/model";
import EditorDialog from "./editor-dialog";
import MarkdownBody from "./markdown-lazy";

export default function OntologyMapping({
  original,
  options,
  revision,
  api,
  onClose,
  onRefresh,
}: {
  original: Stored<KnowledgeEntry>;
  options: Stored<KnowledgeEntry>[];
  revision: string;
  api: (path: string, body?: unknown) => Promise<unknown>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const matches = options.filter(
    (o) =>
      o.data.kind === original.data.kind &&
      o.data.ontology &&
      !o.data.ontology.mapped &&
      (o.data.name + " " + o.data.ontology.docId)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const target = matches.find((r) => r.data.id === id)?.data;
  async function submit() {
    if (!target?.ontology || busy) return;
    setError("");
    setBusy(true);
    try {
      await api("ontology/map", {
        project: target.ontology.project,
        docId: target.ontology.docId,
        id: original.data.id,
        revision: original.revision,
        ifRevision: revision,
      });
      await onRefresh();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <EditorDialog
      title={original.data.name + " · 원본 전환"}
      busy={busy}
      onClose={onClose}
    >
      <div className="ontology-settings">
        <p>
          기존 문서와 같은 온톨로지 원본을 선택하세요. 이 문서를 참조하는 모든
          프로젝트에서 같은 원본을 확인한 후 로컬 편집이 잠깁니다. PRD 연결과
          검토 이력은 유지됩니다.
        </p>
        <label>
          원본 검색
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setId("");
              setQuery(e.target.value);
            }}
            placeholder="문서 이름 또는 UUID"
          />
        </label>
        <label>
          온톨로지 원본
          <select value={id} onChange={(e) => setId(e.target.value)}>
            <option value="">원본 선택</option>
            {matches.map((r) => (
              <option key={r.data.id} value={r.data.id}>
                {r.data.name} · {r.data.ontology!.docId.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        {!matches.length && (
          <p>동기화된 문서 중 선택할 수 있는 원본이 없습니다.</p>
        )}
        {target && (
          <div className="ontology-comparison">
            {[original.data, target].map((d) => (
              <section key={d.id}>
                <h3>{d.ontology ? "전환할 원본" : "기존 문서"}</h3>
                <strong>{d.name}</strong>
                <p>
                  {knowledgeLabel(d.status)}
                  {d.owner && " · " + d.owner}
                </p>
                {d.summary && <p>{d.summary}</p>}
                {d.ontology && <code>{d.ontology.docId}</code>}
                <MarkdownBody body={d.content} repository="" />
                {d.aliases.length > 0 && <p>별칭 · {d.aliases.join(", ")}</p>}
              </section>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button disabled={busy} onClick={onClose}>
            취소
          </button>
          <button
            className="button"
            disabled={busy || !target}
            onClick={() => void submit()}
          >
            {busy ? "검증 중…" : "확인 후 원본 전환"}
          </button>
        </div>
      </div>
    </EditorDialog>
  );
}
