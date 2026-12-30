"use client";
import OntologySettings, { syncLabel } from "./ontology-settings";
import OntologyMapping from "./ontology-mapping";
import type { Service } from "../core/service";
import { draftSaved } from "./draft-boundary";
import { createId } from "../core/browser-id";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { EditorDialog } from "./requirements-panel";
import MarkdownBody from "./markdown-lazy";
import KnowledgeImpactPanel from "./knowledge-impact-panel";
import ReferencePicker from "./reference-picker";
import { policyGraph, policyDependents } from "../core/policy-dependencies";
import {
  glossaryAliasLimit,
  glossaryAliasMessage,
  knowledgeStates,
  knowledgeLabel,
  inKnowledgeProject,
  validGlossaryAliases,
  type KnowledgeEntry,
} from "../core/knowledge-model";
import type { Stored } from "../core/model";
export default function KnowledgePanel({
  kind,
  rows,
  ontology,
  projects,
  initialProject,
  canWrite,
  api,
  onRefresh,
  onOpenRelated,
}: {
  kind: "policy" | "glossary";
  rows: Stored<KnowledgeEntry>[];
  projects: Awaited<ReturnType<Service["dashboard"]>>["projects"];
  ontology: Awaited<ReturnType<Service["dashboard"]>>["ontology"];
  initialProject: string;
  canWrite: boolean;
  api: (path: string, body?: unknown) => Promise<any>;
  onRefresh: () => Promise<void>;
  onOpenRelated?: (kind: "requirements" | "tasks", id: string) => void;
}) {
  const title = kind === "policy" ? "정책" : "용어",
    [query, setQuery] = useState(""),
    [status, setStatus] = useState(""),
    [category, setCategory] = useState("");
  const [editing, setEditing] = useState<
      Stored<KnowledgeEntry> | null | undefined
    >(undefined),
    [deleting, setDeleting] = useState<Stored<KnowledgeEntry> | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [selected, setSelected] = useState(initialProject || "");
  const project =
    projects.find((p) => p.data.id === selected)?.data ??
    (projects.length === 1 ? projects[0]?.data : undefined);
  const link = ontology.connections.find((c) => c.project === project?.id);
  const sourceTopics = ({
    data: { ontology: source },
  }: Stored<KnowledgeEntry>) =>
    source &&
    ontology.connections
      .find((c) => c.project === source.project)
      ?.topics.filter((t) => t.docIds.includes(source.docId))
      .map((t) => t.title)
      .join(", ");
  const [settings, setSettings] = useState(false);
  const [mapping, setMapping] = useState<Stored<KnowledgeEntry>>();
  const [search, setSearch] = useState<{
    project: string;
    query: string;
    revision: string;
    status: string;
    results: { id: string; snippet: string }[];
  }>();
  const matches =
    search &&
    search.project === project?.id &&
    search.query === query &&
    link?.revision === search.revision &&
    search.status === status
      ? search.results
      : null;
  const scopeRows = useMemo(
    () =>
      rows.filter(
        (row) => !project || inKnowledgeProject(row.data, project.id),
      ),
    [rows, project],
  );
  const pending = useRef(false),
    entries = scopeRows.filter((r) => r.data.kind === kind),
    visible = entries
      .filter(
        (r) =>
          (!status || (r.data.status ?? "unset") === status) &&
          (!category || r.data.category === category) &&
          (matches
            ? matches.some((m) => m.id === r.data.id)
            : !query ||
              `${r.data.name} ${r.data.content} ${r.data.aliases.join(" ")} ${r.data.owner} ${r.data.ontology?.codeName ?? ""} ${r.data.summary ?? ""}`
                .toLowerCase()
                .includes(query.toLowerCase())),
      )
      .sort((a, b) =>
        matches
          ? matches.findIndex((m) => m.id === a.data.id) -
            matches.findIndex((m) => m.id === b.data.id)
          : a.data.name.localeCompare(b.data.name, "ko"),
      );
  const [impact, setImpact] = useState<Stored<KnowledgeEntry> | null>(null);
  const graph = useMemo(() => policyGraph(scopeRows), [scopeRows]);
  async function searchSource() {
    if (!project || !link?.revision || !query.trim() || busy) return;
    setBusy(true);
    setError("");
    setSearch(undefined);
    try {
      const result = await api("ontology/search", {
        project: project.id,
        query: query.trim(),
        type: kind === "policy" ? "policy" : "term",
        topK: 20,
        ...(status && status !== "unset" ? { status } : {}),
      });
      setSearch({ ...result, project: project.id, query, status });
      setCategory("");
    } catch (e) {
      setError((e as Error).message);
      await onRefresh();
    } finally {
      setBusy(false);
    }
  }
  const blocked = useMemo(
    () => (editing ? policyDependents(graph, editing.data.id) : new Map()),
    [graph, editing],
  );
  async function run(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
      await onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "처리하지 못했습니다.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function close() {
    setEditing(undefined);
    setDeleting(null);
    setError("");
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const draftForm = event.currentTarget;
    const f = new FormData(draftForm);
    const rawAliases = String(f.get("aliases") ?? "");
    const aliases =
      kind === "glossary" && rawAliases !== editing?.data.aliases.join(", ")
        ? rawAliases
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    if (aliases && !validGlossaryAliases(aliases, editing?.data.aliases)) {
      setError(`${glossaryAliasMessage} 현재 ${aliases.length}개입니다.`);
      draftForm.querySelector<HTMLInputElement>('[name="aliases"]')?.focus();
      return;
    }
    await run(async () => {
      await api("knowledge", {
        revision: editing?.revision,
        data: {
          id: editing?.data.id ?? createId(),
          kind,
          name: String(f.get("name")),
          content: String(f.get("content")),
          category: String(f.get("category")),
          aliases,
          owner: String(f.get("owner")),
          remarks: String(f.get("remarks")),
          status: String(f.get("status")),
          ...(kind === "policy"
            ? { dependsOn: f.getAll("dependsOn").map(String) }
            : {}),
        },
      });
      draftSaved(draftForm);
      setEditing(undefined);
      setNotice(`${title}을 저장했습니다.`);
    });
  }
  return (
    <section className="knowledge-panel">
      <div className="ontology-strip">
        <select
          aria-label="지식 프로젝트"
          value={project?.id ?? ""}
          disabled={busy}
          onChange={(e) => {
            setSelected(e.target.value);
            setCategory("");
            setSearch(undefined);
            setError("");
            setNotice("");
          }}
        >
          {projects.length !== 1 && <option value="">모든 프로젝트</option>}
          {projects.map((p) => (
            <option key={p.data.id} value={p.data.id}>
              {p.data.name}
            </option>
          ))}
        </select>
        {project && link ? (
          <>
            <span
              className={
                link.status === "ready" ? "ontology-ok" : "ontology-warning"
              }
            >
              온톨로지 · {syncLabel(link.status)}
            </span>
            {link.checkedAt && (
              <small>
                마지막 확인 {new Date(link.checkedAt).toLocaleString("ko-KR")}
              </small>
            )}
          </>
        ) : (
          <span>
            {project
              ? "온톨로지 연결 전"
              : projects.length
                ? "프로젝트를 선택하면 온톨로지 연결 설정을 볼 수 있습니다."
                : "프로젝트를 만들면 온톨로지를 연결할 수 있습니다."}
          </span>
        )}
        <div className="actions">
          {project && (
            <button disabled={busy} onClick={() => setSettings(true)}>
              온톨로지 설정
            </button>
          )}
          {project && link && canWrite && ontology.enabled && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  try {
                    await api("ontology/sync", { project: project.id });
                    setNotice("온톨로지에서 최신 문서를 확인했습니다.");
                    setSearch(undefined);
                  } catch (e) {
                    await onRefresh();
                    throw e;
                  }
                })
              }
            >
              지금 동기화
            </button>
          )}
          {ontology.localCreation && (
            <button
              className="button"
              disabled={!canWrite || busy}
              onClick={() => {
                setEditing(null);
                setError("");
              }}
            >
              ＋ {title} 등록
            </button>
          )}
        </div>
      </div>
      <div className="prd-toolbar">
        <input
          aria-label={`${title} 검색`}
          value={query}
          maxLength={500}
          onChange={(e) => {
            setSearch(undefined);
            setQuery(e.target.value);
          }}
          placeholder={
            kind === "policy"
              ? "정책명·내용·담당자 검색"
              : "용어·별칭·정의 검색"
          }
        />
        <select
          aria-label={`${title} 상태 필터`}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">모든 상태</option>
          {entries.some((r) => r.data.status === null) && (
            <option value="unset">미지정</option>
          )}
          {Object.entries(knowledgeStates).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <select
          aria-label={`${title} 분류 필터`}
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          <option value="">모든 분류</option>
          {[
            ...new Set(entries.map((r) => r.data.category).filter(Boolean)),
          ].map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        {link?.status === "ready" && (
          <button
            disabled={!matches && (!query.trim() || busy)}
            onClick={() => {
              if (!matches) return void searchSource();
              setSearch(undefined);
              setQuery("");
              setStatus("");
              setCategory("");
            }}
          >
            {matches ? "전체 목록으로" : "온톨로지 검색"}
          </button>
        )}
        <span className="muted">
          {matches ? "온톨로지 검색 결과 · " : ""}
          {visible.length}개
        </span>
      </div>
      {notice && (
        <div className="demo-banner" role="status">
          {notice}
        </div>
      )}
      {error && editing === undefined && !deleting && (
        <div className="alert" role="alert">
          {error}
        </div>
      )}
      <div className="knowledge-list">
        {visible.map((row) => (
          <article
            className="knowledge-card"
            key={(row.data.ontology?.project ?? "") + ":" + row.data.id}
          >
            <div className="section-title">
              <h3>{row.data.name}</h3>
              <span className="tag">{knowledgeLabel(row.data.status)}</span>
            </div>
            <p className="muted">
              {row.data.ontology && !project
                ? projects.find((p) => p.data.id === row.data.ontology?.project)
                    ?.data.name + " · "
                : ""}
              {row.data.category || "미분류"} · 담당자{" "}
              {row.data.owner || "미지정"}
              {row.data.aliases.length
                ? ` · 별칭: ${row.data.aliases.join(", ")}`
                : ""}
            </p>
            {row.data.ontology?.codeName && (
              <code>{row.data.ontology.codeName}</code>
            )}
            {row.data.summary && <p>{row.data.summary}</p>}
            {matches &&
              matches.find((m) => m.id === row.data.id)?.snippet !==
                row.data.summary && (
                <p>{matches.find((m) => m.id === row.data.id)?.snippet}</p>
              )}
            <details>
              <summary>
                {kind === "policy" ? "정책 내용 보기" : "용어 정의 보기"}
              </summary>
              <MarkdownBody body={row.data.content} repository="" />
              {row.data.ontology && (
                <div className="ontology-source">
                  {sourceTopics(row) && (
                    <small>온톨로지 프로젝트 {sourceTopics(row)}</small>
                  )}
                  <small>
                    원본 문서 <code>{row.data.ontology.docId}</code>
                  </small>
                  <small>
                    버전 <code>{row.data.ontology.versionId}</code>
                  </small>
                  {row.data.ontology.effectiveFrom && (
                    <small>시행일 {row.data.ontology.effectiveFrom}</small>
                  )}
                  {row.data.ontology.effectiveTo && (
                    <small>종료일 {row.data.ontology.effectiveTo}</small>
                  )}
                </div>
              )}
              {row.data.remarks && (
                <p className="muted">비고: {row.data.remarks}</p>
              )}
            </details>
            {kind === "policy" && !!row.data.dependsOn?.length && (
              <p className="muted policy-dependency-preview">
                따르는 정책:{" "}
                {row.data.dependsOn
                  .map(
                    (id) =>
                      (row.data.ontology
                        ? scopeRows.find(
                            (d) =>
                              d.data.id === id &&
                              inKnowledgeProject(
                                d.data,
                                row.data.ontology!.project,
                              ),
                          )
                        : graph.policies.get(id)
                      )?.data.name ?? "연결된 정책",
                  )
                  .join(", ")}
              </p>
            )}
            <div className="knowledge-card-footer">
              <small className="muted">
                {new Date(row.updatedAt).toLocaleString("ko-KR")} ·{" "}
                {row.data.editor}
              </small>
              <div className="actions">
                <button className="text-button" onClick={() => setImpact(row)}>
                  연결·영향 보기
                </button>
                {!row.data.ontology && ontology.canManage && link?.revision && (
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => setMapping(row)}
                  >
                    원본 전환
                  </button>
                )}
                {!row.data.ontology && (
                  <button
                    className="text-button"
                    onClick={() => {
                      setEditing(row);
                      setError("");
                    }}
                  >
                    {canWrite ? "편집" : "상세 보기"}
                  </button>
                )}
                {canWrite && !row.data.ontology && (
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => {
                      setDeleting(row);
                      setError("");
                    }}
                  >
                    삭제
                  </button>
                )}
              </div>
            </div>
          </article>
        ))}
      </div>
      {!visible.length && (
        <div className="empty empty-state">
          {matches || query || status || category ? (
            <>
              <strong>검색 조건에 맞는 {title}이 없습니다.</strong>
              <button
                onClick={() => {
                  setQuery("");
                  setStatus("");
                  setCategory("");
                }}
              >
                검색 초기화
              </button>
            </>
          ) : link && link.status !== "ready" ? (
            "온톨로지 연결 또는 동기화 상태를 확인하세요."
          ) : link ? (
            <>
              <strong>연결된 온톨로지 토픽에 등록된 {title}이 없습니다.</strong>
              <span>
                동기화는 정상입니다. 온톨로지에서 {title} 유형으로 공개한 문서만
                가져오며, 일반 노트는 표시하지 않습니다.
              </span>
            </>
          ) : (
            `등록된 ${title}이 없습니다.`
          )}
        </div>
      )}
      <p className="muted prd-footnote">
        {ontology.localCreation
          ? "현재 워크스페이스의 구성원에게 공유됩니다."
          : "새 정책과 용어는 온톨로지에서 작성하세요. 전환이 끝난 문서는 원본에서만 수정할 수 있습니다."}
      </p>
      {settings && project && (
        <OntologySettings
          project={project}
          api={api}
          onRefresh={onRefresh}
          onClose={() => setSettings(false)}
        />
      )}
      {mapping && link?.revision && (
        <OntologyMapping
          original={mapping}
          options={scopeRows}
          revision={link.revision}
          api={api}
          onRefresh={onRefresh}
          onClose={() => setMapping(undefined)}
        />
      )}
      {editing !== undefined && (
        <EditorDialog
          draftKey={`knowledge:${kind}:${editing?.data.id ?? "new"}`}
          revision={editing?.revision}
          title={`${title} ${editing ? "편집" : "등록"}`}
          busy={busy}
          onClose={close}
        >
          <form onSubmit={save}>
            <fieldset className="prd-fields" disabled={busy || !canWrite}>
              <label>
                {title}명
                <input
                  name="name"
                  required
                  maxLength={200}
                  defaultValue={editing?.data.name}
                  autoFocus
                />
              </label>
              <div className="form-grid">
                <label>
                  분류
                  <input
                    name="category"
                    maxLength={100}
                    defaultValue={editing?.data.category}
                    placeholder="예: 회원·결제·보안"
                  />
                </label>
                <label>
                  담당자
                  <input
                    name="owner"
                    maxLength={100}
                    defaultValue={editing?.data.owner}
                  />
                </label>
              </div>
              {kind === "glossary" && (
                <label>
                  별칭·약어
                  <input
                    name="aliases"
                    defaultValue={editing?.data.aliases.join(", ")}
                    placeholder="PRD, 제품 요구사항 문서"
                    aria-describedby="glossary-alias-help"
                  />
                </label>
              )}
              {kind === "glossary" && (
                <small id="glossary-alias-help" className="muted">
                  {(editing?.data.aliases.length ?? 0) > glossaryAliasLimit
                    ? `저장된 ${editing?.data.aliases.length}개는 유지됩니다. 별칭을 수정할 때는 ${glossaryAliasLimit}개 이하로 정리하세요.`
                    : `쉼표로 구분해 최대 ${glossaryAliasLimit}개까지 입력하세요. 각 별칭은 100자까지 작성할 수 있습니다.`}
                </small>
              )}
              <label>
                {kind === "policy" ? "정책 내용" : "정의"}
                <textarea
                  name="content"
                  aria-label={kind === "policy" ? "정책 내용" : "정의"}
                  required
                  rows={8}
                  maxLength={12000}
                  defaultValue={editing?.data.content}
                  placeholder="Markdown으로 작성할 수 있습니다."
                />
              </label>
              <label>
                비고
                <textarea
                  name="remarks"
                  aria-label="비고"
                  rows={3}
                  maxLength={2000}
                  defaultValue={editing?.data.remarks}
                />
              </label>
              {kind === "policy" && (
                <>
                  <p className="muted">
                    이 정책의 기준이 되는 정책을 연결하세요. 기준 정책이 바뀌면
                    이 정책을 사용하는 PRD도 영향 조회에 포함됩니다.
                  </p>
                  <ReferencePicker
                    key={editing?.data.id ?? "new-policy"}
                    name="dependsOn"
                    label="따르는 정책"
                    buttonLabel="기준 정책 선택"
                    max={50}
                    initial={editing?.data.dependsOn}
                    options={rows
                      .filter(
                        (r) =>
                          r.data.kind === "policy" &&
                          !r.data.ontology &&
                          r.data.id !== editing?.data.id,
                      )
                      .map((r) => ({
                        ...r.data,
                        disabledReason: blocked.has(r.data.id)
                          ? "현재 정책에 의존하고 있어 연결할 수 없습니다."
                          : undefined,
                      }))}
                  />
                </>
              )}
              <label>
                상태
                <select
                  name="status"
                  aria-label="상태"
                  defaultValue={editing?.data.status ?? "draft"}
                >
                  {Object.entries(knowledgeStates).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
            {editing && <KnowledgeImpactPanel id={editing.data.id} api={api} />}
            {error && (
              <p className="alert" role="alert">
                {error}
              </p>
            )}
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                data-draft-close
                onClick={close}
              >
                닫기
              </button>
              {canWrite && (
                <button className="button" disabled={busy}>
                  {title} 저장
                </button>
              )}
            </div>
          </form>
        </EditorDialog>
      )}
      {impact &&
        scopeRows.some(
          (r) =>
            r.data.id === impact.data.id &&
            r.data.ontology?.project === impact.data.ontology?.project,
        ) && (
          <EditorDialog
            title={`${impact.data.name} · 연결·영향`}
            busy={false}
            onClose={() => setImpact(null)}
          >
            <KnowledgeImpactPanel
              key={impact.data.id}
              id={impact.data.id}
              initialProject={impact.data.ontology?.project}
              api={api}
              onOpen={(kind, id) => {
                if (kind === "policies") {
                  const row = rows.find(
                    (r) =>
                      r.data.id === id &&
                      r.data.kind === "policy" &&
                      (!impact.data.ontology ||
                        inKnowledgeProject(
                          r.data,
                          impact.data.ontology.project,
                        )),
                  );
                  if (row) setImpact(row);
                } else if (onOpenRelated) {
                  setImpact(null);
                  onOpenRelated(kind, id);
                }
              }}
            />
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => setImpact(null)}
              >
                닫기
              </button>
            </div>
          </EditorDialog>
        )}
      {deleting && (
        <EditorDialog title={`${title} 삭제 확인`} busy={busy} onClose={close}>
          <p>
            ‘{deleting.data.name}’ 항목을 삭제할까요? PRD에서 참조 중인 항목은
            삭제할 수 없습니다. 사용 중단 상태로 보관할 수 있습니다.
          </p>
          {error && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button
              className="button secondary"
              disabled={busy}
              onClick={close}
            >
              취소
            </button>
            <button
              className="button danger"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api("knowledge/delete", {
                    id: deleting.data.id,
                    revision: deleting.revision,
                  });
                  setDeleting(null);
                  setNotice(`${title}을 삭제했습니다.`);
                })
              }
            >
              삭제 확인
            </button>
          </div>
        </EditorDialog>
      )}
    </section>
  );
}
