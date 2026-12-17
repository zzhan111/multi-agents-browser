// Same check as packages/shared/src/__tests__/hint-language.ts (rootDir keeps tests per package).
/**
 * Why a hint is not plain Chinese said once: no Chinese at all, English prose
 * (three or more English words in a row outside commands and URLs), or the
 * same sentence twice. Batch 3 item 16.
 */
export function hintProblem(hint: string): string | null {
  if (!/\p{Script=Han}/u.test(hint)) return "no Chinese";
  const prose = hint.replace(/(?:https?|chrome):\/\/\S+/g, " ").replace(/ma-browser(?: [-\w<>@:./=]+)*/g, " ");
  const english = prose.match(/[A-Za-z][\w.-]*(?:[ ,;:]+[A-Za-z][\w.-]*){2,}/);
  if (english) return `English prose "${english[0]}"`;
  const sentences = hint.split(/[。；！？\n]/).map((s) => s.trim()).filter(Boolean);
  const repeated = sentences.find((s, i) => sentences.indexOf(s) !== i);
  return repeated ? `repeated "${repeated}"` : null;
}
