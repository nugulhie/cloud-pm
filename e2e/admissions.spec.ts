import { test, expect, type Page } from "@playwright/test";
test.skip(!process.env.PLANNING_E2E, "격리된 인증 환경에서 실행합니다.");
test("워크스페이스 개인 초대와 코드 신청을 관리자가 승인한다", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const create = async (login: string) => {
    const context = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const registration = await context.request.post("/api/auth/register", {
      data: {
        login,
        displayName: "참여자 " + login,
        password: "local-join-browser-password",
      },
    });
    expect(registration.ok()).toBeTruthy();
    return context.newPage();
  };
  async function snap(view: Page, name: string) {
    await view.screenshot({
      path: testInfo.outputPath(name + ".png"),
      animations: "disabled",
    });
    expect(
      await view.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBeTruthy();
  }
  const guest = await create("guest-a"),
    codeGuest = await create("guest-b");
  try {
    const created = await page.request.post("/api/auth/workspaces", {
      data: { name: "솔닥 초대 테스트" },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = await created.json();
    expect(
      (
        await page.request.post("/api/auth/workspaces/switch", { data: { id } })
      ).ok(),
    ).toBeTruthy();
    await page.goto("/");
    await page
      .getByRole("button", { name: "개인 프로필 및 토큰 설정" })
      .click();
    const dialog = page.getByRole("dialog", { name: "프로필 및 토큰 설정" });
    await dialog
      .getByRole("tab", { name: "워크스페이스", exact: true })
      .click();
    await dialog.getByRole("button", { name: "초대·참여 코드" }).click();
    await dialog.getByRole("button", { name: "참여 코드 발급" }).click();
    const code = await dialog.locator(".people-code code").innerText();
    await dialog
      .getByRole("searchbox", { name: "초대할 멤버 검색" })
      .fill("guest-a");
    await dialog.getByRole("checkbox", { name: /검색 결과 전체/ }).check();
    await snap(page, "admin-invite");
    await dialog.getByRole("button", { name: "1명 초대", exact: true }).click();
    await expect(dialog.getByText("1명에게 초대를 보냈습니다.")).toBeVisible();
    await page.keyboard.press("Escape");
    await guest.goto("/");
    const bell = (p: Page) => p.getByRole("button", { name: /알림함, 미읽음/ });
    await bell(guest).click();
    const inbox = guest.getByRole("dialog", { name: "개인 알림함" });
    await expect(inbox.getByText("솔닥 초대 테스트")).toBeVisible();
    await snap(guest, "guest-inbox");
    await inbox.getByRole("button", { name: "참여 신청", exact: true }).click();
    await expect(inbox.getByText("관리자 승인 대기 중")).toBeVisible();
    expect(
      (
        await guest.request.post("/api/auth/workspaces/switch", {
          data: { id },
        })
      ).status(),
    ).toBe(403);
    await codeGuest.setViewportSize({ width: 1280, height: 850 });
    await codeGuest.goto("/");
    await codeGuest
      .getByRole("button", { name: "워크스페이스 선택 및 생성" })
      .first()
      .click();
    const picker = codeGuest.getByRole("dialog", {
      name: "워크스페이스 선택 및 생성",
    });
    await picker.getByLabel("참여 코드").fill(code);
    await picker
      .getByRole("button", { name: "참여 신청", exact: true })
      .click();
    await expect(picker.getByText(/참여 신청을 보냈습니다/)).toBeVisible();
    await bell(page).click();
    await page.getByRole("button", { name: "참여 신청 관리" }).click();
    const rows = dialog.locator("form.people-row");
    await expect(rows).toHaveCount(2);
    expect((await rows.first().boundingBox())!.height).toBeLessThan(100);
    await snap(page, "admin-review");
    await dialog.getByLabel("@guest-a 승인 역할").selectOption("viewer");
    await rows
      .filter({ hasText: "guest-a" })
      .getByRole("button", { name: "승인", exact: true })
      .click();
    await expect(rows).toHaveCount(1);
    await rows.getByRole("button", { name: "거절" }).click();
    await expect(rows).toHaveCount(0);
    await dialog.getByRole("button", { name: /^멤버\s*2/ }).click();
    await dialog.getByRole("searchbox", { name: "멤버 검색" }).fill("guest-a");
    await dialog.getByLabel("역할 필터").selectOption("viewer");
    await expect(dialog.locator(".member-list li")).toHaveCount(1);
    await snap(page, "admin-filter");
    await page.setViewportSize({ width: 390, height: 844 });
    await snap(page, "admin-mobile");
    await inbox.getByRole("button", { name: "알림 새로고침" }).click();
    await inbox.getByRole("button", { name: "워크스페이스 열기" }).click();
    await expect
      .poll(
        async () =>
          (await (await guest.request.get("/api/auth/workspaces")).json())
            .currentId,
      )
      .toBe(id);
    expect(
      (
        await codeGuest.request.post("/api/auth/workspaces/switch", {
          data: { id },
        })
      ).status(),
    ).toBe(403);
  } finally {
    // 같은 계정을 쓰는 다음 테스트가 기본 워크스페이스에서 시작하게 한다.
    await page.request.post("/api/auth/workspaces/switch", {
      data: { id: "main" },
    });
    await guest.context().close();
    await codeGuest.context().close();
  }
});
