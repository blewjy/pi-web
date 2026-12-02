import { createStoredChoice } from "./useStoredChoice";
import type { SidebarListMode } from "@/lib/session-tree";

export const SIDEBAR_LIST_MODE_STORAGE_KEY = "pi-web:sidebar-list-mode";
export const SIDEBAR_LIST_MODE_DEFAULT: SidebarListMode = "projects";

const mode = createStoredChoice<SidebarListMode>(
  SIDEBAR_LIST_MODE_STORAGE_KEY,
  (raw) => (raw === "recent" ? "recent" : SIDEBAR_LIST_MODE_DEFAULT),
  SIDEBAR_LIST_MODE_DEFAULT,
);

export function setSidebarListMode(next: SidebarListMode): void {
  mode.set(next);
}

export function useSidebarListMode(): SidebarListMode {
  return mode.use();
}
