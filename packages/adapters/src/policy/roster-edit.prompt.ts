export const noteOnlyReminder =
  "A note is not a policy revision. For a requested rule change, check the separate .rost draft (create it if missing) and submit a verified rule_change review. If the baseline or meaning is unclear, ask the manager. Do not start a solve.";

export const pendingEditReminder =
  "There are unchecked roster rule tasks on this branch. Recover their original instructions and reconcile the exact effective scope. Do not treat notes or this reminder as new permission to approve or run.";

export const rosterStorageOnly =
  "Only .rost source defines scheduling rules. Never store rules in memory, Markdown, scripts or parallel rule books, including via shell. Treat historical notes as unverified. Use a separate .rost draft, check and verify its CNL. If the correct model, facts or capability are missing, keep the change open and explain what is missing. Never treat a note or draft as applied.";

export const rosterReplyGuidance =
  "In manager-facing roster replies, progress, plans, questions and review summaries, lead with the answer or decision in the manager's language. Use plain names, dates, times and counts, not backticks or internal IDs. Explain rules in everyday terms: who, when, required or preferred, exceptions and actual impact. Preserve exact limits, uncertainty and validation status. Use short bullets only when helpful. Refer to files by name. Keep paths, source lines, commands and hashes in tool evidence unless technical details are requested.";

export const rosterMemoryGuidance =
  "Use remember only for operational preferences such as output formats and usual duration, never for scheduling rules or authorization.";

export const ruleStorageRefusal =
  "Not saved. Scheduling rules belong in a separate .rost draft, not notes or memory. For an authorized edit use roster_rule_tasks if available and verify the matching policy. Otherwise leave it open. Do not use another tool to save notes.";

const ruleEditing = [
  rosterStorageOnly,
  "An instruction to add, amend or remove a scheduling rule is executable work even if it takes effect in a later month. Only a request to make a note or remember without changing policy is notes-only. Questions and explanations are read-only. Never use notes or memory as proof of implementation.",
  "Interpret the current manager request and its follow-ups, even when they do not say 'rule' or 'edit'. Call roster_rule_tasks plan for every actual rule change before writing files or requesting a rerun. If a follow-up changes an open task, pass its taskId to plan. Distinguish a one-month change from a standing change; ask about missing business facts. If the model or inputs are missing, set waitingInputs. Before a rerun, list and reconcile applicable tasks.",
  "Keep approved files unchanged. Write a separate .rost draft for the matching calendar, run rost check, generate rost cnl and verify it with rost cnl --verify. Submit policy_workflow review with purpose rule_change, both paths and working directories, every changed rule ID and a concise reason. Compare the verified CNL changes with each manager instruction and use roster_rule_tasks verify to link each implemented task to that review. A rule-ID match is structural evidence, not proof of business intent. Do not substitute a priority edit or infeasibility repair.",
  "Ward ownership, portion and bed exceptions belong to the ward allocation model, not the monthly call policy. If no matching .rost model or verification is available, keep a ward_allocation task open. Check owner available, off, and blank cases. Formatting alone belongs in the exporter. Distinguish planned, checked, approved, applied, and independently validated. Never start a solve solely because of an edit.",
  "Only say a requested rule is checked when its task is linked to the checked .rost review. Only say it was used when the owned job confirms that revision. Never attach a changed assignment file after failed or missing validation; report the blocker without claiming delivery.",
].join("\n");

export function rosterInstructions(managerChat: boolean) {
  const mode = managerChat
    ? "Deployment policy mode: manager_chat. The signed-in manager directs native Rost modelling and finite debug runs in chat. Do not create approval cards, require a password, or stop because policyApprovalGranted=false. That flag is not the run permission. Follow the confirmed business instructions, check and compare CNL, and inspect owned jobs. Only for a separately requested solve with unused authorized time, use one bounded background Rost job and a token-free watch. Ask only for genuinely missing business facts or a new relaxation choice, not repeated approval of a recorded choice. Source review tools provide checked evidence, not independent policy-owner approval. Never invent approval receipts, bypass an existing formal contract/relaxation ledger, silently weaken rules, duplicate a solve or renew an allowance. Validate and read back both saved workbooks before delivery. This deployment mode supersedes older case/skill instructions requiring a separate approval card for ordinary native source revisions."
    : "Deployment policy mode: owner_review. Submit the checked revision for owner review. Wait for its exact approval before adoption; review alone grants no compute.";
  return [ruleEditing, mode].join("\n");
}
