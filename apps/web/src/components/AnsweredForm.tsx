import type { QuestionForm } from "@rakazo/contracts";
import { validateQuestionAnswer } from "@rakazo/contracts";
import { QuestionFormPrompt } from "./QuestionFormPrompt";

export function answeredFields(form: QuestionForm, answer: string) {
  try {
    const { values } = JSON.parse(validateQuestionAnswer(form, answer));
    return form.fields
      .filter((field) => Object.hasOwn(values, field.id))
      .map((field) => ({ id: field.id, label: field.label, value: String(values[field.id]) }));
  } catch {
    return null;
  }
}
export function AnsweredForm({
  question,
  rosterReply,
  form,
  answer,
}: {
  question: string;
  rosterReply?: boolean;
  form: QuestionForm;
  answer: string;
}) {
  const fields = answeredFields(form, answer);
  return (
    <section
      aria-label="Answered questions"
      className="w-full min-w-0 max-w-3xl space-y-3 rounded-lg border border-border p-4"
    >
      <div className="min-w-0 text-body leading-relaxed">
        <QuestionFormPrompt rosterReply={rosterReply} question={question} />
      </div>
      {fields ? (
        <dl className="divide-y divide-border/60 border-t border-border/60 text-body">
          {fields.map((field) => (
            <div key={field.id} className="min-w-0 space-y-1 py-3 last:pb-0">
              <dt className="break-words font-medium">{field.label}</dt>
              <dd className="whitespace-pre-wrap break-words leading-relaxed text-muted-foreground">
                {field.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p role="status">
          Answer recorded. Its display could not be verified; ask for clarification before acting.
        </p>
      )}
    </section>
  );
}
