"use client";
import { useState, useRef } from "react";
import type { Users } from "../users/service";
import MemberRoleRow, { roleNames } from "./member-role-row";

type Workspace = Awaited<ReturnType<Users["workspace"]>>;
function matches(person: { display_name: string; login: string }, q: string) {
  const term = q.trim().replace(/^@/, "").toLowerCase();
  return [person.display_name, person.login].some((s) =>
    s.toLowerCase().includes(term),
  );
}

export default function WorkspacePeople({
  data,
  call,
  load,
  busy,
  setBusy,
}: {
  data: Workspace;
  call: (path: string, body: unknown) => Promise<any>;
  load: () => Promise<void>;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const panel = data.admissions;
  const awaiting = panel?.entries.filter((e) => e.status === "requested") ?? [];
  const sent = panel?.entries.filter((e) => e.status === "invited") ?? [];
  const [view, setView] = useState<"members" | "requests" | "invite">(
    awaiting.length ? "requests" : "members",
  );
  const [search, setSearch] = useState(""),
    [role, setRole] = useState(""),
    [candidateQuery, setCandidateQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]),
    [code, setCode] = useState(""),
    [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const pending = useRef(false);
  const members = data.members.filter(
    (m) =>
      (!role || (m.owner ? "owner" : m.role) === role) && matches(m, search),
  );
  const candidates = (panel?.candidates ?? []).filter((p) =>
    matches(p, candidateQuery),
  );
  const picked = (panel?.candidates ?? []).filter((p) =>
    selected.includes(p.id),
  );
  const all =
    candidates.length > 0 && candidates.every((p) => selected.includes(p.id));
  async function run(fn: () => Promise<string>, refresh = true) {
    if (pending.current || busy) return;
    pending.current = true;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const msg = await fn();
      setNotice(msg);
      if (refresh) {
        await load();
        window.dispatchEvent(new Event("pm-admissions"));
      }
    } catch (e) {
      setError((e as Error).message);
      if (refresh) await load();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function manageCode(action: "reveal" | "issue" | "rotate") {
    void run(async () => {
      const r = await call("admissions/code", { action });
      setCode(r.code);
      setConfirm(false);
      return action === "reveal" ? "" : "새 참여 코드를 발급했습니다.";
    }, action !== "reveal");
  }
  function review(
    id: string,
    action: "approve" | "reject" | "revoke",
    memberRole?: string,
  ) {
    void run(async () => {
      await call("admissions/review", { id, action, role: memberRole });
      return action === "approve"
        ? "참여를 승인했습니다."
        : action === "reject"
          ? "참여 신청을 거절했습니다."
          : "초대를 취소했습니다.";
    });
  }
  return (
    <div className="people">
      {panel && (
        <div className="people-views" role="group" aria-label="사용자 관리">
          {(["members", "requests", "invite"] as const).map((k) => (
            <button
              type="button"
              key={k}
              aria-pressed={view === k}
              disabled={busy}
              onClick={() => {
                setView(k);
                setError("");
                setNotice("");
                setCode("");
                setConfirm(false);
              }}
            >
              {k === "members"
                ? "멤버"
                : k === "requests"
                  ? "승인 대기"
                  : "초대·참여 코드"}
              {k !== "invite" && (
                <span>
                  {k === "members" ? data.members.length : awaiting.length}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {notice && (
        <p className="success-note" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
      {(!panel || view === "members") && (
        <>
          <div className="people-filter">
            <input
              type="search"
              aria-label="멤버 검색"
              placeholder="이름 또는 아이디 검색"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              aria-label="역할 필터"
              value={role}
              onChange={(e) => setRole(e.target.value)}
            >
              <option value="">모든 역할</option>
              {Object.entries(roleNames).map(([key, name]) => (
                <option key={key} value={key}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          {members.length === 0 && (
            <p className="people-empty">
              조건에 맞는 멤버가 없습니다.{" "}
              <button
                className="text-button"
                type="button"
                onClick={() => {
                  setRole("");
                  setSearch("");
                }}
              >
                필터 초기화
              </button>
            </p>
          )}
          <ul className="member-list">
            {members.map((m) => (
              <MemberRoleRow
                key={m.id}
                member={m}
                busy={busy}
                canPromote={data.role === "owner"}
                canManage={
                  !!data.admin &&
                  !!data.viewerId &&
                  !m.owner &&
                  m.id !== data.viewerId &&
                  (data.role === "owner" || m.role !== "admin")
                }
                action={async (path, body) =>
                  run(async () => {
                    await call(path, body);
                    return path === "members/remove"
                      ? "멤버를 제외했습니다."
                      : "역할을 저장했습니다.";
                  })
                }
              />
            ))}
          </ul>
          {data.admin && (
            <p className="section-description">
              멤버는 업무를 수정할 수 있습니다. 관리자 지정과 해제는 소유자만 할
              수 있습니다.
            </p>
          )}
        </>
      )}
      {panel && view === "requests" && (
        <>
          {!awaiting.length && (
            <p className="people-empty">현재 승인할 신청이 없습니다.</p>
          )}
          {awaiting.map((e) => (
            <form
              className="people-row"
              key={e.id}
              onSubmit={(event) => {
                event.preventDefault();
                review(
                  e.id,
                  "approve",
                  String(new FormData(event.currentTarget).get("role")),
                );
              }}
            >
              <span>
                <strong>{e.display_name}</strong> @{e.login}
                <small>
                  {new Date(e.requested_at!).toLocaleString("ko-KR")} 신청
                </small>
              </span>
              <select
                name="role"
                aria-label={`@${e.login} 승인 역할`}
                disabled={busy}
                defaultValue="member"
              >
                <option value="member">멤버</option>
                <option value="viewer">조회 전용</option>
              </select>
              <button type="submit" className="button" disabled={busy}>
                승인
              </button>
              <button
                type="button"
                className="text-button danger"
                disabled={busy}
                onClick={() => review(e.id, "reject")}
              >
                거절
              </button>
            </form>
          ))}
          {sent.length > 0 && (
            <>
              <h4>신청 전 초대 {sent.length}명</h4>
              {sent.map((e) => (
                <div className="people-row" key={e.id}>
                  <span>
                    {e.display_name} @{e.login}
                    <small>
                      {new Date(e.created_at).toLocaleDateString("ko-KR")} 발송
                      · 7일간 유효
                    </small>
                  </span>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => review(e.id, "revoke")}
                  >
                    초대 취소
                  </button>
                </div>
              ))}
            </>
          )}
        </>
      )}
      {panel && view === "invite" && (
        <>
          <h4>참여 코드</h4>
          {!panel.codeSince ? (
            <>
              <p className="section-description">
                코드를 발급하면 참여 신청을 관리자가 승인해야 합니다. 기존
                멤버는 유지되고 초대 링크와 GitHub 조직을 통한 즉시 참여는
                중지됩니다.
              </p>
              <button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => manageCode("issue")}
              >
                참여 코드 발급
              </button>
            </>
          ) : (
            <>
              <p className="section-description">
                워크스페이스 선택 화면에서 코드를 입력하면 승인 대기에
                표시됩니다.
              </p>
              <div className="people-code">
                {code ? (
                  <>
                    <code>{code}</code>
                    <button
                      className="button secondary"
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await navigator.clipboard.writeText(code);
                          return "참여 코드를 복사했습니다.";
                        }, false)
                      }
                    >
                      코드 복사
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setCode("")}
                    >
                      숨기기
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => manageCode("reveal")}
                  >
                    참여 코드 보기
                  </button>
                )}
                {!confirm && (
                  <button
                    className="text-button"
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirm(true)}
                  >
                    코드 재발급
                  </button>
                )}
              </div>
              {confirm && (
                <div className="people-code">
                  이전 코드는 즉시 만료됩니다. 기존 신청은 유지됩니다.
                  <button
                    className="button secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => manageCode("rotate")}
                  >
                    재발급 확인
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className="text-button"
                    onClick={() => setConfirm(false)}
                  >
                    취소
                  </button>
                </div>
              )}
              <h4>기본 워크스페이스에서 초대</h4>
              <p className="section-description">
                개인 알림함에 7일간 유효한 초대를 보냅니다. 초대받은 사람은 코드
                없이 신청할 수 있고, 승인 후 참여합니다.
              </p>
              {!panel.candidates.length ? (
                <p className="people-empty">
                  이미 참여했거나 초대·신청 중인 사람을 제외하면 초대할 멤버가
                  없습니다.
                </p>
              ) : (
                <>
                  <input
                    type="search"
                    aria-label="초대할 멤버 검색"
                    placeholder="이름 또는 아이디 검색"
                    value={candidateQuery}
                    onChange={(e) => setCandidateQuery(e.target.value)}
                  />
                  <div className="people-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={all}
                        disabled={busy || !candidates.length}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [
                                  ...new Set([
                                    ...selected,
                                    ...candidates.map((p) => p.id),
                                  ]),
                                ]
                              : selected.filter(
                                  (id) => !candidates.some((p) => p.id === id),
                                ),
                          )
                        }
                      />
                      검색 결과 전체 선택 ({candidates.length})
                    </label>
                    <button
                      type="button"
                      className="button"
                      disabled={busy || !picked.length || picked.length > 100}
                      onClick={() =>
                        void run(async () => {
                          const result = await call("admissions/invite", {
                            userIds: picked.map((p) => p.id),
                          });
                          setSelected([]);
                          setCandidateQuery("");
                          return `${result.sent}명에게 초대를 보냈습니다.${result.skipped ? " 이미 처리된 " + result.skipped + "명은 제외했습니다." : ""}`;
                        })
                      }
                    >
                      {picked.length}명 초대
                    </button>
                  </div>
                  {picked.length > 100 && (
                    <p className="alert" role="alert">
                      한 번에 100명까지 선택하세요.
                    </p>
                  )}
                  {!candidates.length && (
                    <p className="people-empty">검색 결과가 없습니다.</p>
                  )}
                  <div className="people-choices">
                    {candidates.map((p) => (
                      <label key={p.id}>
                        <input
                          type="checkbox"
                          checked={selected.includes(p.id)}
                          disabled={busy}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? [...selected, p.id]
                                : selected.filter((id) => id !== p.id),
                            )
                          }
                        />
                        <strong>{p.display_name}</strong> @{p.login}
                      </label>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
