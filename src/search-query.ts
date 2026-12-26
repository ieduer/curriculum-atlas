// Search aliases for curriculum vocabulary. Preserve both spellings in MATCH;
// never rewrite the question sent to the model or the original cited text.
const SIMPLIFIED = new Map([
  '義义', '務务', '語语', '課课', '標标', '準准', '學学', '習习', '閱阅', '讀读',
  '與与', '創创', '達达', '內内', '體体', '現现', '據据', '簡简', '評评', '價价',
  '寫写', '識识', '聽听', '說说', '綜综', '實实', '踐践', '運运', '積积', '總总',
  '綱纲', '養养', '審审', '傳传', '統统', '發发', '應应', '組组', '織织', '點点',
  '數数', '術术', '歷历', '藝艺', '樂乐', '勞劳', '對对', '關关', '調调', '變变',
  '論论', '訂订', '導导', '漢汉', '書书', '紀纪', '階阶', '層层', '級级',
].map(pair => [pair[0], pair[1]]));

export function researchSpelling(text: string): string {
  return [...text].map(char => SIMPLIFIED.get(char) ?? char).join('');
}

export function ftsQuery(query: string, researchAliases = false): string {
  const runs = query.normalize('NFKC').match(/[\p{Script=Han}A-Za-z0-9]+/gu) || [];
  const terms: string[] = [];
  for (const run of runs) {
    const characters = [...run];
    if (characters.length < 2) continue;
    if (characters.length <= 6) {
      terms.push(run);
      continue;
    }
    for (let index = 0; index <= characters.length - 4; index += 1) {
      terms.push(characters.slice(index, index + 4).join(''));
    }
  }
  const alternatives = new Set(terms);
  if (researchAliases) {
    for (const term of terms) alternatives.add(researchSpelling(term));
  }
  return [...alternatives]
    .map((term) => `"${term}"`)
    .join(' OR ');
}
