import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Service } from "../core/service";
import * as api from "../ontology/contract";
import { manager, staff } from "../ontology/storage";

export function registerOntologyTools(server: McpServer, service: Service) {
  if (!staff(service.actor)) return;
  const run = async (operation: string, input: unknown) => {
    const result = await service.ontology(operation, input);
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(result, null, 2) },
      ],
    };
  };
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  };
  server.registerTool(
    "search_ontology",
    {
      description:
        "프로젝트에 연결된 온톨로지 안에서 정책 또는 용어 검색. 현재 동기화한 버전만 사용한다.",
      inputSchema: api.searchInput,
      annotations: read,
    },
    async (input) => run("search", input),
  );
  if (service.actor.role !== "write") return;
  server.registerTool(
    "list_ontology_topics",
    {
      description:
        "연결 설정 권한이 있는 프로젝트의 활성 프로젝트 또는 영역 후보 조회. 새로 생성하기 전에 기존 토픽을 검색한다.",
      inputSchema: api.topicsQuery,
      annotations: read,
    },
    async (input) => run("topics", input),
  );
  server.registerTool(
    "sync_ontology",
    {
      description:
        "연결된 프로젝트의 정책·용어와 정책 관계를 동기화하고 필요한 변경 검토를 생성한다.",
      inputSchema: api.projectQuery,
    },
    async (input) => run("sync", input),
  );
  server.registerTool(
    "link_ontology_topic",
    {
      description:
        "기존 온톨로지 프로젝트를 연결에 추가한다. 프로젝트마다 10개까지 연결하며 기존 연결은 유지된다. get_project_configuration의 connection.revision 필요. 두 번째부터는 관리자 전용. 연결 후 sync_ontology 실행.",
      inputSchema: api.linkInput,
    },
    async (input) => run("link", input),
  );
  server.registerTool(
    "create_ontology_topic",
    {
      description:
        "활성 영역 아래에 새 온톨로지 프로젝트를 생성하고 연결한다. 중복 생성을 피하기 위해 기존 후보를 먼저 확인한다. 실패하면 recover_ontology_topic으로 복구한다.",
      inputSchema: api.createInput,
    },
    async (input) => run("create", input),
  );
  server.registerTool(
    "recover_ontology_topic",
    {
      description:
        "진행 중인 생성 요청의 키로 기존 UUID를 우선 조회하고 미생성 시 같은 요청을 재시도한다.",
      inputSchema: api.connectionInput,
    },
    async (input) => run("recover", input),
  );
  if (!manager(service.actor)) return;
  server.registerTool(
    "unlink_ontology_topic",
    {
      description:
        "topicId를 지정하면 해당 토픽 하나만, 생략하면 모든 연결과 생성 대기를 해제한다. 일부만 해제했으면 sync_ontology를 실행한다. 온톨로지 원본과 PRD 참조는 보존된다.",
      inputSchema: api.unlinkInput,
    },
    async (input) => run("unlink", input),
  );
  server.registerTool(
    "map_ontology_document",
    {
      description:
        "기존 로컬 문서를 검증된 온톨로지 원본에 연결하고 편집을 잠근다. 기존 문서 id·revision, 대상 docId, connection.knowledgeRevision을 ifRevision에 지정한다.",
      inputSchema: api.mapInput,
    },
    async (input) => run("map", input),
  );
}
