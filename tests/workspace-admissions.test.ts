import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db/store";
import { Users } from "../src/users/service";
import { Admissions } from "../src/workspaces/admissions";
import { Workspaces } from "../src/workspaces/service";

test("참여 코드와 개인 알림 모두 관리자 승인 전에는 권한을 주지 않는다", async (t) => {
  const store = new Store();
  const prev = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = "33".repeat(32);
  t.after(async () => {
    await store.close();
    if (prev === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = prev;
  });
  const users = new Users(store);
  const register = (login: string) =>
    users.register({ login, password: "long-test-password" });
  const a = await register("alice"),
    b = await register("bob"),
    c = await register("carol");
  const req = (token: string, w = "main") =>
    new Request("http://localhost/api/auth/workspace", {
      headers: { cookie: "pm_session=" + token, "x-workspace-id": w },
    });
  const w = await users.createWorkspace(req(a.token), { name: "솔닥" });
  const other = await users.createWorkspace(req(a.token), { name: "다른 팀" });
  const owner = req(a.token, w.id);
  const alice = new Admissions(store, a.user.id),
    bob = new Admissions(store, b.user.id),
    carol = new Admissions(store, c.user.id);
  const asBob = new Workspaces(store, b.user.id);
  const link = await users.createInvite(owner, {});
  await assert.rejects(alice.code(w.id, { action: "issue" }), /초대 링크/);
  await users.revokeInvite(owner, { id: link.id });
  const { code } = await alice.code(w.id, { action: "issue" });
  assert.match(code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/);
  assert.equal((await alice.code(w.id, { action: "reveal" })).code, code);
  assert.equal(
    JSON.stringify(await users.workspace(owner)).includes(code),
    false,
  );
  await assert.rejects(users.createInvite(owner, {}), /참여 코드/);
  await assert.rejects(bob.code(w.id, { action: "reveal" }));
  await assert.rejects(bob.panel(w.id));
  await assert.rejects(
    users.admissions(
      new Request("http://localhost", {
        headers: { authorization: "Bearer bad" },
      }),
      "inbox",
    ),
    /브라우저/,
  );
  const list = [b.user.id, b.user.id, a.user.id];
  assert.deepEqual(await alice.invite(w.id, { userIds: list }), {
    sent: 1,
    skipped: 1,
  });
  assert.equal((await alice.invite(w.id, { userIds: list })).sent, 0);
  assert.equal((await carol.inbox()).length, 0);
  const invitation = (await bob.inbox())[0]!;
  assert.equal(invitation.status, "invited");
  const id = invitation.id;
  await assert.rejects(carol.respond({ id, action: "request" }));
  await assert.rejects(alice.review(w.id, { id, action: "approve" }));
  await bob.respond({ id, action: "request" });
  await assert.rejects(asBob.get(w.id));
  await assert.rejects(bob.review(w.id, { id, action: "approve" }));
  await assert.rejects(alice.review(other.id, { id, action: "approve" }));
  await assert.rejects(
    alice.review(w.id, { id, action: "approve", role: "admin" }),
  );
  await alice.review(w.id, { id, action: "approve", role: "viewer" });
  assert.equal((await asBob.get(w.id)).role, "viewer");
  assert.equal((await asBob.get("main")).role, "member");
  assert.equal((await bob.inbox())[0]!.status, "approved");
  await bob.respond({ id, action: "dismiss" });
  assert.equal((await bob.inbox()).length, 0);
  await assert.rejects(alice.review(w.id, { id, action: "approve" }));
  await assert.rejects(bob.byCode({ code }), /이미/);
  await assert.rejects(bob.invite(w.id, { userIds: [c.user.id] }));
  await alice.invite(w.id, { userIds: [c.user.id] });
  const offer = (await carol.inbox())[0]!;
  await carol.byCode({ code: code.toLowerCase().replaceAll("-", " ") });
  await carol.byCode({ code });
  assert.equal((await alice.panel(w.id)).entries.length, 1);
  assert.equal((await carol.inbox())[0]!.id, offer.id);
  await carol.respond({ id: offer.id, action: "withdraw" });
  await assert.rejects(alice.review(w.id, { id: offer.id, action: "approve" }));
  const changed = await alice.code(w.id, { action: "rotate" });
  await assert.rejects(carol.byCode({ code }), /참여 코드/);
  await carol.byCode(changed);
  const request = (await carol.inbox())[0]!;
  await alice.review(w.id, { id: request.id, action: "reject" });
  assert.equal((await carol.inbox())[0]!.status, "rejected");
  await assert.rejects(new Workspaces(store, c.user.id).get(w.id));
  await alice.invite(w.id, { userIds: [c.user.id] });
  const revoke = (await carol.inbox())[0]!;
  await alice.review(w.id, { id: revoke.id, action: "revoke" });
  await assert.rejects(carol.respond({ id: revoke.id, action: "request" }));
  await alice.invite(w.id, { userIds: [c.user.id] });
  const expired = (await carol.inbox())[0]!;
  await store.query(
    "UPDATE workspace_admissions SET created_at=now()-interval '8 days' WHERE id=$1",
    [expired.id],
  );
  await assert.rejects(carol.respond({ id: expired.id, action: "request" }));
  assert.equal((await alice.invite(w.id, { userIds: [c.user.id] })).sent, 1);
  await store.query(
    "UPDATE workspace_settings SET github_org_join=true WHERE id=$1",
    [w.id],
  );
  const saved = process.env.GITHUB_ORG;
  process.env.GITHUB_ORG = "unit";
  try {
    await store.query(
      "UPDATE app_users SET github_id='member-id',github_org='unit',github_org_verified_at=now() WHERE id=$1",
      [c.user.id],
    );
    assert.equal(
      (await users.availableGitHubWorkspaces(req(c.token))).workspaces.some(
        (row) => row.id === w.id,
      ),
      false,
    );
    await assert.rejects(
      users.joinGitHubWorkspace(req(c.token), { id: w.id }),
      /참여 가능한/,
    );
  } finally {
    if (saved === undefined) delete process.env.GITHUB_ORG;
    else process.env.GITHUB_ORG = saved;
  }
});
