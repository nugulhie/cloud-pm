// Run only through the Postman proxy against synthetic GitHub records.
import assert from "node:assert/strict";
import { GitHubClient, GitHubError } from "../src/github/client";
import { Service } from "../src/core/service";
import { Store } from "../src/db/store";
import type { Task } from "../src/core/model";

assert.ok(process.env.HTTPS_PROXY, "Simulation proxy required");
process.env.GITHUB_ORG = "org";
delete process.env.DEMO_MODE;
const store = new Store();
const github = new GitHubClient();
const service = new Service(
  store,
  { name: "simulation", role: "write" },
  github,
);
try {
  await service.saveProject({
    id: "p",
    name: "테스트 프로젝트",
    goal: "",
    repositories: ["org/repo"],
  });
  for (const id of ["t", "plain"])
    await service.saveTask({
      id,
      project: "p",
      title: id,
      status: "in_progress",
    });
  const sync = await service.sync({ repositories: ["org/repo"] });
  assert.deepEqual(sync.errors, []);
  assert.equal((await store.get<Task>("task", "t"))?.data.status, "done");
  assert.equal(
    (await store.get<Task>("task", "plain"))?.data.status,
    "in_progress",
  );
  const context = await service.getTaskConfiguration({ task: "plain" });
  assert.equal(context.configuration.status, "configured");
  assert.equal(
    context.ontology?.topicId,
    "11111111-1111-4111-8111-111111111111",
  );
  assert.equal(context.ontology?.availability, "not_checked");
  assert.equal(context.completion, null);
  const legacy = await github.loadTasks("org/legacy");
  assert.equal(legacy.tasks.length, 1);
  assert.equal(legacy.tasks[0]?.definition.feature, "f");
  assert.deepEqual(legacy.errors, []);
  const duplicates = await github.loadTasks("org/duplicate");
  assert.equal(duplicates.tasks.length, 0);
  assert.equal(duplicates.errors.length, 2);
  const invalid = await github.loadTasks("org/invalid");
  assert.equal(invalid.project, undefined);
  assert.equal(invalid.errors.length, 1);
  await assert.rejects(github.loadTasks("org/denied"), GitHubError);
  console.log(
    "Project YAML HTTP simulation passed: inheritance, completion, legacy, duplicate, invalid and denied configurations",
  );
} finally {
  await store.close();
}
