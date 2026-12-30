// Synthetic service contract for Postman, node:test and Playwright. Loopback only.
const http = require("node:http");
const uuid = (n) => String(n).padStart(8, "0") + "-1234-4123-8123-000000000000";
const topicId = uuid(2),
  area = uuid(1);
const updated = "2026-12-15T00:00:00Z";
const initial = () => ({
  rev: 1,
  mode: "",
  creates: [],
  calls: [],
  conflicts: 0,
  etag: 0,
  keys: {},
  hiddenTopics: [],
});
let memory = initial();
const topic = (id, title, kind = "project") => ({
  topicId: id,
  title,
  versionId: uuid(60),
  kind,
  status: "active",
  bodyMd: "# 프로젝트 안내",
  summary: "예약과 취소",
  parentTopicId: kind === "project" ? area : null,
  canCreateProject: kind === "area",
  documentUpdatedAt: updated,
});
function documents(state, project) {
  const common = {
    documentUpdatedAt: updated,
    versionCreatedAt: updated,
    documentState: "active",
    membership: "parent",
  };
  const definition =
    state.rev >= 4
      ? "예약 확정 시 미리 받고 방문 결제액에서 차감하는 금액"
      : "예약 확정을 위해 미리 받는 금액";
  const term = {
    ...common,
    type: "term",
    docId: uuid(3),
    title: "예약금",
    versionId: uuid(30),
    status: state.rev >= 4 ? "active" : null,
    frontmatter: {
      aliases: [state.rev >= 2 ? "사전 결제" : "선결제금"],
      code_name: "booking_deposit",
      definition,
    },
    summary: definition,
  };
  const policy = {
    ...common,
    type: "policy",
    docId: uuid(4),
    title: "취소 기준",
    versionId: uuid(state.rev >= 3 ? 41 : 40),
    summary: "수수료 없이 예약을 취소할 수 있는 기한",
    status: "active",
    frontmatter: { owner: "운영팀", effective_from: "2026-12-15" },
  };
  const fee = {
    ...policy,
    docId: uuid(5),
    title: "취소 수수료",
    summary: "무료 취소 기한이 지난 뒤 일부 예약금을 수수료로 차감하는 기준",
    versionId: uuid(50),
    status: "draft",
  };
  if (state.mode === "long")
    term.summary = term.frontmatter.definition = "한".repeat(12000);
  if (state.mode === "incorrect") term.frontmatter.definition = "";
  if (state.mode === "retired") policy.status = "retired";
  if (state.mode === "hidden" || project === uuid(8)) return [term, fee];
  return [term, policy, fee];
}
async function handler(req, res) {
  const url = new URL(req.url, "http://127.0.0.1"),
    q = url.searchParams;
  const post = req.method === "POST";
  const reply = (status, data, headers = {}) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-cache",
      "X-Request-Id": "synthetic-test",
      ...headers,
    });
    res.end(JSON.stringify(data));
  };
  let body = req.body;
  if (!body && post) {
    let value = "";
    for await (const chunk of req) value += chunk;
    body = value ? JSON.parse(value) : {};
  }
  if (typeof body === "string") body = JSON.parse(body);
  const state =
    typeof pm === "undefined" ? memory : (pm.state.ontology ??= initial());
  if (url.pathname === "/__mock/reset" && post) {
    Object.assign(state, initial());
    return reply(200, { ok: true });
  }
  if (url.pathname === "/__mock/state") {
    if (post) Object.assign(state, body);
    return reply(200, state);
  }
  const fail = (status, code) =>
    reply(status, { code, error: "synthetic-private-error" });
  if (!url.pathname.startsWith("/api/service/v1/")) return fail(501, "PATH");
  const path = url.pathname.slice("/api/service/v1".length);
  if (
    !["Bearer synthetic-ontology", "Bearer synthetic-rotated"].includes(
      req.headers.authorization,
    )
  )
    return fail(401, "SERVICE_TOKEN_INVALID");
  state.calls.push([req.method, path, q.get("ifRevision")]);
  if (state.mode === "denied") return fail(403, "SERVICE_SCOPE_REQUIRED");
  if (state.mode === "expired") return fail(401, "SERVICE_TOKEN_INVALID");
  if (state.mode === "missing") return fail(404, "SERVICE_RESOURCE_NOT_FOUND");
  if (state.mode === "limited")
    return reply(429, { code: "RATE_LIMITED" }, { "Retry-After": "15" });
  if (state.mode === "offline") return fail(503, "SERVICE_UNAVAILABLE");
  const revision = "kr_" + state.rev;
  const projects = [
    topic(topicId, "예약 플랫폼"),
    topic(uuid(8), "별도 서비스"),
    ...Object.values(state.keys),
  ];
  const page = (items, extras = {}) => {
    const limit = Math.min(2, Number(q.get("limit")) || 50),
      offset = Number(q.get("offset") ?? 0);
    return reply(200, {
      total: items.length,
      offset,
      limit,
      items: items.slice(offset, offset + limit),
      ...extras,
    });
  };
  if (path === "/topics" && !post) {
    const items =
      q.get("kind") === "area"
        ? [topic(area, "진료 서비스", "area")]
        : projects;
    return page(items.filter((p) => p.title.includes(q.get("q") ?? "")));
  }
  if (path === "/topics" && post) {
    state.creates.push(body);
    if (
      !body.externalTopicKey ||
      !body.requestedBy.externalUserId ||
      body.kind !== "project" ||
      body.parentTopicId !== area
    )
      return fail(422, "SERVICE_INPUT_INVALID");
    if (state.mode === "conflict") return fail(409, "SERVICE_LINK_CONFLICT");
    if (state.mode === "readOnly") return fail(403, "SERVICE_SCOPE_REQUIRED");
    const exists = state.keys[body.externalTopicKey];
    const created = topic(uuid(70 + state.creates.length), body.title);
    state.keys[body.externalTopicKey] = exists ?? created;
    if (state.mode === "lost" || state.mode === "lostOnce")
      return fail(503, "SERVICE_UNAVAILABLE");
    return reply(exists ? 200 : 201, exists ?? created);
  }
  if (path.startsWith("/topic-links/") && !post) {
    if (state.mode === "lost") return fail(503, "SERVICE_UNAVAILABLE");
    const externalTopicKey = path.split("/").at(-1),
      record = state.keys[externalTopicKey];
    if (!record) return fail(404, "SERVICE_RESOURCE_NOT_FOUND");
    return reply(200, { externalTopicKey, topicId: record.topicId });
  }
  const project = path.startsWith("/topics/")
    ? path.split("/")[2]
    : (q.get("topicId") ?? body?.topicId);
  const current = projects.find((t) => t.topicId === project);
  if (!current) return fail(404, "SERVICE_RESOURCE_NOT_FOUND");
  if (state.hiddenTopics?.includes(project))
    return fail(404, "SERVICE_RESOURCE_NOT_FOUND");
  const docs = documents(state, project);
  if (path === "/topics/" + project && !post) return reply(200, current);
  if (path.endsWith("/knowledge-revision") && !post) {
    const etag = '"' + revision + '"';
    if (req.headers["if-none-match"] === etag) {
      state.etag++;
      return reply(304, undefined, { ETag: etag });
    }
    return reply(
      200,
      { revision, topicId: project, checkedAt: updated },
      { ETag: etag },
    );
  }
  if ((post ? body.ifRevision : q.get("ifRevision")) !== revision)
    return fail(409, "KNOWLEDGE_REVISION_CHANGED");
  if (path.endsWith("/documents") && !post) {
    if (state.mode === "slow")
      await new Promise((resolve) => setTimeout(resolve, 180));
    if (state.conflicts > 0 && q.get("offset") === "2") {
      state.rev++;
      state.conflicts--;
      return fail(409, "KNOWLEDGE_REVISION_CHANGED");
    }
    if (state.mode === "partial" && q.get("offset") === "2")
      return page([], { revision });
    return page(docs, { revision });
  }
  if (path.startsWith("/documents/") && !post) {
    if (state.mode === "pauseOnce") {
      state.mode = "";
      return reply(429, { code: "RATE_LIMITED" }, { "Retry-After": "0" });
    }
    const doc = docs.find((d) => d.docId === path.split("/")[2]);
    if (!doc) return fail(404, "SERVICE_RESOURCE_NOT_FOUND");
    return reply(200, {
      ...doc,
      bodyMd:
        doc.type === "term"
          ? ""
          : doc.docId === uuid(5)
            ? "무료 취소 기한이 지나면 예약금의 **10%**를 수수료로 차감하고 나머지를 환불한다."
            : "예약 시각 **" +
              (doc.versionId === uuid(41) ? "48시간" : "24시간") +
              " 전**까지 취소하면 예약금을 전액 환불한다.",
      versionKind: "published",
      revision,
    });
  }
  if (path.endsWith("/dependencies") && !post) {
    const edge = {
      kind: "depends_on",
      state: "active",
      fromDocId: uuid(5),
      toDocId: uuid(4),
      relationId: uuid(11),
    };
    const edges =
      docs.length === 3 && state.mode !== "noDependency" ? [edge] : [];
    if (state.mode === "cycle")
      edges.push({ ...edge, fromDocId: uuid(4), toDocId: uuid(5) });
    if (state.mode === "lateChange") {
      state.rev++;
      state.mode = "";
    }
    return page(edges, {
      coverage: "project_scope",
      globalCompleteness: "unknown",
      revision,
    });
  }
  if (path === "/search" && post) {
    if (state.mode === "searchDown") return fail(503, "SERVICE_UNAVAILABLE");
    const results = docs
      .filter(
        (d) =>
          d.type === body.type &&
          (!body.termStatus || body.termStatus === d.status) &&
          (!body.policyStatus || body.policyStatus === d.status) &&
          JSON.stringify(d).includes(body.query),
      )
      .slice(0, body.topK)
      .map((d) => ({
        ...d,
        sectionPath: [],
        snippet: d.summary.slice(0, 500),
        score: 1,
        matchKind: "exact",
      }));
    if (state.mode === "foreign" && results[0]) results[0].docId = uuid(999);
    return reply(200, { revision, results });
  }
  return fail(501, "METHOD");
}
if (typeof pm !== "undefined" || require.main === module) {
  http
    .createServer(handler)
    .listen(Number(process.env.PORT ?? 4931), "127.0.0.1");
} else module.exports = () => http.createServer(handler);
