"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Service } from "../core/service";
import type { Project } from "../core/model";
import { topicLimit } from "../ontology/contract";
import EditorDialog from "./editor-dialog";

type Config = Awaited<ReturnType<Service["getProjectConfiguration"]>>;
type Api = (path: string, body?: unknown) => Promise<any>;
type Topic = {
  topicId: string;
  title: string;
  summary?: string;
  canCreateProject?: boolean;
};
type Candidates = {
  items: Topic[];
  offset: number;
  limit: number;
  total: number;
};
type Mode = "current" | "project" | "area" | "unlink";
const labels: Record<string, string> = {
  match: "일치",
  missing: "UUID 누락",
  unindexed: "색인 대기",
  invalid: "YAML 오류",
  mismatch: "UUID 불일치",
  unlinked: "서버 연결 필요",
};
const syncLabels: Record<string, string> = {
  disabled: "서버 연결 설정 필요",
  pending: "첫 동기화 대기",
  ready: "동기화 완료",
  denied: "서비스 권한 확인 필요",
  changed: "원본이 바뀌어 동기화 미완료",
  limited: "호출 한도 도달",
  missing: "원본 접근 불가",
  malformed: "응답 형식 확인 필요",
  invalid: "요청 조건 확인 필요",
  conflict: "원본 충돌 확인 필요",
  unavailable: "서비스 연결 실패",
  stale: "최신 상태 확인 필요",
};
export function syncLabel(status: string | null) {
  return syncLabels[status ?? ""] ?? "연결 전";
}

const inheritance =
  "이 프로젝트의 모든 태스크와 하위 태스크가 연결한 온톨로지 프로젝트의 정책과 용어를 함께 참조합니다.";

function RepositoryChecks({ config }: { config: Config }) {
  const [copied, setCopied] = useState("");
  const { repositories, topicId, topics } = config.connection;
  const matches = repositories.filter((r) => r.status === "match").length;
  const yaml = [
    "version: 1",
    "workspace: " + JSON.stringify(config.workspace),
    "project: " + JSON.stringify(config.project),
    "ontology:",
    ...(topics.length > 1
      ? ["  topicIds:", ...topics.map((t) => "    - " + t.topicId)]
      : ["  topicId: " + topicId]),
  ].join("\n");
  if (!repositories.length)
    return (
      <p className="muted">
        연결할 저장소를 프로젝트에 추가하면 YAML을 대조할 수 있습니다.
      </p>
    );
  return (
    <details
      className="ontology-checks"
      open={!!topicId && matches !== repositories.length}
    >
      <summary>
        저장소 YAML ·{" "}
        {topicId
          ? matches + " / " + repositories.length + " 일치"
          : "연결 전 확인"}
      </summary>
      <ul>
        {repositories.map((row) => (
          <li key={row.repository}>
            <div>
              <strong>{row.repository}</strong>
              {row.commitSha && <code>{row.commitSha.slice(0, 7)}</code>}
              {row.status !== "match" &&
                row.yamlTopicIds.map((id) => <small key={id}>{id}</small>)}
            </div>
            <span
              className={
                row.status === "match" ? "ontology-ok" : "ontology-warning"
              }
            >
              {labels[row.status]}
            </span>
          </li>
        ))}
      </ul>
      {config.configuration.errors.map((e, i) => (
        <p role="alert" key={i}>
          {e.repository} · {e.message}
        </p>
      ))}
      {topicId && (
        <>
          <p>
            각 저장소의 <code>.cloud-pm/project.yaml</code>에 아래 값을 반영해
            기본 브랜치에 머지하세요. 기존 태스크 설정은 유지하세요.
          </p>
          <pre>{yaml}</pre>
          <div className="actions">
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(yaml);
                  setCopied("복사했습니다.");
                } catch {
                  setCopied("위 내용을 선택해 복사하세요.");
                }
              }}
            >
              YAML 복사
            </button>
            <small role="status">{copied}</small>
          </div>
        </>
      )}
    </details>
  );
}

