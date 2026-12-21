export const leaveManagementPath = "/app/leave";
export const legacyLeaveManagementPaths = ["/leave-management", "/app/planned-leave"] as const;
export const leaveManagementSignInPath = `/sign-in?next=${encodeURIComponent(leaveManagementPath)}`;

export const dutyRequestsPath = "/app/duty-requests";
const dutyRequestsPortalRoot = "/duty-requests";
export const dutyRequestsPortalPattern = dutyRequestsPortalRoot + "/:portalId";

export function dutyRequestsPortalPath(portalId: string) {
  return dutyRequestsPortalRoot + "/" + encodeURIComponent(portalId);
}

/** Duty Requests is a workspace, not a bot and not the public doctor link. */
export function isDutyRequestsPath(pathname: string) {
  const path = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return path === dutyRequestsPath;
}
