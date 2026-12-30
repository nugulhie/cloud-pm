"use client";
import { useEffect, useRef, useState } from "react";
import type { Admissions } from "../workspaces/admissions";
import type { Service } from "../core/service";
type Inbox = Awaited<ReturnType<Service["listNotifications"]>>;
export default function NotificationInbox({
  api,
  onOpen,
  accountId,
  onWorkspace,
}: {
  accountId?: string;
  onWorkspace: (id: string, manage: boolean) => Promise<void>;
  api: (path: string, body?: unknown) => Promise<any>;
  onOpen: (task: string, destination?: string) => void;
}) {
  const [invites, setInvites] = useState<
    Awaited<ReturnType<Admissions["inbox"]>>
  >([]);
  const [reviews, setReviews] = useState<
    Awaited<ReturnType<Admissions["awaitingReview"]>>
  >([]);
  const request = useRef(api);
  request.current = api;
  const [inbox, setInbox] = useState<Inbox>({ notifications: [], unread: 0 });
  const [open, setOpen] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const active = useRef(true),
    pending = useRef(false),
    dialog = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  async function auth(path: string, body?: unknown) {
    const response = await fetch("/api/auth/" + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok)
      throw new Error(data.error ?? "참여 요청을 확인할 수 없습니다.");
    return data;
  }
  const count =
    inbox.unread +
    reviews.reduce((n, r) => n + r.count, 0) +
    invites.filter((i) => i.status !== "requested").length;
  async function load() {
    const n = ++generation.current;
    const [normal, personal] = await Promise.allSettled([
      request.current("notifications"),
      accountId ? auth("admissions/inbox") : Promise.resolve(null),
    ]);
    if (!active.current || generation.current !== n) return;
    if (normal.status === "fulfilled") setInbox(normal.value);
    if (accountId && personal.status === "fulfilled") {
      const ok = personal.value?.viewerId === accountId;
      setInvites(ok ? personal.value.invitations : []);
      setReviews(ok ? personal.value.reviews : []);
    }
    if (personal.status === "rejected") throw personal.reason;
    if (normal.status === "rejected") throw normal.reason;
  }
  function respond(id: string, action: string) {
    void run(async () => {
      await auth("admissions/respond", { id, action });
    });
  }
  function enter(id: string, manage: boolean, notice?: string) {
    void run(async () => {
      await auth("workspaces/switch", { id });
      if (notice)
        await auth("admissions/respond", {
          id: notice,
          action: "dismiss",
        }).catch(() => {});
      setOpen(false);
      await onWorkspace(id, manage);
    });
  }
  useEffect(() => {
    active.current = true;
    void load().catch(() => {});
    const refresh = () => {
      void load().catch(() => {});
    };
    window.addEventListener("pm-admissions", refresh);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !pending.current)
        void load().catch(() => {});
    }, 30000);
    return () => {
      active.current = false;
      window.removeEventListener("pm-admissions", refresh);
      clearInterval(timer);
    };
  }, [accountId]);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
    } catch (e) {
      if (active.current)
        setError(e instanceof Error ? e.message : "알림 처리에 실패했습니다.");
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="button secondary notification-trigger"
        aria-label={`알림함, 미읽음 ${count}개`}
        onClick={() => {
          setOpen(true);
          void run(async () => {});
        }}
      >
        알림
        {count > 0 && <span className="notification-count">{count}</span>}
      </button>
      <dialog
        ref={dialog}
        className="notification-dialog"
        aria-label="개인 알림함"
        onCancel={(e) => {
          e.preventDefault();
          setOpen(false);
        }}
      >
        <div className="discussion-heading">
          <h2>알림함</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="알림함 닫기"
            onClick={() => setOpen(false)}
          >
            ×
          </button>
        </div>
        <p className="section-description">
          참여 요청과 현재 워크스페이스의 업무 알림을 30초마다 갱신합니다.
        </p>
        <div className="comment-actions">
          <button
            className="text-button"
            disabled={busy}
            onClick={() => void run(async () => {})}
          >
            알림 새로고침
          </button>
          <button
            className="text-button"
            disabled={busy || !inbox.unread}
            onClick={() =>
              void run(async () => {
                await Promise.all(
                  inbox.notifications
                    .filter((n) => !n.read)
                    .map((n) =>
                      request.current("notifications/read", {
                        id: n.id,
                        revision: n.revision,
                      }),
                    ),
                );
              })
            }
          >
            모두 읽음
          </button>
        </div>
        {error && (
          <p className="alert" role="alert">
            {error}
          </p>
        )}
        {(invites.length > 0 || reviews.length > 0) && (
          <section
            className="admission-inbox"
            aria-label="워크스페이스 참여 알림"
          >
            {reviews.map((r) => (
              <div className="people-row" key={r.id}>
                <span>
                  <strong>{r.name}</strong>
                  <small>승인 대기 {r.count}명</small>
                </span>
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  onClick={() => enter(r.id, true)}
                >
                  참여 신청 관리
                </button>
              </div>
            ))}
            {invites.map((i) => (
              <div className="people-row" key={i.id}>
                <span>
                  <strong>{i.name}</strong>
                  <small>
                    {i.status === "invited"
                      ? "참여 초대 · " +
                        new Date(i.expires_at!).toLocaleDateString("ko-KR") +
                        "까지 신청"
                      : i.status === "requested"
                        ? "관리자 승인 대기 중"
                        : i.status === "approved"
                          ? "참여 승인 완료"
                          : "관리자가 참여 신청을 거절했습니다."}
                  </small>
                </span>
                {i.status === "invited" ? (
                  <>
                    <button
                      type="button"
                      className="button"
                      disabled={busy}
                      onClick={() => respond(i.id, "request")}
                    >
                      참여 신청
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => respond(i.id, "decline")}
                    >
                      거절
                    </button>
                  </>
                ) : i.status === "requested" ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="text-button"
                    onClick={() => respond(i.id, "withdraw")}
                  >
                    신청 취소
                  </button>
                ) : (
                  <>
                    {i.status === "approved" && (
                      <button
                        type="button"
                        className="button"
                        disabled={busy}
                        onClick={() => enter(i.workspace_id, false, i.id)}
                      >
                        워크스페이스 열기
                      </button>
                    )}
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => respond(i.id, "dismiss")}
                    >
                      확인
                    </button>
                  </>
                )}
              </div>
            ))}
          </section>
        )}
        {!invites.length && !reviews.length && !inbox.notifications.length && (
          <p className="empty">받은 알림이 없습니다.</p>
        )}
        <ol className="notification-list">
          {inbox.notifications.map((n) => (
            <li key={n.id}>
              <button
                className={`notification-item${n.read ? "" : " unread"}`}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await request.current("notifications/read", {
                      id: n.id,
                      revision: n.revision,
                    });
                    if (active.current) {
                      setOpen(false);
                      onOpen(n.task, n.destination);
                    }
                  })
                }
              >
                <strong>
                  {!n.read && (
                    <>
                      <span className="live-dot" aria-hidden="true" />
                      <span className="sr-only">읽지 않음</span>
                    </>
                  )}{" "}
                  {n.title}
                </strong>
                <span>{n.author}</span>
                <p>{n.body.slice(0, 160)}</p>
                <time dateTime={n.updatedAt}>
                  {new Date(n.updatedAt).toLocaleString("ko-KR")}
                </time>
              </button>
            </li>
          ))}
        </ol>
      </dialog>
    </>
  );
}
