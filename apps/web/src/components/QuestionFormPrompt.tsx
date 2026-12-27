import { ChatMarkdown } from "@rakazo/chat-ui/web";

function expandInlineBullets(section: string) {
  const bullets = Array.from(
    section.matchAll(/(`+).*?\1|([ \t]+-[ \t]+)(?=[^:\r\n]{1,72}:)/g),
  ).filter((match) => match[2]);
  const [first] = bullets;
  if (!first || bullets.length < 2 || !section.slice(0, first.index).endsWith(":")) return section;

  let result = section.slice(0, first.index);
  for (const [i, bullet] of bullets.entries()) {
    result += `\n   - ${section.slice(bullet.index + bullet[0].length, bullets[i + 1]?.index)}`;
  }
  return result;
}

export function questionFormMarkdown(question: string): string {
  // Repair a compact list of titled decisions without reformatting ordinary Markdown.
  if (/[\r\n]/.test(question)) return question;
  const sections = Array.from(
    question.matchAll(/(`+).*?\1|([ \t]+)([1-9]\d*)\.[ \t]+(?=\*\*[^*]+\*\*)/g),
  ).filter((match) => match[3]);
  const [first] = sections;
  if (!first || sections.length < 2 || sections.some((match, i) => Number(match[3]) !== i + 1)) {
    return question;
  }
  const intro = question.slice(0, first.index);
  if (!intro.endsWith(":")) return question;

  const list = sections.map((match, i) => {
    const body = question.slice(match.index + match[0].length, sections[i + 1]?.index);
    return `${i + 1}. ${expandInlineBullets(body)}`;
  });
  return `${intro}\n\n${list.join("\n")}`;
}

/** Agent-authored context only. Form labels, options and answers remain literal. */
export function QuestionFormPrompt({
  question,
  rosterReply,
}: {
  question: string;
  rosterReply?: boolean;
}) {
  return <ChatMarkdown rosterReply={rosterReply}>{questionFormMarkdown(question)}</ChatMarkdown>;
}
