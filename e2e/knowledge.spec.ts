import { test, expect } from "@playwright/test";
test.beforeEach(async ({ page }) => {
  await page.route("https://fonts.googleapis.com/**", (route) =>
    route.fulfill({ contentType: "text/css", body: "" }),
  );
});
test("정책과 용어집을 작성·편집·검색하고 PRD에서 참조한다", async ({
  page,
  request,
}) => {
  const suffix = Date.now(),
    policyName = `초대 정책 ${suffix}`,
    termName = `초대 ${suffix}`;
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "정책 저장소", exact: true }).click();
  await page.getByRole("button", { name: "＋ 정책 등록" }).click();
  const policy = page.getByRole("dialog", { name: "정책 등록", exact: true });
  await policy.getByLabel("정책명", { exact: true }).fill(policyName);
  await policy.getByLabel("분류", { exact: true }).fill("계정");
  await policy
    .getByLabel("정책 내용", { exact: true })
    .fill("## 초대 규칙\n초대 링크는 **7일**간 유효하다.");
  await policy.getByLabel("상태", { exact: true }).selectOption("active");
  await policy.getByRole("button", { name: "정책 저장" }).click();
  await expect(policy).not.toBeVisible();
  await page.getByRole("textbox", { name: "정책 검색" }).fill(policyName);
  const card = page.locator(".knowledge-card").filter({
    has: page.getByRole("heading", { name: policyName, exact: true }),
  });
  await card.getByText("정책 내용 보기", { exact: true }).click();
  await expect(card.getByRole("heading", { name: "초대 규칙" })).toBeVisible();
  await page.getByRole("button", { name: "용어집", exact: true }).click();
  await page.getByRole("button", { name: "＋ 용어 등록" }).click();
  const term = page.getByRole("dialog", { name: "용어 등록", exact: true });
  await term.getByLabel("용어명", { exact: true }).fill(termName);
  const aliases = term.getByLabel("별칭·약어", { exact: true });
  const values = Array.from({ length: 21 }, (_, i) => `초청${suffix}-${i + 1}`);
  const rejected = await request.post("/api/knowledge", {
    data: {
      data: {
        id: `too-many-${suffix}`,
        kind: "glossary",
        name: termName,
        content: "초대",
        aliases: values,
      },
    },
  });
  expect(rejected.status()).toBe(400);
  expect((await rejected.json()).error).toContain("최대 20개");
  await aliases.fill(values.join(", "));
  await term
    .getByLabel("정의", { exact: true })
    .fill("워크스페이스 참여 권한을 전달하는 절차");
  await term.getByRole("button", { name: "용어 저장" }).click();
  await expect(term.getByRole("alert")).toContainText("최대 20개");
  await expect(aliases).toBeFocused();
  await expect(aliases).toHaveValue(values.join(", "));
  await aliases.fill(values.slice(0, 20).join(", "));
  await term.getByRole("button", { name: "용어 저장" }).click();
  await expect(term).not.toBeVisible();
  await page.getByRole("textbox", { name: "용어 검색" }).fill(values[19]!);
  await expect(
    page.getByRole("heading", { name: termName, exact: true }),
  ).toBeVisible();
  const glossary = page.locator(".knowledge-card").filter({
    has: page.getByRole("heading", { name: termName, exact: true }),
  });
  await glossary.getByRole("button", { name: "편집", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "용어 편집", exact: true });
  await expect(edit.getByLabel("상태", { exact: true })).toHaveValue("draft");
  await expect(edit.getByLabel("별칭·약어", { exact: true })).toHaveValue(
    values.slice(0, 20).join(", "),
  );
  await edit
    .getByLabel("정의", { exact: true })
    .fill("멤버에게 워크스페이스 참여 권한을 전달하는 절차");
  await edit.getByRole("button", { name: "용어 저장" }).click();
  await expect(edit).not.toBeVisible();
  await expect(glossary).toBeVisible();
  await page.getByRole("button", { name: "PRD 관리", exact: true }).click();
  await page.getByRole("button", { name: "＋ PRD 작성" }).click();
  const prd = page.getByRole("dialog", { name: "PRD 작성", exact: true });
  await prd.getByLabel("기능명", { exact: true }).fill(`정책 연결 ${suffix}`);
  const policies = prd.getByRole("group", { name: "관련 정책", exact: true });
  await policies
    .getByRole("button", { name: "정책 선택", exact: true })
    .click();
  await policies
    .getByRole("checkbox", { name: policyName, exact: true })
    .check();
  const terms = prd.getByRole("group", { name: "관련 용어", exact: true });
  await terms.getByRole("button", { name: "용어 선택", exact: true }).click();
  await terms.getByRole("checkbox", { name: termName, exact: true }).check();
  await prd.getByRole("button", { name: "PRD 저장" }).click();
  await expect(prd).not.toBeVisible();
  await page.getByRole("button", { name: "전체 열 보기", exact: true }).click();
  await expect(
    page.getByText(`참조: ${policyName}`, { exact: true }),
  ).toBeVisible();
  const data = await (await request.get("/api/dashboard")).json();
  const policyRow = data.knowledge.find(
    (r: { data: { name: string } }) => r.data.name === policyName,
  );
  const response = await request.post("/api/knowledge/delete", {
    data: { id: policyRow.data.id, revision: policyRow.revision },
  });
  expect(response.status()).toBe(400);
  await page.getByRole("button", { name: "변경 이력", exact: true }).click();
  await page
    .getByRole("combobox", { name: "변경 종류" })
    .selectOption("knowledge");
  await expect(
    page
      .locator(".history-event")
      .getByRole("heading", { name: policyName, exact: true }),
  ).toBeVisible();
});
