import { hasInvalidJsonbText } from "@rakazo/contracts/managed-text";
export function managedModalities(env = process.env) {
  const value = JSON.parse(env.CODEX_MODEL_MODALITIES ?? "{}");
  const models = (env.CODEX_DEPLOYMENTS ?? "").split(",");
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.entries(value).some(
      ([id, modes]) =>
        !models.includes(id) ||
        !Array.isArray(modes) ||
        modes.length < 1 ||
        modes.length > 2 ||
        modes[0] !== "text" ||
        new Set(modes).size !== modes.length ||
        modes.some((m) => !["text", "image"].includes(m)),
    )
  )
    throw new Error("Invalid operator modalities");
  return value;
}

export { codexImages } from "../../core/src/codex-media.mjs";

export function codexQuestion(params) {
  if (
    !Array.isArray(params.questions) ||
    params.questions.length < 1 ||
    params.questions.length > 3
  )
    throw new Error("Invalid native questions");
  const fields = params.questions.map((q, i) => {
    if (
      q.isSecret ||
      typeof q.question !== "string" ||
      !q.question.trim() ||
      q.question.length > 200 ||
      hasInvalidJsonbText(q.question)
    )
      throw new Error("Invalid or secret question");
    const options = q.options?.map((o) => o.label);
    if (
      options &&
      (options.length < 2 ||
        options.length > 6 ||
        new Set(options).size !== options.length ||
        options.some(
          (o) => typeof o !== "string" || !o || o.length > 200 || hasInvalidJsonbText(o),
        ))
    )
      throw new Error("Invalid question choices");
    return {
      id: `q${i + 1}`,
      label: q.question,
      type: options && !q.isOther ? "choice" : "text",
      ...(options && !q.isOther ? { options } : {}),
      required: true,
    };
  });
  return {
    type: "ask",
    text: "Please review these questions",
    form: { schema: "rakazo/question-form/v1", fields },
  };
}
