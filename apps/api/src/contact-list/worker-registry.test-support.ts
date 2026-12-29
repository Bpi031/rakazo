import type { ArtifactStore } from "@rakazo/adapter-kit";
import {
  createArtifactStore,
  createConnectorRuntime,
  EncryptedSecretStore,
  InMemoryJobQueue,
  runRuntimeEnvFromProcess,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { createThreadEvents } from "@rakazo/db";

// Exercise the same registration and routing path as the worker, not a standalone connector.
export function workerRegistry(
  prisma: PrismaClient,
  secret: string,
  enabled: boolean,
  read: ArtifactStore["get"],
) {
  const env = runRuntimeEnvFromProcess({
    NODE_ENV: "test",
    ENCRYPTION_KEY: secret,
    HOSPITAL_WORKFLOWS_ENABLED: String(enabled),
  });
  const artifacts = createArtifactStore(env.dataDir, prisma, { NODE_ENV: "test" });
  artifacts.get = read;
  return createConnectorRuntime(env, {
    prisma,
    artifacts,
    jobs: new InMemoryJobQueue(),
    secrets: new EncryptedSecretStore(secret),
    events: createThreadEvents(prisma),
  }).stack.connector;
}
