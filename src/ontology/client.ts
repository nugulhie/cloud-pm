import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { DomainError } from "../core/model";
import { demoMode } from "../core/auth";
import * as api from "./contract";

export class OntologyError extends DomainError {
  constructor(
    public code:
      | "denied"
      | "missing"
      | "changed"
      | "conflict"
      | "invalid"
      | "limited"
      | "unavailable"
      | "malformed",
    message: string,
    status: number,
    public retryAt?: number,
  ) {
    super(message, status);
  }
}
export function malformed(): never {
  throw new OntologyError(
    "malformed",
    "온톨로지 응답이 계약과 다릅니다. 연결 설정과 응답 형식을 확인하세요.",
    502,
  );
}
export function changed(): never {
  throw new OntologyError(
    "changed",
    "수집 중 원본이 변경되었습니다. 다음 동기화에서 다시 확인합니다.",
    409,
  );
}
async function failure(response: Response, creating: boolean): Promise<never> {
  const status = response.status;
  if (status === 401 || status === 403)
    throw new OntologyError(
      "denied",
      "온톨로지 서비스 인증 또는 권한을 확인하세요.",
      403,
    );
  if (status === 404)
    throw new OntologyError(
      "missing",
      "온톨로지에서 요청한 자료에 접근할 수 없습니다.",
      404,
    );
  if (status === 409) {
    const data = await response.json().catch(() => null);
    if (!creating || data?.code === "KNOWLEDGE_REVISION_CHANGED") changed();
    throw new OntologyError(
      "conflict",
      "저장된 생성 키가 다른 요청에 사용되었습니다. 기존 연결을 확인하세요.",
      409,
    );
  }
  if (status === 422)
    throw new OntologyError("invalid", "온톨로지 입력값을 확인하세요.", 422);
  if (status === 429) {
    const value = response.headers.get("Retry-After") ?? "60";
    const time = /^\d+$/.test(value)
      ? Date.now() + Number(value) * 1000
      : Date.parse(value);
    const retryAt =
      (Number.isFinite(time) && time < 8e15
        ? Math.max(time, Date.now())
        : Date.now() + 60000) + Math.ceil(Math.random() * 1000);
    throw new OntologyError(
      "limited",
      "온톨로지 호출 한도에 도달했습니다. 잠시 후 다시 시도하세요.",
      429,
      retryAt,
    );
  }
  throw unavailable();
}
function unavailable() {
  return new OntologyError(
    "unavailable",
    "온톨로지에 연결할 수 없습니다. 잠시 후 다시 시도하세요.",
    503,
  );
}

// 서버에서 지정한 단일 API 원점만 사용한다. 데모에서는 실제 자격으로 호출하지 않는다.
export function configuredOntology() {
  const base = process.env.ONTOLOGY_BASE_URL?.trim();
  const token = process.env.ONTOLOGY_SERVICE_TOKEN?.trim();
  if (!base || !token || /\s/.test(token)) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  const local =
    process.env.NODE_ENV !== "production" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    (demoMode() && !local) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    return null;
  return new OntologyClient(url.href.replace(/\/+$/, ""), token);
}

export class OntologyClient {
  readonly fingerprint: string;
  #token: string;
  constructor(
    private base: string,
    token: string,
  ) {
    this.#token = token;
    this.fingerprint = createHash("sha256")
      .update(base + "\n" + token)
      .digest("hex");
  }

