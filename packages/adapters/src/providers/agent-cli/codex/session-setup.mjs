import { codexImages } from "../../../codex-inputs.mjs";
import {
  issueCapability,
  MAX_HISTORY_BYTES,
  scopedTaskGuidance,
  toolWireName,
  toolWireSchema,
} from "../../../codex-protocol-wire.mjs";
import {
  completionOutputSchema,
  digestNative,
  nativeReadNames,
} from "../../../native-protocol.mjs";

const policyCorrectionTools = new Set([
  "list_files",
  "read_file",
  "write_file",
  "policy_workflow",
  "roster_rule_tasks",
]);

export function nativeSessionDigest(request, allowsImages) {
  return digestNative({
    model: request.model.id,
    provider: request.model.provider,
    acceptsImages: allowsImages,
    instructions: request.sessionInstructions ?? request.instructions,
    tools: request.tools,
    guidance: scopedTaskGuidance(request.tools, request.workspace),
    protocol: "0.177.3",
    boundary: "stable-instructions-v2",
  });
}

export async function openSession({
  request,
  context,
  options,
  preparation,
  effort,
  allowsImages,
}) {
  const workspace = preparation?.workspace ??
    request.workspace ?? { cwd: "/home/rakazo", roots: ["/home/rakazo/workspace"] };
  const teamWorkspace = workspace.cwd !== "/home/rakazo";
  const watchRoots = new Map(
    workspace.roots.map((root, index) => [
      teamWorkspace ? `workspace-${index}` : "private-workspace",
      root,
    ]),
  );
  const readonly =
    request.policyCorrection === true ||
    request.nativeWorker === true ||
    preparation?.mode === "plan" ||
    ["review", "fork"].includes(preparation?.action);
  const taskGuidance = scopedTaskGuidance(request.tools, workspace, readonly);
  const currentImages = request.currentTurnImages ?? [];
  // A resumed native thread already has its history. A text-only route keeps only its text.
  const historyImages =
    allowsImages && !preparation?.previous ? request.history.flatMap((x) => x.images ?? []) : [];
  const inputImages = codexImages([...historyImages, ...currentImages], allowsImages);
  if (request.resumeFromCheckpoint)
    throw new Error("Native Codex checkpoint recovery is not enabled");
  const history = request.history.map(({ role, content }) => ({ role, content }));
  const prompt = JSON.stringify({ history, current_request: request.prompt });
  if (Buffer.byteLength(prompt) > MAX_HISTORY_BYTES)
    throw new Error("Codex history exceeds finite staging allowance");
  const capability = issueCapability(options.key, {
    space: context.spaceId,
    user: context.userId,
    bot: request.botId,
    run: request.runId,
    model: request.model.id,
    ...(effort ? { effort } : {}),
    ...(preparation
      ? { nativeLane: request.nativeWorker ? "helper" : readonly ? "plan" : "execute" }
      : {}),
  });
  const session = await request.openRuntimeSession({
    runtime: "codex",
    runId: request.runId,
    model: request.model.id,
    inferenceBaseUrl: options.baseUrl,
    capability,
    ...(preparation
      ? {
          native: {
            version: 1,
            key: preparation.sessionKey,
            lane: request.nativeWorker ? "helper" : "main",
          },
        }
      : {}),
  });
  return {
    workspace,
    taskGuidance,
    teamWorkspace,
    watchRoots,
    readonly,
    inputImages,
    prompt,
    session,
  };
}

export function registerThreadTools({ request, options, preparation, setup, registeredTools }) {
  const { readonly, taskGuidance, prompt } = setup;
  if (new Set(request.tools.map((t) => t.name)).size !== request.tools.length)
    throw new Error("Duplicate Codex tool name");
  // Flat prefixed names also work when a provider omits namespace
  // metadata in function-call output. Dispatch still uses this registry.
  const tools = request.tools.flatMap((tool) => {
    const name = toolWireName(tool.name);
    if (registeredTools.has(name)) throw new Error("Codex tool alias collision");
    if (
      request.policyCorrection
        ? !policyCorrectionTools.has(tool.name)
        : readonly && !nativeReadNames.has(tool.name)
    ) {
      registeredTools.set(name, { tool, denied: true });
      return [];
    }
    const { schema, wrapped } = toolWireSchema(tool.inputSchema);
    registeredTools.set(name, { tool, wrapped });
    return [{ type: "function", name, description: tool.description, inputSchema: schema }];
  });
  const developerInstructions = [
    request.instructions,
    request.policyCorrection
      ? "POLICY CORRECTION: Native execution stays read-only. Use only the host's restricted policy draft and review tools; do not start numerical work."
      : readonly
        ? "PLAN/REVIEW: read-only scoped tools only. Do not write files, change policy, authorize or start numerical work."
        : null,
    preparation && !request.nativeWorker
      ? "Return a final JSON completion receipt matching outputSchema. List every requested deliverable and exact SHA-256. Evidence declarations are not validation or policy approval. Native memory, compaction and forks never renew compute allowances."
      : null,
    preparation && !request.nativeWorker && options.structuredOutputs?.[request.model.id] === false
      ? "This route has no provider JSON-schema response format. Return only one JSON object, without Markdown fences, matching this exact schema. The host independently validates it: " +
        JSON.stringify(completionOutputSchema)
      : null,
    "Only attached image parts are visible. Historical image markers without current image parts are unavailable; never claim you inspected their pixels. Use ask_form for one to three related typed questions. workspace_control provides source-bound draft reviews and private persistent task/scenario context.",
    taskGuidance,
  ]
    .filter(Boolean)
    .join("\n\n");
  if (options.requestMetrics)
    process.stdout.write(
      JSON.stringify({
        schema: "rost/model-request-shape/v1",
        run_id: request.runId,
        offered_tools: request.tools.length,
        selected_tools: tools.length,
        tool_bytes: Buffer.byteLength(JSON.stringify(tools)),
        instruction_bytes: Buffer.byteLength(developerInstructions),
        input_envelope_bytes: Buffer.byteLength(prompt),
      }) + "\n",
    );
  return { tools, developerInstructions };
}

export function turnParams({ request, options, preparation, setup, effort, threadId }) {
  const { readonly, teamWorkspace, workspace, prompt, inputImages } = setup;
  return {
    threadId,
    ...(effort ? { effort } : {}),
    ...(preparation &&
    !request.nativeWorker &&
    options.structuredOutputs?.[request.model.id] !== false
      ? { outputSchema: completionOutputSchema }
      : {}),
    ...(readonly ? { sandboxPolicy: { type: "readOnly", networkAccess: false } } : {}),
    ...(!readonly && teamWorkspace
      ? {
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: workspace.roots,
            networkAccess: true,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
        }
      : {}),
    input: [
      { type: "text", text: preparation?.previous ? request.prompt : prompt },
      ...inputImages,
      ...(request.selectedSkill ? [{ type: "skill", ...request.selectedSkill }] : []),
    ],
  };
}
