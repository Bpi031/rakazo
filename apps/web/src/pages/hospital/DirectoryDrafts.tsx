import { Button } from "@rakazo/ui-web";
import { useState } from "react";

type Values = Record<string, string | boolean>;
type Edit = { before: string | boolean; value: string | boolean };
type Changes = Record<string, Edit>;

// Keep only edited fields, scoped to the open account. Refetches can safely
// refresh everything else, including the other half of the editor.
export function useDirectoryDrafts<T extends Values>(key: string, current: T) {
  const [drafts, set] = useState<Record<string, Changes>>({});
  const edits = drafts[key] ?? {};
  const values = { ...current };
  const conflicts: string[] = [];
  for (const [name, edit] of Object.entries(edits)) {
    Object.assign(values, { [name]: edit.value });
    if (current[name] !== edit.before && current[name] !== edit.value) conflicts.push(name);
  }
  function change(name: keyof T & string, value: string | boolean, resolve = false) {
    set((all) => {
      const next = { ...all[key] };
      const before = resolve ? current[name]! : (next[name]?.before ?? current[name]!);
      if (value === current[name]) delete next[name];
      else next[name] = { before, value };
      return { ...all, [key]: next };
    });
  }
  function clear() {
    set((all) => {
      const next = { ...all };
      delete next[key];
      return next;
    });
  }
  function hasEdits(id: string) {
    return Object.keys(drafts[id] ?? {}).length > 0;
  }
  return { values, change, clear, conflicts, current, dirty: hasEdits(key), hasEdits };
}

const labels: Record<string, string> = {
  name: "Full name",
  email: "HA email",
  corpId: "Corp ID",
  aliases: "Aliases",
  position: "Position",
  specialty: "Specialty",
  employee: "Hospital employee",
  rotating: "Rotating doctor (Guest)",
  senior: "Senior",
  active: "Active",
  verified: "Identity verified",
  participation: "Participation",
  team: "Team",
  priority: "Priority",
  eligibleCall: "Eligible call",
};
function display(value: string | boolean | undefined) {
  return typeof value === "boolean" ? (value ? "Yes" : "No") : value || "—";
}
export function DraftNotice<T extends Values>({
  draft,
}: {
  draft: ReturnType<typeof useDirectoryDrafts<T>>;
}) {
  if (!draft.dirty) return null;
  return (
    <div className="space-y-2 text-sm">
      {draft.conflicts.map((name) => (
        <div key={name} role="alert" className="flex flex-wrap items-center gap-2">
          <strong>{labels[name] ?? name} changed</strong>
          <Button
            className="h-auto max-w-full whitespace-normal break-words [overflow-wrap:anywhere]"
            type="button"
            size="sm"
            variant="outline"
            onClick={() => draft.change(name, draft.current[name]!, true)}
          >
            Use saved ({display(draft.current[name])})
          </Button>
          <Button
            className="h-auto max-w-full whitespace-normal break-words [overflow-wrap:anywhere]"
            type="button"
            size="sm"
            variant="outline"
            onClick={() => draft.change(name, draft.values[name]!, true)}
          >
            Keep mine ({display(draft.values[name])})
          </Button>
        </div>
      ))}
      <div className="flex items-center gap-3 text-muted-foreground">
        Unsaved changes
        <Button type="button" size="sm" variant="ghost" onClick={draft.clear}>
          Discard my edits
        </Button>
      </div>
    </div>
  );
}