  private onThrottle?: (error: OntologyError) => Promise<void>;
  // 작업자만 현재 수집 위치에서 짧은 한도 대기를 이어간다. 수동 요청은 즉시 남은 시간을 알려 준다.
  forWorker(onThrottle: (error: OntologyError) => Promise<void>) {
    const worker = new OntologyClient(this.base, this.#token);
    worker.onThrottle = onThrottle;
    return worker;
  }
  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    options: {
      query?: Record<string, string | number>;
      body?: unknown;
      cachedRevision?: { topicId: string; revision: string };
    } = {},
    attempt = 0,
  ): Promise<T> {
    const url = new URL(this.base + "/api/service/v1" + path);
    for (const [k, v] of Object.entries(options.query ?? {}))
      url.searchParams.set(k, String(v));
    try {
      const response = await fetch(url, {
        method: options.body ? "POST" : "GET",
        headers: {
          Authorization: "Bearer " + this.#token,
          Accept: "application/json",
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...(options.cachedRevision
            ? { "If-None-Match": '"' + options.cachedRevision.revision + '"' }
            : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 304 && options.cachedRevision)
        return schema.parse(options.cachedRevision);
      if (!response.ok)
        return await failure(response, path === "/topics" && !!options.body);
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) malformed();
      return parsed.data;
    } catch (error) {
      if (error instanceof OntologyError) {
        if (
          this.onThrottle &&
          error.code === "limited" &&
          error.retryAt &&
          attempt < 2 &&
          error.retryAt - Date.now() <= 65000
        ) {
          await this.onThrottle(error);
          await delay(Math.max(1, error.retryAt - Date.now()));
          return this.request(path, schema, options, attempt + 1);
        }
        throw error;
      }
      if (error instanceof SyntaxError) malformed();
      throw unavailable();
    }
  }
  async topics(input: z.output<typeof api.topicsQuery>) {
    const { kind, q, limit, offset } = input;
    const page = await this.request("/topics", api.topicPage, {
      query: { kind, status: "active", limit, offset, ...(q ? { q } : {}) },
    });
    if (
      page.offset !== offset ||
      page.items.some((t) => t.kind !== kind || t.status !== "active")
    )
      malformed();
    return page;
  }
  async project(topicId: string) {
    const result = await this.request("/topics/" + topicId, api.topicDetail);
    if (
      result.topicId !== topicId ||
      result.kind !== "project" ||
      result.status !== "active"
    )
      throw new OntologyError(
        "invalid",
        "활성 상태의 온톨로지 프로젝트를 선택하세요.",
        422,
      );
    return result;
  }
  async create(payload: api.CreatePayload) {
    const result = await this.request("/topics", api.createdTopic, {
      body: payload,
    });
    if (result.kind !== "project") malformed();
    return result.topicId;
  }
  async recover(key: string) {
    const result = await this.request(
      "/topic-links/" + encodeURIComponent(key),
      api.recoveredLink,
    );
    if (result.externalTopicKey !== key) malformed();
    return result.topicId;
  }
  async revision(topicId: string, etag?: string) {
    const result = await this.request(
      "/topics/" + topicId + "/knowledge-revision",
      api.knowledgeRevision,
      { cachedRevision: etag ? { topicId, revision: etag } : undefined },
    );
    if (result.topicId !== topicId) malformed();
    return result.revision;
  }
  documents(topicId: string, ifRevision: string, offset: number) {
    return this.request("/topics/" + topicId + "/documents", api.documentPage, {
      query: { limit: 100, offset, ifRevision },
    });
  }
  dependencies(topicId: string, ifRevision: string, offset: number) {
    return this.request(
      "/topics/" + topicId + "/dependencies",
      api.dependencyPage,
      { query: { limit: 100, offset, ifRevision } },
    );
  }
  async policy(topicId: string, doc: api.DocumentMeta, ifRevision: string) {
    const result = await this.request(
      "/documents/" + doc.docId,
      api.documentDetail,
      { query: { topicId, ifRevision } },
    );
    if (result.revision !== ifRevision) changed();
    if (
      result.docId !== doc.docId ||
      result.versionId !== doc.versionId ||
      result.status !== doc.status ||
      result.title !== doc.title
    )
      malformed();
    return result.bodyMd;
  }
  async search(
    topicId: string,
    ifRevision: string,
    input: z.output<typeof api.searchInput>,
  ) {
    const { type, status, query, topK } = input;
    const filter = !status
      ? {}
      : type === "term"
        ? { termStatus: status }
        : { policyStatus: status === "deprecated" ? "retired" : status };
    const result = await this.request("/search", api.searchResponse, {
      body: { topicId, query, topK, type, ifRevision, ...filter },
    });
    if (result.revision !== ifRevision) changed();
    if (
      result.results.length > topK ||
      result.results.some((d) => d.type !== type)
    )
      malformed();
    return result;
  }
}
