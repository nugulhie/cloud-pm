import { z } from "zod";
import { id } from "../core/model";

export const uuid = z.string().uuid().toLowerCase();
const version = z.string().regex(/^[\w.:-]{1,256}$/);
const line = z.string().trim().min(1);
const count = z.number().int().nonnegative();
export const projectQuery = z.strictObject({ project: id });
export const topicsQuery = projectQuery.extend({
  kind: z.enum(["project", "area"]).default("project"),
  q: z.string().trim().max(100).default(""),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const connectionInput = projectQuery.extend({ revision: count });
export const topicLimit = 10;
export const linkInput = connectionInput.extend({ topicId: uuid });
export const unlinkInput = connectionInput.extend({
  topicId: uuid.optional(),
});
export const createInput = connectionInput.extend({
  parentTopicId: uuid,
  title: line.max(200),
  summary: line.max(300),
  bodyMd: z
    .string()
    .min(1)
    .max(200000)
    .refine((v) => !!v.trim())
    .transform((v) => v.replace(/\r\n?/g, "\n")),
});
export const mapInput = projectQuery.extend({
  id,
  revision: count.positive(),
  docId: uuid,
  ifRevision: version,
});
export const searchInput = projectQuery.extend({
  query: line.max(500),
  type: z.enum(["term", "policy"]),
  topK: z.number().int().min(1).max(20).default(10),
  status: z.enum(["draft", "active", "deprecated"]).optional(),
});

export type CreatePayload = Omit<
  z.output<typeof createInput>,
  "project" | "revision"
> & {
  externalTopicKey: string;
  kind: "project";
  requestedBy: { externalUserId: string; displayName: string };
};

const topicFields = {
  topicId: uuid,
  versionId: uuid,
  kind: z.enum(["project", "area"]),
  status: z.enum(["active", "archived"]),
};
export const createdTopic = z.object(topicFields);
export const topic = createdTopic.extend({
  title: z.string().min(1),
  summary: z.string().nullish(),
  parentTopicId: uuid.nullish(),
  canCreateProject: z.boolean().optional(),
});
export const topicDetail = topic.extend({ bodyMd: z.string() });
export const recoveredLink = z.object({
  topicId: uuid,
  externalTopicKey: line,
});
const list = z.object({
  total: count,
  limit: count.positive().max(100),
  offset: count,
});
export const topicPage = list.extend({ items: z.array(topic) });
export const knowledgeRevision = z.object({ topicId: uuid, revision: version });
const envelope = list.extend({ revision: version });
const membership = z.enum(["parent", "about", "both"]);
const identity = {
  docId: uuid,
  versionId: uuid,
  title: z.string().min(1),
  membership,
  documentUpdatedAt: z.iso.datetime({ offset: true }),
};
const common = z.object({
  ...identity,
  documentState: z.literal("active"),
  summary: z.string().nullable(),
});
const policy = common.extend({
  type: z.literal("policy"),
  status: z.enum(["draft", "active", "retired", "deprecated"]),
  frontmatter: z.object({
    owner: z.string().nullish(),
    effective_from: z.string().nullish(),
    effective_to: z.string().nullish(),
  }),
});
const term = common.extend({
  type: z.literal("term"),
  status: z.enum(["draft", "active", "deprecated"]).nullable(),
  summary: z.string().max(12000),
  frontmatter: z.object({
    definition: z.string().max(12000),
    aliases: z.array(z.string().min(1).max(100)).max(20).default([]),
    code_name: z.string().nullish(),
  }),
});
export const documentMeta = z.discriminatedUnion("type", [term, policy]);
export type DocumentMeta = z.infer<typeof documentMeta>;
export const documentPage = envelope.extend({
  items: z.array(z.looseObject({ type: line, docId: uuid })),
});
export const documentDetail = policy.extend({
  bodyMd: z.string(),
  revision: version,
});
export const dependencyPage = envelope.extend({
  coverage: z.literal("project_scope"),
  globalCompleteness: z.literal("unknown"),
  items: z.array(
    z.object({
      kind: z.literal("depends_on"),
      state: z.literal("active"),
      fromDocId: uuid,
      toDocId: uuid,
    }),
  ),
});
export const searchResponse = z.object({
  revision: version,
  results: z
    .array(
      z.object({
        ...identity,
        type: z.enum(["term", "policy"]),
        status: z.string().nullable(),
        sectionPath: z.union([z.string(), z.array(z.string())]).nullable(),
        snippet: z.string().max(500),
        score: z.number(),
        matchKind: z.enum(["exact", "lexical", "semantic"]),
      }),
    )
    .max(20),
});
