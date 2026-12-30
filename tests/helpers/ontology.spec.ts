import { test, expect } from "@playwright/test";
test("프로젝트 연결·생성·이관 후 PRD에 원본을 선택해 변경을 검토하고 권한 회수를 반영한다", async ({
  page,
  request,
}) => {
  const project = "customer-platform",
    mock = "http://127.0.0.1:4937/__mock/state";
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const settings = page.getByRole("dialog", { name: "고객 플랫폼 · 온톨로지" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://**", (r) => r.abort());
  const legacy = await request.post("/api/knowledge", {
    data: {
      data: {
        id: "old",
        name: "기존 취소 정책",
        kind: "policy",
        content: "이전 본문",
      },
    },
  });
  expect(legacy.ok()).toBeTruthy();
  await page.goto("/?view=manage");
  await button("온톨로지 설정").click();
  await expect(settings).toContainText("모든 태스크와 하위 태스크");
  await settings.getByLabel("온톨로지 프로젝트 검색").fill("예약");
  await settings.getByRole("button", { name: "검색", exact: true }).click();
  await expect(settings.locator(".ontology-candidates li")).toHaveCount(1);
  await button("연결").click();
  await expect(settings).toContainText("동기화 완료");
  await expect(settings.locator("pre")).toContainText("topicId: 00000002-");
  await expect(settings.getByText("색인 대기")).toHaveCount(3);
  await button("연결 추가").click();
  await expect(button("연결됨")).toBeDisabled();
  await button("연결").click();
  await expect(settings.locator(".ontology-topics li")).toHaveCount(2);
  await expect(settings).toContainText("중복을 제외한 정책과 용어 3개");
  await expect(settings.locator("pre")).toContainText("topicIds:");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: test.info().outputPath("topics-mobile.png"),
    animations: "disabled",
  });
  expect(
    await settings.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({
    path: test.info().outputPath("topics.png"),
    animations: "disabled",
  });
  await button("별도 서비스 연결 해제").click();
  await expect(settings).toContainText("별도 서비스 연결을 해제");
  await button("해제 확인").click();
  await expect(settings.locator(".ontology-topics li")).toHaveCount(1);
  await expect(settings).toContainText("동기화 완료");
  await button("연결 해제").click();
  await button("취소").click();
  await expect(settings).toContainText("예약 플랫폼");
  await button("연결 해제").click();
  await button("해제 확인").click();
  await button("프로젝트 찾기").click();
  await button("새 온톨로지 프로젝트 만들기").click();
  await button("영역 선택").click();
  await settings.getByLabel("프로젝트 이름", { exact: true }).fill("통합 예약");
  await button("생성 후 연결").click();
  await expect(settings).toContainText("동기화 완료");
  await expect(settings.locator(".ontology-topics")).toContainText("통합 예약");
  await settings.getByRole("button", { name: "닫기" }).click();
  await button("정책 저장소").click();
  await expect(button("＋ 정책 등록")).toHaveCount(0);
  const policy = page.locator(".knowledge-card").filter({
    has: page.getByRole("heading", { name: "취소 기준", exact: true }),
  });
  await expect(policy.getByRole("button", { name: "삭제" })).toHaveCount(0);
  await button("원본 전환").click();
  const map = page.getByRole("dialog", { name: "기존 취소 정책 · 원본 전환" });
  await map.getByLabel("온톨로지 원본").selectOption({ index: 1 });
  await expect(map).toContainText("이전 본문");
  await expect(map).toContainText("24시간 전");
  await button("확인 후 원본 전환").click();
  await expect(map).toHaveCount(0);
  await expect(button("원본 전환")).toHaveCount(0);
  await button("용어집").click();
  await page.getByLabel("용어 검색").fill("booking_deposit");
  await expect(page.locator(".knowledge-card .tag")).toHaveText("미지정");
  await page.getByLabel("용어 상태 필터").selectOption("unset");
  await button("온톨로지 검색").click();
  await expect(
    page.getByText("온톨로지 검색 결과", { exact: false }),
  ).toBeVisible();
  await page.getByLabel("용어 분류 필터").selectOption("온톨로지");
  await button("전체 목록으로").click();
  for (const label of ["용어 검색", "용어 상태 필터", "용어 분류 필터"])
    await expect(page.getByLabel(label)).toHaveValue("");
  await button("PRD 관리").click();
  await button("＋ PRD 작성").click();
  const form = page.getByRole("dialog", { name: "PRD 작성" });
  await form.getByLabel("기능명", { exact: true }).fill("예약 변경");
  await button("정책 선택").click();
  await form.getByRole("checkbox", { name: "취소 수수료" }).check();
  await button("용어 선택").click();
  await form.getByLabel("관련 용어 검색").fill("선결제금");
  await form.getByRole("checkbox", { name: "예약금" }).check();
  await button("PRD 저장").click();
  await expect(form).toHaveCount(0);
  await button("전체 열 보기").click();
  await expect(page.getByText("참조: 예약금", { exact: true })).toBeVisible();
  await button("정책 저장소").click();
  await policy.getByRole("button", { name: "연결·영향 보기" }).click();
  const impact = page.getByRole("dialog");
  await expect(impact).toContainText("예약 변경");
  await expect(impact).toContainText("취소 수수료");
  await impact.getByText("닫기", { exact: true }).click();
  await request.post(mock, { data: { rev: 3 } });
  await button("지금 동기화").click();
  await expect(
    page.getByText("온톨로지에서 최신 문서를 확인했습니다."),
  ).toBeVisible();
  const changes = await (
    await request.get("/api/workflow/changes?project=" + project)
  ).json();
  expect(changes.items).toHaveLength(1);
  expect(changes.items[0].data.targets[0].title).toBe("예약 변경");
  await button("검토·릴리스").click();
  const review = page
    .locator(".workflow-card")
    .filter({ hasText: "취소 기준" });
  await review.getByText("변경 전후 비교").click();
  await expect(review.locator(".workflow-diff")).toContainText("24시간 전");
  await expect(review.locator(".workflow-diff")).toContainText("48시간 전");
  await button("정책 저장소").click();
  for (const width of [320, 390, 412, 720]) {
    await page.setViewportSize({ width, height: 844 });
    const search = button("온톨로지 검색");
    await expect(search).toBeVisible();
    for (const label of [
      "지식 프로젝트",
      "정책 검색",
      "정책 상태 필터",
      "정책 분류 필터",
    ])
      await expect(page.getByLabel(label, { exact: true })).toHaveCSS(
        "font-size",
        "16px",
      );
    const rect = await search.boundingBox();
    expect(rect!.height).toBeLessThanOrEqual(54);
    expect(
      await page.evaluate(() => document.body.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await button("온톨로지 설정").click();
  await expect(settings).toContainText("저장소 YAML");
  expect(
    await settings.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await settings.getByRole("button", { name: "닫기" }).click();
  await request.post(mock, { data: { mode: "denied" } });
  await button("지금 동기화").click();
  await expect(
    page.locator(".knowledge-panel").getByRole("alert"),
  ).toContainText("권한");
  await expect(policy).toHaveCount(0);
  expect(
    await page.evaluate(() => document.body.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});
