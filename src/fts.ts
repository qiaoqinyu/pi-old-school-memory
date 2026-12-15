export const SCOPE_WEIGHTS: Readonly<Record<string, number>> = {
  note: 1.35,
  summary: 1.2,
  git: 1.1,
  dialogue: 1.0,
  tool: 0.9,
  thinking: 0.75,
};

export function scopeWeight(scope: string): number {
  return SCOPE_WEIGHTS[scope] ?? 1.0;
}

const CJK_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

const TOKEN_SEGMENT_RE =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)|([^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/gu;

const NON_CJK_WORD_RE = /[\p{L}\p{N}]+/gu;

function escapeFtsPhrase(phrase: string): string {
  return `"${phrase.replace(/"/g, '""')}"`;
}

function cjkBigrams(chars: readonly string[]): string[] {
  const bigrams: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) {
    bigrams.push(`${chars[i]!}${chars[i + 1]!}`);
  }
  return bigrams;
}

/**
 * Prepares text for SQLite FTS5 `porter unicode61`:
 * - Non-CJK runs are preserved as-is so `porter unicode61` stems English words
 *   and indexes identifiers/numbers normally.
 * - Each contiguous CJK run is expanded into space-padded overlapping 2-grams
 *   in order (preserving adjacency for phrase queries) followed by 1-grams
 *   (so single-character CJK queries hit the index directly).
 *   Space-padding also separates CJK characters from adjacent ASCII tokens
 *   such as `使用SQLite锁`.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return "";
  return text.replace(CJK_RUN_RE, (run) => {
    const chars = Array.from(run);
    if (chars.length === 1) {
      return ` ${chars[0]!} `;
    }
    const bigrams = cjkBigrams(chars);
    return ` ${bigrams.join(" ")} ${chars.join(" ")} `;
  });
}

export interface FtsQueryPlans {
  strictMatch: string | null;
  relaxedMatch: string | null;
  fallbackTerms: string[];
}

export function buildFtsQueryPlans(rawQuery: string): FtsQueryPlans {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return { strictMatch: null, relaxedMatch: null, fallbackTerms: [] };
  }

  const fallbackTerms = Array.from(
    new Set(
      trimmed
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  );
  if (fallbackTerms.length === 0) {
    return { strictMatch: null, relaxedMatch: null, fallbackTerms: [] };
  }

  const strictParts: string[] = [];
  const relaxedParts: string[] = [];
  const seenStrict = new Set<string>();
  const seenRelaxed = new Set<string>();
  let relaxedAny = false;

  const pushStrict = (expr: string): void => {
    if (!seenStrict.has(expr)) {
      seenStrict.add(expr);
      strictParts.push(expr);
    }
  };
  const pushRelaxed = (expr: string): void => {
    if (!seenRelaxed.has(expr)) {
      seenRelaxed.add(expr);
      relaxedParts.push(expr);
    }
  };

  for (const token of fallbackTerms) {
    TOKEN_SEGMENT_RE.lastIndex = 0;
    let segMatch: RegExpExecArray | null;
    while ((segMatch = TOKEN_SEGMENT_RE.exec(token)) !== null) {
      const cjkRun = segMatch[1];
      const nonCjkSeg = segMatch[2];

      if (cjkRun) {
        const chars = Array.from(cjkRun);
        if (chars.length === 1) {
          const expr = escapeFtsPhrase(chars[0]!);
          pushStrict(expr);
          pushRelaxed(expr);
        } else {
          const bigrams = cjkBigrams(chars);
          const strictExpr = escapeFtsPhrase(bigrams.join(" "));
          pushStrict(strictExpr);
          if (chars.length >= 4) {
            const uniqueBigrams = Array.from(new Set(bigrams));
            if (uniqueBigrams.length >= 2) {
              const splitAt = Math.ceil(uniqueBigrams.length / 2);
              const front = uniqueBigrams
                .slice(0, splitAt)
                .map(escapeFtsPhrase)
                .join(" OR ");
              const back = uniqueBigrams
                .slice(splitAt)
                .map(escapeFtsPhrase)
                .join(" OR ");
              pushRelaxed(`(${front}) AND (${back})`);
              relaxedAny = true;
            } else {
              pushRelaxed(strictExpr);
            }
          } else {
            pushRelaxed(strictExpr);
          }
        }
      } else if (nonCjkSeg) {
        const words = nonCjkSeg.match(NON_CJK_WORD_RE);
        if (words && words.length > 0) {
          const phraseExpr = escapeFtsPhrase(words.join(" "));
          pushStrict(phraseExpr);
          pushRelaxed(phraseExpr);
        }
      }
    }
  }

  const strictMatch = strictParts.length > 0 ? strictParts.join(" ") : null;
  let relaxedMatch: string | null = null;
  if (relaxedAny && relaxedParts.length > 0) {
    const candidate = relaxedParts.join(" AND ");
    if (candidate !== strictMatch) {
      relaxedMatch = candidate;
    }
  }

  return { strictMatch, relaxedMatch, fallbackTerms };
}
