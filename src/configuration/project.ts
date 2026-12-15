import { z } from "zod";
import { id } from "../core/model";
import {
  parseYaml,
  taskSchema,
  type TaskDefinition,
} from "../completion/index";

export const projectConfigurationPath = ".cloud-pm/project.yaml";
export const projectConfigurationSchema = z.strictObject({
  version: z.literal(1),
  workspace: id,
  project: id,
  ontology: z
    .strictObject({ topicId: z.string().uuid().toLowerCase() })
    .optional(),
  tasks: z
    .array(
      taskSchema
        .omit({ version: true, workspace: true, project: true })
        .extend({ task: id, feature: id.optional() }),
    )
    .max(500)
    .default([]),
});
export type ProjectConfiguration = z.infer<typeof projectConfigurationSchema>;
export interface ConfigurationSource {
  repository: string;
  branch: string;
  commitSha: string;
  path: string;
}
export interface RepositoryConfiguration {
  formatVersion?: 2;
  repository: string;
  branch: string;
  commitSha: string;
  project?: {
    definition: ProjectConfiguration;
    source: ConfigurationSource;
  };
  tasks: { definition: TaskDefinition; source: ConfigurationSource }[];
  conflicts?: ConfigurationIdentity[];
  errors: { path: string; message: string }[];
}
export function parseProjectYaml(source: string): ProjectConfiguration {
  return projectConfigurationSchema.parse(parseYaml(source));
}

export function configurationMatchesTask(
  definition: TaskDefinition,
  task: { id: string; project: string; feature: string },
  workspace: string,
) {
  return (
    definition.task === task.id &&
    definition.project === task.project &&
    (!definition.workspace || definition.workspace === workspace) &&
    (definition.feature === undefined || definition.feature === task.feature)
  );
}

// 레거시 workspace 생략 파일은 해당 범위의 명시적 파일과도 충돌한다.
type ConfigurationIdentity = Pick<
  TaskDefinition,
  "workspace" | "project" | "task"
>;
export const configurationKey = (definition: ConfigurationIdentity) =>
  JSON.stringify([definition.project, definition.task]);

export function configurationDuplicates(
  all: ConfigurationIdentity[],
  workspace: string,
) {
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const definition of all) {
    if (definition.workspace && definition.workspace !== workspace) continue;
    const key = configurationKey(definition);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return duplicates;
}
