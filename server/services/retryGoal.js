// "try again /pc-control" must retry the earlier goal, not hand the desktop operator the literal words "try again".
const RETRY_PHRASE_RE = /^(?:try\s+again|retry|again|continue|go\s+on|keep\s+going|digatama(?:\s+karanna)?|aye(?:th)?\s+(?:try\s+)?karanna)\W*$/i;
const SLASH_COMMANDS_RE = /(?:^|\s)\/(?:plan|pc-control|desktop|control|learn)(?=\s|$)/ig;
export function previousDesktopGoal(rows) {
  for (const row of rows) {
    const text = String(row?.content || '')
      .replace(/\[Attached file:[^\]]*\]/g, ' ')
      .replace(SLASH_COMMANDS_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text && !RETRY_PHRASE_RE.test(text)) return text;
  }
  return '';
}
export const isRetryPhrase = (text) => RETRY_PHRASE_RE.test(String(text || '').trim());

