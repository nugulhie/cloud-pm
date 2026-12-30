import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../core/model";
import type { Store } from "../db/store";
import { encryptToken, decryptToken, tokenHash } from "../users/crypto";
import { Workspaces } from "./service";

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCode() {
  return Array.from(randomBytes(12), (b) => alphabet[b % 32]).join("");
}
const stale = () =>
  new DomainError(
    "이미 처리됐거나 만료되었습니다. 목록을 새로고침하세요.",
    409,
  );
const active =
  "(a.status='requested' OR (a.status='invited' AND a.created_at>now()-interval '7 days'))";
type Person = { id: string; login: string; display_name: string };
type Entry = Person & {
  status: "invited" | "requested";
  created_at: string;
  requested_at: string | null;
};
type Notice = {
  id: string;
  workspace_id: string;
  name: string;
  status: "requested" | "invited" | "approved" | "rejected";
  expires_at: string | null;
  role: string | null;
};

// 계정에 직접 보낸 초대와 참여 코드 모두 신청 경로다. 멤버십은 승인 시에만 만든다.
export class Admissions {
  constructor(
    private store: Store,
    private userId: string,
  ) {}
  private async admin(store: Store, id: string, lock = false) {
    if (lock)
      await store.query(
        "SELECT id FROM workspace_settings WHERE id=$1 FOR UPDATE",
        [id],
      );
    const { role } = await new Workspaces(store, this.userId).get(id);
    if (!["admin", "owner"].includes(role) || id === "main")
      throw new DomainError(
        "대상 워크스페이스 관리자만 처리할 수 있습니다.",
        403,
      );
  }
  private async candidates(store: Store, id: string) {
    return store.query<Person>(
      `SELECT u.id,u.login,u.display_name FROM workspace_members m
      JOIN app_users u ON u.id=m.user_id WHERE m.workspace_id='main'
      AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id='main' AND user_id=$2)
      AND NOT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=u.id)
      AND NOT EXISTS(SELECT 1 FROM workspace_admissions a WHERE a.workspace_id=$1 AND a.user_id=u.id AND ${active})
      AND NOT EXISTS(SELECT 1 FROM workspace_invites WHERE workspace_id=$1 AND expected_login=u.login AND status='pending' AND expires_at>now())
      ORDER BY u.display_name,u.login`,
      [id, this.userId],
    );
  }
  async panel(id: string) {
    await this.admin(this.store, id);
    const code = (
      await this.store.query<{ created_at: string }>(
        "SELECT created_at FROM workspace_join_codes WHERE workspace_id=$1",
        [id],
      )
    )[0];
    const entries = await this.store.query<Entry>(
      `SELECT a.id,a.status,a.created_at,a.requested_at,u.login,u.display_name
      FROM workspace_admissions a JOIN app_users u ON u.id=a.user_id
      WHERE a.workspace_id=$1 AND ${active}
      ORDER BY a.requested_at ASC NULLS LAST,a.created_at,u.login`,
      [id],
    );
    return {
      codeSince: code?.created_at ?? null,
      entries,
      candidates: await this.candidates(this.store, id),
    };
  }
  async code(id: string, input: unknown) {
    const { action } = z
      .strictObject({ action: z.enum(["issue", "rotate", "reveal"]) })
      .parse(input);
    return this.store.transaction(async (store) => {
      await this.admin(store, id, true);
      const current = (
        await store.query<{ code_cipher: string }>(
          "SELECT code_cipher FROM workspace_join_codes WHERE workspace_id=$1",
          [id],
        )
      )[0];
      if (action === "reveal") {
        if (!current)
          throw new DomainError("참여 코드를 먼저 발급하세요.", 409);
        return { code: decryptToken(current.code_cipher) };
      }
      if ((action === "issue") === !!current) throw stale();
      if (
        (
          await store.query(
            "SELECT 1 FROM workspace_invites WHERE workspace_id=$1 AND status='pending' AND expires_at>now() LIMIT 1",
            [id],
          )
        ).length
      )
        throw new DomainError(
          "사용 중인 초대 링크를 먼저 취소하거나 만료 후 발급하세요.",
          409,
        );
      const raw = newCode(),
        code = raw.match(/.{4}/g)!.join("-");
      await store.query(
        `INSERT INTO workspace_join_codes(workspace_id,code_hash,code_cipher,created_by) VALUES($1,$2,$3,$4)
        ON CONFLICT(workspace_id) DO UPDATE SET code_hash=excluded.code_hash,code_cipher=excluded.code_cipher,created_by=excluded.created_by,created_at=now()`,
        [id, tokenHash(raw), encryptToken(code), this.userId],
      );
      return { code };
    });
  }
  async invite(id: string, input: unknown) {
    const selected = new Set(
      z
        .strictObject({ userIds: z.array(z.string().uuid()).min(1).max(100) })
        .parse(input).userIds,
    );
    return this.store.transaction(async (store) => {
      await this.admin(store, id, true);
      if (
        !(
          await store.query(
            "SELECT 1 FROM workspace_join_codes WHERE workspace_id=$1",
            [id],
          )
        ).length
      )
        throw new DomainError("참여 코드를 먼저 발급하세요.", 409);
      const eligible = (await this.candidates(store, id)).filter((p) =>
        selected.has(p.id),
      );
      if (!eligible.length) return { sent: 0, skipped: selected.size };
      const ids = eligible.map((p) => p.id);
      await store.query(
        `UPDATE workspace_admissions SET status='expired' WHERE workspace_id=$1 AND user_id=ANY($2::text[])
        AND status='invited' AND created_at<=now()-interval '7 days'`,
        [id, ids],
      );
      const sent = await store.query(
        `INSERT INTO workspace_admissions(id,workspace_id,user_id,invited_by,status)
        SELECT gen_random_uuid()::text,$1,m.user_id,$2,'invited' FROM workspace_members m
        WHERE m.workspace_id='main' AND m.user_id=ANY($3::text[]) ON CONFLICT DO NOTHING RETURNING id`,
        [id, this.userId, ids],
      );
      return { sent: sent.length, skipped: selected.size - sent.length };
    });
  }
  async byCode(input: unknown) {
    const { code } = z
      .strictObject({ code: z.string().trim().max(24) })
      .parse(input);
    const normalized = code.replace(/[-\s]/g, "").toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{12}$/.test(normalized))
      throw new DomainError("참여 코드 12자리를 확인하세요.");
    const limit = (
      await this.store.query<{ attempts: number }>(
        `INSERT INTO login_attempts(login,attempts) VALUES($1,1)
      ON CONFLICT(login) DO UPDATE SET attempts=CASE WHEN login_attempts.window_at<now()-interval '15 minutes' THEN 1 ELSE login_attempts.attempts+1 END,
      window_at=CASE WHEN login_attempts.window_at<now()-interval '15 minutes' THEN now() ELSE login_attempts.window_at END RETURNING attempts`,
        ["join-code:" + this.userId],
      )
    )[0]!;
    if (limit.attempts > 30)
      throw new DomainError(
        "신청 횟수가 많습니다. 잠시 후 다시 시도하세요.",
        429,
      );
    return this.store.transaction(async (store) => {
      const hash = tokenHash(normalized);
      const w = (
        await store.query<{ id: string; name: string }>(
          `SELECT w.id,w.name FROM workspace_settings w JOIN workspace_join_codes c ON w.id=c.workspace_id
        WHERE c.code_hash=$1 AND w.id<>'main' FOR UPDATE OF w`,
          [hash],
        )
      )[0];
      if (
        !w ||
        !(
          await store.query(
            "SELECT 1 FROM workspace_join_codes WHERE workspace_id=$1 AND code_hash=$2",
            [w.id, hash],
          )
        ).length
      )
        throw new DomainError(
          "사용할 수 없는 참여 코드입니다. 관리자에게 확인하세요.",
          404,
        );
      if (
        (
          await store.query(
            "SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2",
            [w.id, this.userId],
          )
        ).length
      )
        throw new DomainError("이미 참여 중인 워크스페이스입니다.", 409);
      await store.query(
        `INSERT INTO workspace_admissions(id,workspace_id,user_id,status,requested_at)
        VALUES($1,$2,$3,'requested',now())
        ON CONFLICT(workspace_id,user_id) WHERE status IN ('invited','requested')
        DO UPDATE SET status='requested', requested_at=now() WHERE workspace_admissions.status='invited'`,
        [randomUUID(), w.id, this.userId],
      );
      return { name: w.name };
    });
  }
  async awaitingReview() {
    return this.store.query<{ id: string; name: string; count: number }>(
      `SELECT w.id,w.name, count(*)::int AS count FROM workspace_admissions a
       JOIN workspace_settings w ON a.workspace_id=w.id JOIN workspace_members m ON m.workspace_id=w.id
       WHERE a.status='requested' AND m.user_id=$1 AND (w.owner_id=m.user_id OR m.role='admin')
       GROUP BY w.id,w.name ORDER BY w.name`,
      [this.userId],
    );
  }
  async inbox() {
    return this.store.query<Notice>(
      `SELECT a.id,w.id AS workspace_id,w.name,a.status,
        CASE WHEN a.status='invited' THEN a.created_at+interval '7 days' END AS expires_at,m.role
      FROM workspace_admissions a JOIN workspace_settings w ON a.workspace_id=w.id
      LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=a.user_id
      WHERE a.user_id=$1 AND ((m.user_id IS NULL AND ${active})
        OR (a.seen_at IS NULL AND ((a.status='approved' AND m.user_id IS NOT NULL) OR
        (a.status='rejected' AND m.user_id IS NULL AND NOT EXISTS(SELECT 1 FROM workspace_admissions newer
           WHERE newer.workspace_id=a.workspace_id AND newer.user_id=a.user_id AND newer.created_at>a.created_at)))))
      ORDER BY a.created_at DESC`,
      [this.userId],
    );
  }
  async respond(input: unknown) {
    const { id, action } = z
      .strictObject({
        id: z.string().uuid(),
        action: z.enum(["request", "decline", "withdraw", "dismiss"]),
      })
      .parse(input);
    const change = {
      request: "status='requested',requested_at=now()",
      decline: "status='declined',decided_at=now()",
      withdraw: "status='withdrawn',decided_at=now()",
      dismiss: "seen_at=now()",
    }[action];
    const guard =
      action === "dismiss"
        ? "status IN ('approved','rejected') AND seen_at IS NULL"
        : action === "withdraw"
          ? "status='requested'"
          : "status='invited' AND created_at>now()-interval '7 days'";
    const rows = await this.store.query(
      `UPDATE workspace_admissions SET ${change} WHERE id=$1 AND user_id=$2 AND ${guard} RETURNING id`,
      [id, this.userId],
    );
    if (!rows.length) throw stale();
    return { ok: true };
  }
  async review(workspaceId: string, input: unknown) {
    const { id, action, role } = z
      .strictObject({
        id: z.string().uuid(),
        action: z.enum(["approve", "reject", "revoke"]),
        role: z.enum(["member", "viewer"]).default("member"),
      })
      .parse(input);
    return this.store.transaction(async (store) => {
      await this.admin(store, workspaceId, true);
      const decision = {
        approve: "approved",
        reject: "rejected",
        revoke: "revoked",
      }[action];
      const row = (
        await store.query<{ user_id: string }>(
          `UPDATE workspace_admissions SET status=$3,decided_by=$4,decided_at=now()
        WHERE id=$1 AND workspace_id=$2 AND status=$5 AND user_id<>$4 RETURNING user_id`,
          [
            id,
            workspaceId,
            decision,
            this.userId,
            action === "revoke" ? "invited" : "requested",
          ],
        )
      )[0];
      if (!row) throw stale();
      if (action === "approve") {
        const added = await store.query(
          "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING user_id",
          [workspaceId, row.user_id, role],
        );
        if (!added.length)
          throw new DomainError("이미 멤버입니다. 새로고침하세요.", 409);
        await store.query(
          "UPDATE workspace_admissions SET seen_at=now() WHERE workspace_id=$1 AND user_id=$2 AND id<>$3 AND status IN ('approved','rejected') AND seen_at IS NULL",
          [workspaceId, row.user_id, id],
        );
      }
      return { status: decision };
    });
  }
}
