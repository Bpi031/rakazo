import type { ComponentType, ReactNode, Ref } from "react";
import { useSidebarScroll } from "./sidebar/use-sidebar-scroll";
import { useSpaceEpoch } from "./space-switch";

export type RosterShellProps = { sidebarScrollRef: Ref<HTMLDivElement>; workspace?: ReactNode };

export function withRosterShell(SpaceShell: ComponentType<RosterShellProps>) {
  return function ShellPage({ workspace }: Pick<RosterShellProps, "workspace">) {
    // Reset the Space's shell while keeping the scroll position of the shared roster.
    const spaceEpoch = useSpaceEpoch();
    const sidebarScrollRef = useSidebarScroll();
    return (
      <SpaceShell key={spaceEpoch} workspace={workspace} sidebarScrollRef={sidebarScrollRef} />
    );
  };
}
