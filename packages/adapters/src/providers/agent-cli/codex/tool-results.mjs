import { liftMcpResultImages } from "../../../mcp/mcp-result-images.js";
import { MCP_IMAGE_OMITTED_TEXT_MODEL } from "../../../mcp/mcp-result-images.prompt.js";
import { NativeAttemptLostError } from "../../../native-attempt.js";
import { NativeFileObservationRejected } from "../../../native-control.js";

function toolImageItem({ mimeType, data }) {
  return { type: "inputImage", imageUrl: `data:${mimeType};base64,${data}` };
}

function toolContentItems(value, allowsImages) {
  if (value?.kind === "agent_tool_result") {
    return value.content.map((item) => {
      if (item.type === "text") return { type: "inputText", text: item.text };
      if (item.type === "image" && !allowsImages)
        return { type: "inputText", text: MCP_IMAGE_OMITTED_TEXT_MODEL };
      if (
        item.type === "image" &&
        ["image/png", "image/jpeg"].includes(item.mimeType) &&
        typeof item.data === "string" &&
        /^[A-Za-z0-9+/]*={0,2}$/.test(item.data)
      )
        return toolImageItem(item);
      throw new Error("Unqualified tool-result content");
    });
  }
  // Apply the wire budget to the actual dynamic reply, not an image serialized into its text.
  const lifted = liftMcpResultImages(value, allowsImages);
  return [
    { type: "inputText", text: JSON.stringify(lifted.result) ?? "null" },
    ...lifted.images.map(toolImageItem),
  ];
}

export function toolResult(tool, value, allowsImages) {
  const contentItems = toolContentItems(value, allowsImages);
  const exitCode = tool.name === "shell" ? (value?.code ?? value?.details?.code) : undefined;
  const shellStderr = value?.stderr ?? value?.details?.stderr;
  const transportTimeout =
    exitCode === 124 &&
    typeof shellStderr === "string" &&
    /(?:^|\n)command timed out after [0-9]+ ms(?:\r?\n|$)/u.test(shellStderr);
  if (transportTimeout)
    contentItems.push({
      type: "inputText",
      text: JSON.stringify({
        schema: "rost/shell-interruption/v1",
        code: "ROST_SHELL_TRANSPORT_TIMEOUT",
        action:
          "Inspect the owned job and its terminal/checkpoint evidence. Publication may have been interrupted. Do not retry the solve or infer no incumbent, exhausted numerical allowance, or infeasibility from this shell exit.",
        solver_outcome: "not_established_by_shell_exit",
        automatic_retry: false,
      }),
    });
  return {
    contentItems,
    success:
      !value?.error &&
      value?.isError !== true &&
      !value?.details?.error &&
      value?.details?.isError !== true &&
      !(Number.isInteger(exitCode) && exitCode !== 0),
  };
}

export async function nativeReadResult(request, preparation, tool, args) {
  try {
    return {
      success: true,
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify(await request.nativeControl.tool(tool.name, args)),
        },
      ],
    };
  } catch (error) {
    if (error instanceof NativeAttemptLostError) throw error;
    const planWorkbook =
      error instanceof NativeFileObservationRejected &&
      preparation.mode === "plan" &&
      !request.nativeWorker &&
      tool.name === "workspace_read" &&
      typeof args.path === "string" &&
      /\.(?:xlsx|xlsm|xls)$/i.test(args.path);
    return {
      success: false,
      contentItems: [
        {
          type: "inputText",
          text: planWorkbook
            ? "Excel workbook contents are not available through Plan's text-only reader. Ask the user to switch to Execute to inspect the workbook. Do not infer contents from the filename. No action executed."
            : "Private read rejected; inspect exact path and finite limits. No action executed.",
        },
      ],
    };
  }
}
