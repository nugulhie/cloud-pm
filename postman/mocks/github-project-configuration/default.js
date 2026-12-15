// GitHub Contents API stand-in. Only synthetic data; unsupported calls fail closed.
const http = require("http");
const sha = "a".repeat(40);
const task = `task: t
completion:
  all:
    - pull_request:
        repository: org/repo
        number: 1
        state: merged
        target_branch: main
`;
const project = `version: 1
workspace: main
project: p
ontology:
  topicId: 11111111-1111-4111-8111-111111111111
tasks:
  - ${task.replaceAll("\n", "\n    ").trimEnd()}
`;
const legacy = `version: 1\nproject: p\nfeature: f\n${task}`;
http
  .createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname;
    const reply = (data, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(data));
    };
    if (request.method !== "GET") return reply({ error: "unsupported" }, 501);
    if (path === "/orgs/org/repos") return reply([{ full_name: "org/repo" }]);
    if (path === "/repos/org/repo/issues") return reply([]);
    if (path === "/repos/org/repo/pulls/1")
      return reply({
        state: "closed",
        merged_at: "2026-12-11T00:00:00Z",
        base: { ref: "main" },
      });
    const match = path.match(
      /^\/repos\/org\/(repo|legacy|duplicate|invalid|denied)(.*)$/,
    );
    if (!match) return reply({ error: "unsupported" }, 501);
    const [, name, suffix] = match;
    if (!suffix) return reply({ default_branch: "main" });
    if (suffix === "/git/ref/heads/main")
      return reply({ object: { type: "commit", sha } });
    if (url.searchParams.get("ref") !== sha)
      return reply({ error: "snapshot required" }, 422);
    if (suffix === "/contents/.cloud-pm/tasks") {
      if (["repo", "invalid", "denied"].includes(name))
        return reply({ message: "Not Found" }, 404);
      return reply([
        { name: "t.yaml", path: ".cloud-pm/tasks/t.yaml", type: "file" },
      ]);
    }
    let content;
    if (suffix === "/contents/.cloud-pm/project.yaml") {
      if (name === "legacy") return reply({ message: "Not Found" }, 404);
      if (name === "denied")
        return reply(
          { message: "Resource not accessible by integration" },
          403,
        );
      content = name === "invalid" ? "version: 2" : project;
    } else if (suffix === "/contents/.cloud-pm/tasks/t.yaml") content = legacy;
    else return reply({ error: "unsupported" }, 501);
    return reply({
      type: "file",
      encoding: "base64",
      size: Buffer.byteLength(content),
      content: Buffer.from(content).toString("base64"),
    });
  })
  .listen(process.env.PORT || 4928);
