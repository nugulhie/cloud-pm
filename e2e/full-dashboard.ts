import type { Route } from "@playwright/test";

// 응답을 고쳐 쓰는 테스트는 변경분이 아닌 전체 현황을 받아야 한다.
export function fullDashboard(route: Route) {
  const headers = { ...route.request().headers() };
  delete headers["x-dashboard-version"];
  return { headers };
}
