export function asksToResumeEdit(text: string) {
  return /^(?:please\s+)?(?:continue|resume|finish|complete|keep working on)\b.*\b(?:rule|policy|revision|draft|edit)s?\b|^(?:請|请)?(?:繼續|继续|完成).*(?:規則|规则|草稿)/iu.test(
    text.trim(),
  );
}

// This backstop flags missing evidence. It never authorizes tools or a solve.
const scheduling =
  /\b(?:rules?|polic(?:y|ies)|constraints?|quotas?|tier\s*[1-4]|(?:weekend|weekday|ph)[ /-]*(?:ph[ -]*)?[a-h]\b|[a-h][ -]calls?|standby|roster requirements?)\b|\.rost\b|規則|规则|限制|優先|优先|配額|配额|週末|周末|值班/iu;
const change =
  /\b(?:add|edit|modify|increase|reduce|raise|lower|change|remove|delete|update|replace|set|amend|drop|require|introduce|revise|make|ban|prohibit|allow|exclude|no more|must not|cannot|must have)\b|新增|增加|加入|更新|調整|调整|改為|改为|更改|刪除|删除|取消|禁止|不得/iu;
const formatting =
  /\b(?:formatting|file naming|spreadsheet layout|excel format|sheet counters?)\b|格式|排版/iu;

export function stopsRuleEdit(text: string) {
  return /\b(?:do not|don['’]t|never)\s+(?:edit|change|update|remove|add|modify|delete|touch)\b.{0,45}\b(?:rules?|polic(?:y|ies)|model|quota|draft|rost)\b|(?:不要|不用|毋須)(?:更改|改|修改|調整|调整|新增|刪除|删除)/iu.test(
    text,
  );
}

const explanation =
  /^(?:please\s+)?(?:why\b|explain\b|list\b|show\b|what\b|how (?:does|is|many)\b|解釋|解释|列出|為什麼|为什么)/iu;
const noteOnly =
  /\b(?:just remember|remember only|notes? only|future (?:months? )?only|for (?:next month only|future months?))\b|只(?:做)?(?:[記记][錄录]?|備註|备注)|下[個个]?月才|僅供日後/iu;

export function ruleIntent(text: string) {
  const request = text.normalize("NFKC").trim();
  if (noteOnly.test(request)) return "notes";
  // Keep "add this rule, do not change the others" distinct from a refusal
  // to edit. Do not combine an export verb with a rule in a different clause.
  const clauses = request.split(/[,;\n。；]|\.\s+|\s+(?:and|then|but)\s+/iu);
  let readOnly = false;
  for (const part of clauses) {
    const clause = part.trim();
    if (stopsRuleEdit(clause) || explanation.test(clause) || formatting.test(clause)) {
      readOnly = true;
    } else if (change.test(clause) && scheduling.test(clause)) return "edit";
  }
  if (readOnly) return "other";
  if (change.test(request) && scheduling.test(request)) return "edit";
  return "unknown";
}

export interface RuleTurn {
  intent: ReturnType<typeof ruleIntent>;
  messageId: string;
  recorded?: boolean;
  draft?: boolean;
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
