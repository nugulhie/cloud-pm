import { configuredOntology } from "../ontology/client";
import {
  cacheState,
  caches,
  connection,
  manager,
  staff,
} from "../ontology/storage";
import type { Actor } from "./model";
import type { Store } from "../db/store";
import { DomainError, id, type Project, type Task } from "./model";
import { z } from "zod";
import {
  configurationMatchesTask,
  configurationDuplicates,
  configurationKey,
  projectConfigurationPath,
  type RepositoryConfiguration,
} from "../configuration/project";

export const projectConfigurationQuery = z.strictObject({ project: id });
export const taskConfigurationQuery = z.strictObject({ task: id });

export async function readProjectConfiguration(
  store: Store,
  project: Project,
  actor: Actor,
  task?: Task,
) {
  const indexes =
    await store.list<RepositoryConfiguration>("completion-config");
  const repositories = new Set(
    project.repositories.map((r) => r.toLowerCase()),
  );
  const linked = indexes.filter((row) =>
    repositories.has(row.data.repository.toLowerCase()),
  );
  const declarations = linked.flatMap((row) => {
    const config = row.data.project;
    return config &&
      config.definition.workspace === store.workspaceId &&
      config.definition.project === project.id
      ? [{ ...config, indexedAt: row.updatedAt }]
      : [];
  });
  const invalid = linked.some((row) =>
    row.data.errors.some((e) => e.path === projectConfigurationPath),
  );
  const topics = new Set(
    declarations
      .map((d) => d.definition.ontology?.topicId)
      .filter((v) => v !== undefined),
  );
  const status = invalid
    ? "invalid"
    : topics.size > 1
      ? "conflict"
      : declarations.length
        ? "configured"
        : "unconfigured";
  const topicId = status === "configured" ? [...topics][0] : undefined;
  const all = indexes.flatMap((row) => [
    ...row.data.tasks.map((c) => c.definition),
    ...(row.data.conflicts ?? []),
  ]);
  const duplicates = configurationDuplicates(all, store.workspaceId);
  const completions = task
    ? linked.flatMap((row) =>
        row.data.tasks
          .filter((c) => {
            if (
              !configurationMatchesTask(
                c.definition,
                task,
                store.workspaceId,
              ) ||
              duplicates.has(configurationKey(c.definition))
            )
              return false;
            const completion = c.definition.completion;
            return (
              "all" in completion ? completion.all : completion.any
            ).every((rule) =>
              repositories.has(rule.pull_request.repository.toLowerCase()),
            );
          })
          .map((c) => ({ ...c, indexedAt: row.updatedAt })),
      )
    : [];
  const member = staff(actor);
  const link = member ? await connection(store, project.id) : undefined;
  const serverId = link?.data.topicId;
  const client = member ? configuredOntology() : null;
  const [cache] = serverId ? await caches(store, [project.id]) : [];
  const availability = cacheState(cache, client?.fingerprint);
  const active = availability === "ready";
  const pending = link?.data.pending;
  const canEdit =
    member && actor.role === "write" && actor.workspaceRole !== "viewer";
  const canManage = member && manager(actor);
  const checks = [...repositories].map((repository) => {
    const source = linked.find(
      (r) => r.data.repository.toLowerCase() === repository,
    )?.data;
    const yamlTopicId =
      declarations.find((d) => d.source.repository.toLowerCase() === repository)
        ?.definition.ontology?.topicId ?? null;
    const problem = source?.errors.some(
      (e) => e.path === projectConfigurationPath,
    );
    return {
      repository,
      yamlTopicId,
      commitSha: source?.commitSha ?? null,
      status: problem
        ? "invalid"
        : !source
          ? "unindexed"
          : !yamlTopicId
            ? "missing"
            : !serverId
              ? "unlinked"
              : serverId === yamlTopicId
                ? "match"
                : "mismatch",
    };
  });
  return {
    workspace: store.workspaceId,
    project: project.id,
    ...(task
      ? {
          task: task.id,
          inheritedFrom: project.id,
          completion: completions.length === 1 ? completions[0] : null,
        }
      : {}),
    configuration: {
      status,
      sources: declarations.map((d) => ({
        ...d.source,
        indexedAt: d.indexedAt,
        ontologyTopicId: d.definition.ontology?.topicId ?? null,
      })),
      errors: linked.flatMap((row) =>
        row.data.errors
          .filter((error) => error.path === projectConfigurationPath)
          .map((error) => ({ repository: row.data.repository, ...error })),
      ),
    },
    connection: {
      enabled: !!client,
      revision: link?.revision ?? 0,
      topicId: serverId ?? null,
      title: active ? (link?.data.title ?? null) : null,
      pending: !!pending,
      conflict: !!link?.data.conflict,
      canConfigure:
        canEdit &&
        (!serverId || canManage) &&
        (!pending ||
          canManage ||
          pending.requestedBy.externalUserId === (actor.userId ?? actor.name)),
      canManage,
      canSync: canEdit,
      availability: serverId ? availability : null,
      checkedAt: cache?.checked_at
        ? new Date(cache.checked_at).toISOString()
        : null,
      retryAt: cache?.retry_at ? new Date(cache.retry_at).toISOString() : null,
      knowledgeRevision: active ? (cache?.snapshot?.revision ?? null) : null,
      documentCount: active ? (cache?.snapshot?.documents.length ?? 0) : null,
      repositories: checks,
    },
    ontology: serverId
      ? { topicId: serverId, source: "server", availability }
      : topicId
        ? { topicId, source: "ontology", availability: "not_checked" }
        : null,
  };
}

export async function configurationProject(store: Store, projectId: string) {
  const project = await store.get<Project>("project", projectId);
  if (!project) throw new DomainError("항목이 없거나 접근할 수 없습니다.", 404);
  return project;
}
