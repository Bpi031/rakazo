export function scopedTaskGuidance(
  tools: readonly { name: string }[],
  workspace?: { cwd: string; roots: string[] },
  readOnly?: boolean,
): string;
