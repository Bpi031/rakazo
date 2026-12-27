import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { installedRosterHosts } from "./installed-roster-hosts.js";
import type {
  QualifiedRosterDraftPreparation,
  QualifiedRosterDraftVerifier,
  RosterDraftReview,
} from "./roster-delivery.js";
import type { NativeRosterDraftProfile } from "./roster-native-draft.js";
import { nativeRosterDraftPreparation, nativeRosterDraftVerifier } from "./roster-native-draft.js";
import type { QualifiedRosterHost } from "./roster-native-launcher.js";
import { nativeRosterLauncher } from "./roster-native-launcher.js";

type Owner = Pick<RosterDraftReview, "spaceId" | "userId" | "botId">;
type ComputerOwner = Owner & Pick<RosterDraftReview, "computerId">;

export type InstalledRosterHost = {
  owner: Owner;
  host: QualifiedRosterHost;
  admission: "enabled" | "drain";
  draftProfiles: readonly NativeRosterDraftProfile[];
  /** Optional installed provider renderer; otherwise use the exact native profile. */
  prepareDraft?: QualifiedRosterDraftPreparation;
};

const installedHosts = new WeakMap<SandboxProvider, readonly InstalledRosterHost[]>();

// Only trusted provider composition calls this after qualifying its isolated execution lane.
// Neither generic sandbox.execute nor an environment flag supplies that authority.
export function registerQualifiedRosterHosts(
  sandbox: SandboxProvider,
  hosts: readonly InstalledRosterHost[],
) {
  if (installedHosts.has(sandbox)) throw new Error("Roster hosts were already installed.");
  installedHosts.set(
    sandbox,
    hosts.map(({ host, owner, draftProfiles, ...capabilities }) => ({
      host: Object.freeze({
        computerId: host.computerId,
        launcherSha256: host.launcherSha256,
        engineSha256: host.engineSha256,
        executeOwned: host.executeOwned.bind(host),
      }),
      owner: Object.freeze({ ...owner }),
      draftProfiles: structuredClone(draftProfiles),
      ...capabilities,
    })),
  );
}

/** Shared API and worker composition. Do not override provider-installed capabilities. */
export function installRosterHosts(sandbox: SandboxProvider, load = installedRosterHosts) {
  if (installedHosts.has(sandbox)) return;
  const hosts = load();
  if (hosts.length) registerQualifiedRosterHosts(sandbox, hosts);
}

export function getOwnedRosterRuntime(
  prisma: PrismaClient,
  sandbox: SandboxProvider,
  runtime: string,
) {
  const installed = installedHosts.get(sandbox);
  if (!installed?.length) return;
  const profiles = new Map<
    string,
    {
      installed: InstalledRosterHost;
      verify: QualifiedRosterDraftVerifier;
      prepare: QualifiedRosterDraftPreparation;
      launch: ReturnType<typeof nativeRosterLauncher>;
    }
  >();
  const botKey = (owner: Pick<Owner, "spaceId" | "botId">) =>
    JSON.stringify([owner.spaceId, owner.botId]);
  const computers = new Set<string>();
  const get = (scope: ComputerOwner) => {
    const profile = profiles.get(botKey(scope));
    return profile?.installed.owner.userId === scope.userId &&
      profile.installed.host.computerId === scope.computerId
      ? profile
      : undefined;
  };
  for (const profile of installed) {
    const key = botKey(profile.owner);
    if (profiles.has(key) || computers.has(profile.host.computerId))
      throw new Error("An isolated roster host cannot be shared or registered twice.");
    if (
      !Object.values(profile.owner).every(
        (field) => typeof field === "string" && field.length > 0,
      ) ||
      !profile.draftProfiles.length ||
      !["enabled", "drain"].includes(profile.admission)
    )
      throw new Error("Invalid roster host profile.");
    profiles.set(key, {
      installed: profile,
      launch: nativeRosterLauncher(prisma, profile.host),
      verify: nativeRosterDraftVerifier(profile.owner, profile.host, profile.draftProfiles),
      prepare:
        profile.prepareDraft ??
        nativeRosterDraftPreparation(profile.owner, profile.host, profile.draftProfiles),
    });
    computers.add(profile.host.computerId);
  }
  // A new manager assignment must not make a fenced computer usable by the manual route.
  const ownsBoundary = (scope: ComputerOwner) =>
    profiles.has(botKey(scope)) || computers.has(scope.computerId);
  const supportsDelivery = (review: RosterDraftReview) => {
    const profile = get(review);
    return !!profile?.verify.supportsReview(review) && profile.prepare.supportsReview(review);
  };
  const supportsRerun = (review: RosterDraftReview) =>
    runtime === "codex" &&
    get(review)?.installed.admission === "enabled" &&
    supportsDelivery(review);
  const select = (
    context: { spaceId: string; userId: string; botId?: string },
    computerId: string,
  ) =>
    context.botId
      ? get({ spaceId: context.spaceId, userId: context.userId, botId: context.botId, computerId })
      : undefined;
  const verifyRosterDraft: QualifiedRosterDraftVerifier = Object.assign(
    async (
      draft: Parameters<QualifiedRosterDraftVerifier>[0],
      context: Parameters<QualifiedRosterDraftVerifier>[1],
    ) => select(context, draft.computerId)?.verify(draft, context),
    { supportsReview: supportsDelivery },
  );
  const prepareRosterDraft: QualifiedRosterDraftPreparation = Object.assign(
    async (
      draft: Parameters<QualifiedRosterDraftPreparation>[0],
      context: Parameters<QualifiedRosterDraftPreparation>[1],
    ) => {
      if (
        !supportsDelivery(draft) ||
        draft.spaceId !== context.spaceId ||
        draft.userId !== context.userId ||
        draft.botId !== context.botId
      )
        return;
      return select(context, draft.computerId)?.prepare(draft, context);
    },
    { supportsReview: supportsDelivery },
  );
  const executor = {
    rosterReruns(scope) {
      const profile = get(scope);
      return runtime === "codex" && profile?.installed.admission === "enabled"
        ? profile.launch
        : undefined;
    },
    hasOwnedRosterBoundary: ownsBoundary,
    verifyRosterDraft,
    prepareRosterDraft,
  } satisfies Pick<
    ExecutorDeps,
    "rosterReruns" | "hasOwnedRosterBoundary" | "verifyRosterDraft" | "prepareRosterDraft"
  >;
  return {
    executor,
    supportsRerun,
    supportsDelivery,
    ownsBoundary,
    // Permit read-only observation of owned jobs during drain or after a model runtime change.
    observeFor: (scope: ComputerOwner) => get(scope)?.launch.observe,
    observeTerminalFor: (scope: ComputerOwner) => get(scope)?.launch.observeTerminal,
  };
}
