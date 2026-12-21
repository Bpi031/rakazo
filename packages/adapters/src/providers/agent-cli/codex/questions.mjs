export function questionHandlers(options, session, onExhausted) {
  let invalidQuestions = 0;
  const prepareQuestion = (factory) => {
    let question;
    try {
      question = factory();
    } catch (error) {
      if (
        ![
          "Invalid form question",
          "Invalid bounded question",
          "Invalid native questions",
          "Invalid or secret question",
          "Invalid question choices",
        ].includes(error?.message)
      )
        throw error;
      return { success: false };
    }
    if (!question.form) return { success: true, data: question };
    if (!options.validateQuestion)
      throw new Error(
        "ROST_QUESTION_INPUT_INVALID: Question validation is unavailable. No answer was recorded.",
      );
    return options.validateQuestion(question);
  };
  const rejectQuestion = async (message, parsed, native = false) => {
    if (++invalidQuestions > 3) {
      await onExhausted();
      throw new Error(
        "ROST_QUESTION_INPUT_INVALID: The question form remained invalid after three correction attempts. No answer was recorded.",
      );
    }
    const notice = {
      code: "ROST_QUESTION_INPUT_INVALID",
      questionShown: false,
      answerRecorded: false,
      action:
        "Correct this question call only. Do not repeat other tools or numerical jobs. No consent or approval was given. Use 1-3 fields, distinct lowercase ids, 1-200 character field labels/options, and a question of at most 2000 characters. Put longer explanations in question, preserving the choices and their meaning. Use ask_form for a corrected form.",
      issues: (parsed.error?.issues ?? []).slice(0, 8).map((issue) => ({
        code: String(issue.code).slice(0, 40),
        path: (issue.path ?? [])
          .slice(0, 5)
          .map((part) =>
            Number.isInteger(part)
              ? part
              : [
                    "form",
                    "fields",
                    "label",
                    "options",
                    "question",
                    "id",
                    "type",
                    "schema",
                    "min",
                    "max",
                    "required",
                  ].includes(part)
                ? part
                : "field",
          ),
        ...(Number.isFinite(issue.maximum) ? { maximum: issue.maximum } : {}),
      })),
    };
    if (native)
      await session.send({
        id: message.id,
        error: { code: -32602, message: JSON.stringify(notice) },
      });
    else
      await session.send({
        id: message.id,
        result: {
          success: false,
          contentItems: [{ type: "inputText", text: JSON.stringify(notice) }],
        },
      });
  };
  return { prepareQuestion, rejectQuestion };
}
