import { configuredOntology } from "../ontology/client";
import {
  cacheState,
  caches,
  connection,
  linkedTopics,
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
  declaredTopics,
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
  const topicKey = (ids: string[]) => [...ids].sort().join();
  const declared = declarations
    .map((d) => declaredTopics(d.definition))
    .filter((ids) => ids.length);
  const topics = new Set(declared.map(topicKey));
  const status = invalid
    ? "invalid"
    : topics.size > 1
      ? "conflict"
      : declarations.length
        ? "configured"
        : "unconfigured";
  const topicIds = status === "configured" ? (declared[0] ?? []) : [];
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
  const serverTopics = linkedTopics(link?.data);
  const serverIds = serverTopics.map((t) => t.topicId);
  const serverId = serverIds[0];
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
    const declaration = declarations.find(
      (d) => d.source.repository.toLowerCase() === repository,
    );
    const yamlTopicIds = declaration
      ? declaredTopics(declaration.definition)
      : [];
    const problem = source?.errors.some(
      (e) => e.path === projectConfigurationPath,
    );
    return {
      repository,
      yamlTopicId: yamlTopicIds[0] ?? null,
      yamlTopicIds,
      commitSha: source?.commitSha ?? null,
      status: problem
        ? "invalid"
        : !source
          ? "unindexed"
          : !yamlTopicIds.length
            ? "missing"
            : !serverId
              ? "unlinked"
              : topicKey(serverIds) === topicKey(yamlTopicIds)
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
        ontologyTopicId: declaredTopics(d.definition)[0] ?? null,
        ontologyTopicIds: declaredTopics(d.definition),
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
      topics: serverTopics.map((t) => {
        const source = active
          ? cache?.snapshot?.topics.find((s) => s.topicId === t.topicId)
          : undefined;
        const visible = source && !source.missing;
        return {
          topicId: t.topicId,
          title: visible ? (t.title ?? null) : null,
          availability: source?.missing ? "missing" : availability,
          documentCount: visible ? source.documents.length : null,
        };
      }),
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
      ? {
          topicId: serverId,
          topicIds: serverIds,
          source: "server",
          availability,
        }
      : topicIds.length
        ? {
            topicId: topicIds[0]!,
            topicIds,
            source: "ontology",
            availability: "not_checked",
          }
        : null,
  };
}

export async function configurationProject(store: Store, projectId: string) {
  const project = await store.get<Project>("project", projectId);
  if (!project) throw new DomainError("항목이 없거나 접근할 수 없습니다.", 404);
  return project;
}
