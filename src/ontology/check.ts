import { pathToFileURL } from "node:url";
import { DomainError } from "../core/model";
import { configuredOntology } from "./client";
import { uuid } from "./contract";
import { collectSnapshot } from "./snapshot";

// 운영자가 지정한 시험 토픽에서 읽기 계약만 확인한다. 원문·제목·식별자는 출력하지 않는다.
export async function checkOntology(topicId: string | undefined) {
  const id = uuid.safeParse(topicId);
  if (!id.success)
    throw new DomainError(
      "ONTOLOGY_CHECK_TOPIC_ID에 시험할 프로젝트 UUID를 지정하세요.",
    );
  const client = configuredOntology();
  if (!client)
    throw new DomainError(
      "서버의 ONTOLOGY_BASE_URL과 ONTOLOGY_SERVICE_TOKEN 설정을 확인하세요.",
    );
  await client.project(id.data);
  const snapshot = await collectSnapshot(client, id.data);
  let policies = 0,
    terms = 0,
    dependencies = 0;
  for (const doc of snapshot.documents) {
    if (doc.type === "term") terms++;
    else policies++;
    dependencies += doc.dependsOn.length;
  }
  return { policies, terms, dependencies };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const counts = await checkOntology(process.env.ONTOLOGY_CHECK_TOPIC_ID);
    console.log(
      "온톨로지 조회 성공 · 정책 " +
        counts.policies +
        "개 · 용어 " +
        counts.terms +
        "개 · 의존관계 " +
        counts.dependencies +
        "개",
    );
  } catch (error) {
    console.error(
      error instanceof DomainError
        ? error.message
        : "온톨로지 연결 점검에 실패했습니다.",
    );
    process.exitCode = 1;
  }
}
