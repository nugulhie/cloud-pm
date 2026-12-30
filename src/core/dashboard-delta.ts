import type { GitHubItem, Stored } from "./model";

type Items = Stored<GitHubItem>[];
export interface ItemsState {
  count: number;
  revisions: number;
}
// 화면이 가진 버전과 달라진 부분만 담는다. 둘 다 없으면 변경이 없다는 뜻이다.
export interface DashboardDelta<Core> {
  delta: true;
  core?: Core;
  items?: ItemsState & { rows: Items };
}
const versionPattern = /^([a-f0-9]{64})\.(\d{1,15})\.(\d{1,15})\.(\d{1,17})$/;
export function parseDashboardVersion(value?: string | null) {
  const match = versionPattern.exec(value ?? "");
  return match
    ? {
        core: match[1]!,
        count: Number(match[2]),
        revisions: Number(match[3]),
        // 마지막 변경 시각(마이크로초)
        changedAt: Number(match[4]),
      }
    : null;
}
export function matchesItems(rows: Items, state: ItemsState) {
  return (
    rows.length === state.count &&
    rows.reduce((sum, row) => sum + row.revision, 0) === state.revisions
  );
}
// 병합 결과가 서버 집계와 다르면 null을 반환한다. 호출자는 전체를 다시 받는다.
export function applyDashboardDelta<T extends { items: Items }>(
  previous: T,
  delta: DashboardDelta<Omit<T, "items">>,
): T | null {
  if (!delta.core && !delta.items) return previous;
  let items = previous.items;
  if (delta.items) {
    const merged = new Map(items.map((row) => [row.data.id, row]));
    for (const row of delta.items.rows) merged.set(row.data.id, row);
    // 새 항목도 서버 목록과 같은 ID 순서에 놓는다.
    items = [...merged.values()].sort((a, b) =>
      a.data.id < b.data.id ? -1 : a.data.id > b.data.id ? 1 : 0,
    );
    if (!matchesItems(items, delta.items)) return null;
  }
  return { ...previous, ...delta.core, items };
}
