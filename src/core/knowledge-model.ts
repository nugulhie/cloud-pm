import { z } from "zod";
import { id } from "./model";

export const glossaryAliasLimit = 20;
export const glossaryAliasMessage = `용어의 별칭·약어는 합쳐서 최대 ${glossaryAliasLimit}개까지 등록할 수 있습니다.`;
export function validGlossaryAliases(aliases: string[], previous?: string[]) {
  return (
    aliases.length <= glossaryAliasLimit ||
    (aliases.length === previous?.length &&
      aliases.every((alias, index) => alias === previous[index]))
  );
}
export const knowledgeStatus = z.enum(["draft", "active", "deprecated"]);
const aliases = z.array(z.string().trim().min(1).max(100));
const glossaryAliases = aliases.max(glossaryAliasLimit, glossaryAliasMessage);
const policyAliases = aliases.max(30);
// 부분 수정 시 문서 종류와 기존 별칭은 서버가 저장된 문서에서 확인한다.
export const knowledgeFields = z.strictObject({
  id,
  kind: z.enum(["policy", "glossary"]),
  name: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(12000),
  category: z.string().trim().max(100).default(""),
  aliases: policyAliases
    .describe(
      `용어는 최대 ${glossaryAliasLimit}개, 정책은 최대 30개. 기존 별칭 유지 시 생략하고, 모두 지우려면 []를 지정하세요.`,
    )
    .optional(),
  owner: z.string().trim().max(100).default(""),
  remarks: z.string().max(2000).default(""),
  status: knowledgeStatus.optional(),
  dependsOn: z.array(id).max(50).optional(),
});
export const knowledgeWriteInput = z.discriminatedUnion("kind", [
  knowledgeFields.extend({
    kind: z.literal("glossary"),
    aliases: glossaryAliases.optional(),
  }),
  knowledgeFields.extend({
    kind: z.literal("policy"),
    aliases: policyAliases.optional(),
  }),
]);
export const knowledgeInput = knowledgeWriteInput.transform((value) => ({
  ...value,
  status: value.status ?? "draft",
  aliases: value.aliases ?? [],
}));
export type KnowledgeEntry = Omit<z.infer<typeof knowledgeInput>, "status"> & {
  editor: string;
  status: z.infer<typeof knowledgeStatus> | null;
  summary?: string;
  ontology?: {
    project: string;
    docId: string;
    versionId: string;
    sourceStatus: string | null;
    membership: "parent" | "about" | "both";
    codeName?: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    mapped: boolean;
  };
};
export function inKnowledgeProject(entry: KnowledgeEntry, project: string) {
  return !entry.ontology || entry.ontology.project === project;
}
export function knowledgeLabel(status: KnowledgeEntry["status"]) {
  return status === null ? "미지정" : knowledgeStates[status];
}
export const knowledgeStates = {
  draft: "초안",
  active: "사용 중",
  deprecated: "사용 중단",
} as const;
