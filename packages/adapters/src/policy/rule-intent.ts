import type { RuleTaskPayload } from "./rule-task-records.js";
import { explicitlyNamedMonths } from "./rule-task-records.js";

export function asksToResumeEdit(text: string) {
  return /^(?:please\s+)?(?:continue|resume|finish|complete|keep working on)\b.*\b(?:rule|policy|revision|draft|edit)s?\b|^(?:請|请)?(?:繼續|继续|完成).*(?:規則|规则|草稿)/iu.test(
    text.trim(),
  );
}

// This backstop flags missing evidence. It never authorizes tools or a solve.
const scheduling =
  /\b(?:rules?|polic(?:y|ies)|constraints?|quotas?|tier\s*[1-4]|(?:weekend|weekday|ph)[ /-]*(?:ph[ -]*)?[a-h]\b|[a-h][ -]calls?|standby|roster requirements?|paired ward|sunday rounds?)\b|\.rost\b|規則|规则|限制|優先|优先|配額|配额|週末|周末|值班/iu;
const change =
  /\b(?:add|edit|modify|increase|reduce|raise|lower|change|remove|delete|update|replace|set|amend|drop|require|introduce|revise|make|ban|prohibit|allow|exclude|no more|must not|cannot|must have)\b|新增|增加|加入|更新|調整|调整|改為|改为|更改|刪除|删除|取消|禁止|不得/iu;
const formatting =
  /\b(?:formatting|file naming|spreadsheet layout|excel format|sheet counters?)\b|格式|排版/iu;
const wardAllocation =
  /\b(?:paired[ -]wards?|(?:original|ward|junior['’]s) portions?|ward (?:allocation|ownership|assignment rules?)|subspecialty beds?)\b|病房分配|原有病房/iu;
const exception =
  /\b(?:has|have|there is|there are|with|introduce|add)\s+(?:(?:an?|one|another|new)\s+)?exceptions?\b|例外(?:是|為|为|情況|情况)/iu;

export function mentionsSchedulingRule(text: string) {
  return scheduling.test(text) || wardAllocation.test(text);
}

export function stopsRuleEdit(text: string) {
  return /\b(?:do not|don['’]t|never)\s+(?:edit|change|update|remove|add|modify|delete|touch)\b.{0,45}\b(?:rules?|polic(?:y|ies)|model|quota|draft|rost)\b|(?:不要|不用|毋須)(?:更改|改|修改|調整|调整|新增|刪除|删除)/iu.test(
    text,
  );
}

const explanation =
  /^(?:please\s+)?(?:why\b|explain\b|list\b|show\b|what\b|how (?:does|is|many)\b|解釋|解释|列出|為什麼|为什么)/iu;
const noteOnly =
  /\b(?:just remember|remember only|notes? only|(?:just|only) (?:make|take|save) a note)\b|只(?:做)?(?:[記记][錄录]?|備註|备注)|僅供日後/iu;
// Advisory only. A missed classification must never enable unverified delivery.
const assignmentEdit =
  /^(?:please\s+)?(?:move|swap|reassign|assign|cancel)\b[^.!?\n]{0,160}\b(?:rounds?|dut(?:y|ies)|shifts?|calls?)\b|(?:將|将|把)[^。！？\n]{0,100}(?:查房|巡房|當值|当值)[^。！？\n]{0,25}(?:移|改|換|换|調|调)/iu;
const availabilityConfirmation =
  /^(?:please\s+)?(?:proceed with|apply|record|add|update)\b[^.!?\n]{0,160}\b(?:leave|off weekends?|weekends? off|availability|off as listed)\b|^(?:請|请)?(?:照上面|按上述|確認|确认|新增|更新)[^。！？\n]{0,90}(?:休假|請假|请假)/iu;

// A deterministic backstop for explicit dates. Do not invent a case month
// from today's date, file names, "next month", or earlier conversation.
export function ruleTiming(text: string): Partial<RuleTaskPayload> {
  const target = wardAllocation.test(text) ? "ward_allocation" : undefined;
  const effective = /\b(?:starting(?: from| in)?|effective(?: from| in)?|for|from)\s+(.+)/iu.exec(
    text,
  )?.[1];
  if (!effective) return target ? { target } : {};
  const [from] = explicitlyNamedMonths(effective);
  if (!from) return target ? { target } : {};
  const standing =
    /\b(?:starting|effective from|onward|onwards|from)\b/iu.test(text) &&
    !/\bonly\b/iu.test(effective);
  return {
    target: target ?? "monthly_roster",
    from,
    ...(standing ? {} : { through: from }),
  };
}

export function ruleIntent(text: string) {
  const request = text.normalize("NFKC").trim();
  if (noteOnly.test(request)) return "notes";
  const conditionalAssignment =
    wardAllocation.test(request) &&
    /\bassign\b|分配給|分配给/iu.test(request) &&
    /\bif\b|如果|若/iu.test(request);
  if (conditionalAssignment || (mentionsSchedulingRule(request) && exception.test(request))) {
    if (
      /[?？]$/u.test(request) ||
      explanation.test(request) ||
      stopsRuleEdit(request) ||
      formatting.test(request)
    )
      return "other";
    return "edit";
  }
  if (/^(?:please\s+)?save\b.*\bfor polic(?:y|ies)\b/iu.test(request) && ruleTiming(request).from)
    return "edit";
  // Keep "add this rule, do not change the others" distinct from a refusal
  // to edit. Do not combine an export verb with a rule in a different clause.
  const clauses = request.split(/[,;\n。；]|\.\s+|\s+(?:and|then|but)\s+/iu);
  let readOnly = false;
  for (const part of clauses) {
    const clause = part.trim();
    if (stopsRuleEdit(clause) || explanation.test(clause) || formatting.test(clause)) {
      readOnly = true;
    } else if (
      (change.test(clause) && mentionsSchedulingRule(clause)) ||
      (!/[?？]$/u.test(clause) &&
        (assignmentEdit.test(clause) || availabilityConfirmation.test(clause)))
    )
      return "edit";
  }
  if (readOnly) return "other";
  if (change.test(request) && mentionsSchedulingRule(request)) return "edit";
  return "unknown";
}

export interface RuleTurn {
  intent: ReturnType<typeof ruleIntent>;
  messageId: string;
  recorded?: boolean;
  storageRefused?: boolean;
  draft?: boolean;
  task?: Partial<RuleTaskPayload>;
  caseMonth?: string;
  review?: {
    id: string;
    ruleIds: string[];
    capture: {
      operation: "capture";
      baseline: string;
      baselineWorkingDirectory: string;
      policy: string;
      workingDirectory: string;
    };
  };
}

export function noteRuleTool(turn: RuleTurn, name: string, result: unknown) {
  if (!result || typeof result !== "object" || "error" in result) return;
  if (
    name === "write_file" &&
    "ok" in result &&
    result.ok === true &&
    "path" in result &&
    typeof result.path === "string"
  ) {
    if (result.path.endsWith(".rost")) {
      turn.draft = true;
      turn.review = undefined;
    }
    if (/(?:^|\/)(?:rules\/[^/]+|[^/]*standing[_-]rules)\.md$/i.test(result.path)) {
      if (turn.intent === "unknown") turn.intent = "edit";
      turn.recorded = true;
    }
  }
  if (name === "remember" && "ok" in result && result.ok === true) turn.recorded = true;
  return !!turn.recorded && turn.intent === "edit" && !turn.review;
}
