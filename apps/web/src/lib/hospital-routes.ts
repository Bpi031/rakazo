export const leaveManagementPath = "/app/leave";
export const legacyLeaveManagementPaths = ["/leave-management", "/app/planned-leave"] as const;
export const leaveManagementSignInPath = `/sign-in?next=${encodeURIComponent(leaveManagementPath)}`;