export default function OntologySettings({
  project,
  api,
  onRefresh,
  onClose,
}: {
  project: Project;
  api: Api;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const id = project.id,
    apiRef = useRef(api);
  apiRef.current = api;
  const [config, setConfig] = useState<Config>();
  const [mode, setMode] = useState<Mode>("current");
  const [query, setQuery] = useState("");
  const [choice, setChoice] = useState<Topic>();
  // 지정하지 않으면 모든 연결을 해제한다.
  const [removing, setRemoving] =
    useState<Config["connection"]["topics"][number]>();
  const [page, setPage] = useState<Candidates>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const c = config?.connection;
  const read = async (): Promise<Config> =>
    apiRef.current("projects/configuration?project=" + encodeURIComponent(id));
  useEffect(() => {
    let active = true;
    read()
      .then((result) => {
        if (!active) return;
        setConfig(result);
        if (
          !result.connection.topicId &&
          !result.connection.pending &&
          result.connection.canConfigure &&
          result.connection.enabled
        )
          setMode("project");
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [id]);
  const sequence = useRef(0);
  const [searching, setSearching] = useState(false);
  async function candidates(
    kind: "project" | "area",
    q: string,
    offset: number,
  ) {
    const current = ++sequence.current;
    setSearching(true);
    setPage(undefined);
    setError("");
    try {
      const params = new URLSearchParams({
        project: id,
        kind,
        q,
        offset: String(offset),
        limit: "8",
      });
      const data = await apiRef.current("ontology/topics?" + params);
      if (current === sequence.current) setPage(data);
    } catch (e) {
      if (current === sequence.current) setError((e as Error).message);
    } finally {
      if (current === sequence.current) setSearching(false);
    }
  }
  useEffect(() => {
    if (mode === "project" || mode === "area") void candidates(mode, "", 0);
    return () => {
      sequence.current++;
    };
  }, [mode, id]);
  function change(next: Mode) {
    setPage(undefined);
    setQuery("");
    setError("");
    setNotice("");
    setChoice(undefined);
    setRemoving(undefined);
    setMode(next);
  }
  const submitting = useRef(false);
  async function run(
    action: "link" | "unlink" | "create" | "recover" | "sync",
    values: object = {},
  ) {
    if (!c || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setNotice("");
    setError("");
    let linked = false;
    try {
      if (action !== "sync") {
        await api("ontology/" + action, {
          project: id,
          revision: c.revision,
          ...values,
        });
        linked = action !== "unlink";
        change("current");
        if (action === "unlink")
          setNotice("연결을 해제했습니다. 원본과 기존 참조는 보존됩니다.");
      }
      if (action !== "unlink" || (removing && c.topics.length > 1))
        await api("ontology/sync", { project: id });
    } catch (e) {
      setError((linked ? "연결을 저장했습니다. " : "") + (e as Error).message);
    } finally {
      try {
        const refreshed = await read();
        setConfig(refreshed);
        if (refreshed.connection.pending || refreshed.connection.topicId)
          setMode("current");
        await onRefresh();
      } catch {
        setError("저장 결과를 확인할 수 없습니다. 화면을 새로고침하세요.");
      } finally {
        setBusy(false);
        submitting.current = false;
      }
    }
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void run("create", { ...values, parentTopicId: choice?.topicId });
  }
  const searchingFor = mode === "area" ? "영역" : "프로젝트";
  return (
    <EditorDialog
      title={project.name + " · 온톨로지"}
      busy={busy}
      onClose={onClose}
    >
      <div className="ontology-settings" aria-busy={busy}>
        {!config && !error && <p role="status">연결을 확인하고 있습니다.</p>}
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <p role="status" className="ontology-ok">
            {notice}
          </p>
        )}
        {busy && <p role="status">온톨로지에서 확인 중입니다.</p>}
        {c && !c.enabled && (
          <p>
            서버 관리자가 온톨로지 주소와 서비스 자격을 설정하면 연결할 수
            있습니다.
          </p>
        )}
        {config && c && mode === "current" && (
          <>
            {c.topicId ? (
              <div className="ontology-current">
                <h3>연결된 온톨로지 프로젝트 {c.topics.length}개</h3>
                <ul className="ontology-topics">
                  {c.topics.map((t) => (
                    <li key={t.topicId}>
                      <div>
                        <strong>{t.title ?? "이름 확인 불가"}</strong>
                        <code>{t.topicId}</code>
                        <small
                          className={
                            t.availability === "ready"
                              ? undefined
                              : "ontology-warning"
                          }
                        >
                          {t.documentCount === null
                            ? syncLabel(t.availability)
                            : "정책과 용어 " + t.documentCount + "개"}
                        </small>
                      </div>
                      {c.canManage && c.topics.length > 1 && (
                        <button
                          type="button"
                          className="text-button"
                          disabled={busy}
                          aria-label={(t.title ?? t.topicId) + " 연결 해제"}
                          onClick={() => {
                            change("unlink");
                            setRemoving(t);
                          }}
                        >
                          해제
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
                <p
                  role="status"
                  className={
                    c.availability === "ready"
                      ? "ontology-ok"
                      : "ontology-warning"
                  }
                >
                  {syncLabel(c.availability)}
                  {c.documentCount !== null &&
                    (c.topics.length > 1
                      ? " · 중복을 제외한 정책과 용어 "
                      : " · 정책과 용어 ") +
                      c.documentCount +
                      "개"}
                </p>
                {c.checkedAt && (
                  <small>
                    마지막 확인 {new Date(c.checkedAt).toLocaleString("ko-KR")}
                  </small>
                )}
                {c.retryAt && Date.parse(c.retryAt) > Date.now() && (
                  <small>
                    다시 시도 가능{" "}
                    {new Date(c.retryAt).toLocaleTimeString("ko-KR")}
                  </small>
                )}
              </div>
            ) : c.pending ? (
              <p>
                {c.conflict
                  ? "요청 키가 충돌했습니다. 관리자가 기존 요청을 확인하고 생성 대기를 해제해야 합니다."
                  : "저장된 생성 요청이 있습니다. 기존 UUID를 먼저 확인하고, 없으면 같은 요청으로 다시 생성합니다."}
              </p>
            ) : (
              <p>{inheritance}</p>
            )}
            <div className="actions">
              {c.enabled && c.canSync && c.topicId && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => void run("sync")}
                >
                  지금 동기화
                </button>
              )}
              {c.enabled && c.canConfigure && c.pending && !c.conflict && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => void run("recover")}
                >
                  생성 요청 복구
                </button>
              )}
              {c.enabled &&
                c.canConfigure &&
                !c.pending &&
                c.topics.length < topicLimit && (
                  <button disabled={busy} onClick={() => change("project")}>
                    {c.topicId ? "연결 추가" : "프로젝트 찾기"}
                  </button>
                )}
              {c.canManage && (c.topicId || c.pending) && (
                <button
                  disabled={busy}
                  className="button danger"
                  onClick={() => change("unlink")}
                >
                  {c.pending
                    ? "생성 대기 해제"
                    : c.topics.length > 1
                      ? "모두 해제"
                      : "연결 해제"}
                </button>
              )}
            </div>
            <RepositoryChecks config={config} />
          </>
        )}
        {(mode === "project" || mode === "area") && (
          <>
            <p>
              {inheritance}{" "}
              {mode === "area"
                ? "새 프로젝트를 만들 상위 영역을 선택하세요."
                : "다른 워크스페이스에서 같은 업무를 관리한다면 기존 프로젝트를 선택하세요."}
            </p>
            {mode === "project" &&
              config &&
              !c?.topicId &&
              config.connection.repositories.some(
                (r) => r.yamlTopicId || r.status === "invalid",
              ) && <RepositoryChecks config={config} />}
            <form
              className="ontology-query"
              onSubmit={(e) => {
                e.preventDefault();
                setChoice(undefined);
                void candidates(mode, query.trim(), 0);
              }}
            >
              <input
                aria-label={"온톨로지 " + searchingFor + " 검색"}
                value={query}
                maxLength={100}
                placeholder={searchingFor + " 이름 또는 별칭"}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button disabled={busy || searching}>검색</button>
            </form>
            {searching && <p role="status">후보를 찾고 있습니다.</p>}
            {page && (
              <>
                <ul className="ontology-candidates">
                  {page.items.map((t) => (
                    <li key={t.topicId}>
                      <div>
                        <strong>{t.title}</strong>
                        {t.summary && <p>{t.summary}</p>}
                        <code>{t.topicId}</code>
                      </div>
                      {mode === "area" ? (
                        <button
                          type="button"
                          disabled={busy || !t.canCreateProject}
                          aria-pressed={choice?.topicId === t.topicId}
                          onClick={() => setChoice(t)}
                        >
                          {!t.canCreateProject
                            ? "생성 불가"
                            : choice?.topicId === t.topicId
                              ? "선택됨"
                              : "영역 선택"}
                        </button>
                      ) : (
                        <button
                          onClick={() =>
                            void run("link", { topicId: t.topicId })
                          }
                          disabled={
                            busy ||
                            c?.topics.some((x) => x.topicId === t.topicId)
                          }
                        >
                          {c?.topics.some((x) => x.topicId === t.topicId)
                            ? "연결됨"
                            : "연결"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
                {!page.items.length && (
                  <p>
                    {mode === "area"
                      ? "검색된 영역이 없습니다."
                      : "검색된 프로젝트가 없습니다."}
                  </p>
                )}
                {page.total > page.limit && (
                  <div className="actions">
                    <button
                      disabled={busy || !page.offset}
                      onClick={() =>
                        void candidates(
                          mode,
                          query,
                          Math.max(0, page.offset - page.limit),
                        )
                      }
                    >
                      이전
                    </button>
                    <span>
                      {page.offset + 1}–{page.offset + page.items.length} /{" "}
                      {page.total}
                    </span>
                    <button
                      disabled={
                        busy || page.offset + page.items.length >= page.total
                      }
                      onClick={() =>
                        void candidates(
                          mode,
                          query,
                          page.offset + page.items.length,
                        )
                      }
                    >
                      다음
                    </button>
                  </div>
                )}
              </>
            )}
            {mode === "area" && choice && (
              <form
                className="ontology-create"
                onSubmit={create}
                key={choice.topicId}
              >
                <label>
                  프로젝트 이름
                  <input
                    name="title"
                    required
                    defaultValue={project.name}
                    maxLength={200}
                  />
                </label>
                <label>
                  요약
                  <textarea
                    name="summary"
                    required
                    maxLength={300}
                    defaultValue={project.goal.slice(0, 300)}
                    rows={2}
                  />
                </label>
                <label>
                  프로젝트 안내 (Markdown)
                  <textarea
                    name="bodyMd"
                    required
                    maxLength={200000}
                    defaultValue={"# " + project.name + "\n\n" + project.goal}
                    rows={4}
                  />
                </label>
                <div className="actions">
                  <button className="button" disabled={busy}>
                    생성 후 연결
                  </button>
                  <span>{choice.title}에 생성</span>
                </div>
              </form>
            )}
            <div className="actions">
              {mode === "project" && !c?.topicId && (
                <button
                  disabled={busy}
                  className="text-button"
                  onClick={() => change("area")}
                >
                  새 온톨로지 프로젝트 만들기
                </button>
              )}
              {mode === "area" && (
                <button disabled={busy} onClick={() => change("project")}>
                  기존 프로젝트 찾기
                </button>
              )}
              {c?.topicId && (
                <button disabled={busy} onClick={() => change("current")}>
                  취소
                </button>
              )}
            </div>
          </>
        )}
        {mode === "unlink" && (
          <>
            <h3>
              {removing
                ? (removing.title ?? removing.topicId) +
                  " 연결을 해제하시겠습니까?"
                : c?.pending
                  ? "생성 대기를 해제하시겠습니까?"
                  : "온톨로지 연결을 모두 해제하시겠습니까?"}
            </h3>
            <p>
              원격 프로젝트와 기존 PRD 참조는 유지됩니다. 이 연결에서만 보이는
              정책과 용어는 더 이상 표시되지 않습니다.
            </p>
            {c?.pending && (
              <p>
                이미 생성된 프로젝트가 있을 수 있습니다. 다시 생성하기 전에 기존
                토픽을 검색하세요.
              </p>
            )}
            <div className="actions">
              <button disabled={busy} onClick={() => change("current")}>
                취소
              </button>
              <button
                disabled={busy}
                className="button danger"
                onClick={() =>
                  void run(
                    "unlink",
                    removing ? { topicId: removing.topicId } : {},
                  )
                }
              >
                해제 확인
              </button>
            </div>
          </>
        )}
      </div>
    </EditorDialog>
  );
}
