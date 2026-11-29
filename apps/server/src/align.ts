/**
 * Deterministic narration comparison (PRD 10.2).
 *
 * The approved script is never sent to the speech provider: it would bias the
 * transcript towards the words the check is looking for. Normalisation happens
 * only here, on both sides, and the stored originals are untouched.
 */

export type HeardWord = { text: string; start: number; end: number; confidence?: number };

export type AlignOp = {
  op: "equal" | "substitute" | "delete" | "insert";
  expected: string | null;
  heard: string | null;
  /** Milliseconds in the rendered audio, when the heard side exists. */
  startMs: number | null;
  endMs: number | null;
  confidence: number | null;
};

export type NarrationComparison = {
  expectedTokens: string[];
  heardTokens: string[];
  ops: AlignOp[];
  substitutions: number;
  deletions: number;
  insertions: number;
  wer: number;
  missingTerms: string[];
  unexpectedTerms: string[];
  meanConfidence: number | null;
  lowConfidenceWords: HeardWord[];
  status: "PASS" | "FAIL" | "UNCERTAIN";
  reason: string | null;
};

const NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  seventy: "70",
  eighty: "80",
  ninety: "90",
  hundred: "100",
  thousand: "1000",
};

/** Own entries only: a spoken "constructor" is a word, not an object member. */
const lookup = (table: Record<string, string>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/**
 * NFKC + casefold + punctuation removal, then number-word expansion so "two"
 * and "2" compare equal. Negations and names are never removed.
 */
export const normalizeForComparison = (text: string, aliases: Record<string, string> = {}): string[] => {
  const folded = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (folded === "") return [];
  // A hyphenated number ("twenty-one") is split so it composes like two words.
  const words = folded.split(" ").flatMap((word) => {
    const parts = word.split("-");
    return parts.length === 2 && isTens(lookup(NUMBER_WORDS, parts[0]!)) && isUnit(lookup(NUMBER_WORDS, parts[1]!)) ? parts : [word];
  });
  const tokens: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const value = lookup(NUMBER_WORDS, words[index]!);
    const next = lookup(NUMBER_WORDS, words[index + 1] ?? "");
    // Only number words join: the digits "20 1" stay two tokens.
    if (isTens(value) && isUnit(next)) {
      tokens.push(String(Number(value) + Number(next)));
      index += 1;
    } else tokens.push(value ?? words[index]!);
  }
  return tokens.map((token) => lookup(aliases, token) ?? token).filter((token) => token !== "");
};

const isTens = (token: string | undefined): boolean => token !== undefined && /^[2-9]0$/.test(token);
const isUnit = (token: string | undefined): boolean => token !== undefined && /^[1-9]$/.test(token);

/** Token-level Levenshtein alignment with backtrace (unit costs). */
export const alignTokens = (expected: string[], heard: HeardWord[]): AlignOp[] => {
  const heardTokens = heard.map((word) => word.text);
  const n = expected.length;
  const m = heardTokens.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= m; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const same = expected[i - 1] === heardTokens[j - 1];
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (same ? 0 : 1),
      );
    }
  }

  const ops: AlignOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && expected[i - 1] === heardTokens[j - 1]) {
      const word = heard[j - 1]!;
      ops.push({
        op: "equal",
        expected: expected[i - 1]!,
        heard: heardTokens[j - 1]!,
        startMs: word.start,
        endMs: word.end,
        confidence: word.confidence ?? null,
      });
      i -= 1;
      j -= 1;
      continue;
    }
    const diagonal = i > 0 && j > 0 ? dp[i - 1]![j - 1]! + 1 : Number.POSITIVE_INFINITY;
    const up = i > 0 ? dp[i - 1]![j]! + 1 : Number.POSITIVE_INFINITY;
    const left = j > 0 ? dp[i]![j - 1]! + 1 : Number.POSITIVE_INFINITY;
    if (diagonal <= up && diagonal <= left && i > 0 && j > 0) {
      const word = heard[j - 1]!;
      ops.push({
        op: "substitute",
        expected: expected[i - 1]!,
        heard: heardTokens[j - 1]!,
        startMs: word.start,
        endMs: word.end,
        confidence: word.confidence ?? null,
      });
      i -= 1;
      j -= 1;
    } else if (up <= left && i > 0) {
      ops.push({ op: "delete", expected: expected[i - 1]!, heard: null, startMs: null, endMs: null, confidence: null });
      i -= 1;
    } else {
      const word = heard[j - 1]!;
      ops.push({
        op: "insert",
        expected: null,
        heard: heardTokens[j - 1]!,
        startMs: word.start,
        endMs: word.end,
        confidence: word.confidence ?? null,
      });
      j -= 1;
    }
  }

  return ops.reverse();
};

/**
 * Speech providers sometimes split one approved word into two tokens ("Night
 * Cut" for "Nightcut"). When consecutive heard tokens concatenate to an
 * expected token, they are merged with the first start and last end time. This
 * is a deterministic comparison rule, not a relaxation: unrelated words are
 * never merged and the timings stay those of the real audio.
 */
export const mergeCompoundWords = (expectedTokens: string[], heard: HeardWord[]): HeardWord[] => {
  const expectedSet = new Set(expectedTokens);
  const merged: HeardWord[] = [];
  for (let index = 0; index < heard.length; index += 1) {
    const current = heard[index]!;
    let absorbed = false;
    for (let span = 3; span >= 2; span -= 1) {
      if (index + span > heard.length) continue;
      const slice = heard.slice(index, index + span);
      let joined = slice.map((word) => word.text).join("");
      // "twenty" + "one", heard as two words, is the expected number 21.
      if (span === 2 && isTens(slice[0]!.text) && isUnit(slice[1]!.text)) {
        joined = String(Number(slice[0]!.text) + Number(slice[1]!.text));
      }
      if (expectedSet.has(joined) && !expectedSet.has(current.text)) {
        const confidences = slice.map((word) => word.confidence ?? 1);
        merged.push({
          text: joined,
          start: slice[0]!.start,
          end: slice[slice.length - 1]!.end,
          confidence: Math.min(...confidences),
        });
        index += span - 1;
        absorbed = true;
        break;
      }
    }
    if (!absorbed) merged.push(current);
  }
  return merged;
};

export type CompareOptions = {
  /** Tokens that must be heard exactly (names, product terms, numbers). */
  criticalTerms?: string[];
  /** Word-error rate above which the take is wrong however unsure the provider is. */
  maxWer?: number;
  /** Below this mean confidence even an exact match is only uncertain. */
  minMeanConfidence?: number;
  /** A differing word heard at or above this confidence is a mismatch. */
  confidentWord?: number;
  aliases?: Record<string, string>;
};

export const compareNarration = (
  expectedText: string,
  heard: HeardWord[],
  options: CompareOptions = {},
): NarrationComparison => {
  const aliases = options.aliases ?? {};
  const expectedTokens = normalizeForComparison(expectedText, aliases);
  // Align on the same normalised tokens used for the expected side, otherwise
  // spelling, case and punctuation differences count as word errors.
  // One provider word can normalise to several tokens ("1,000" or "e.g."), so
  // each token becomes its own entry; punctuation-only words disappear.
  const normalizedHeard: HeardWord[] = mergeCompoundWords(
    expectedTokens,
    heard.flatMap((word) => normalizeForComparison(word.text, aliases).map((text) => ({ ...word, text }))),
  );
  const heardTokens = normalizeForComparison(normalizedHeard.map((word) => word.text).join(" "), aliases);
  const ops = alignTokens(expectedTokens, normalizedHeard);
  const equal = ops.filter((op) => op.op === "equal").length;
  const substitutions = ops.filter((op) => op.op === "substitute").length;
  const deletions = ops.filter((op) => op.op === "delete").length;
  const insertions = ops.filter((op) => op.op === "insert").length;
  const wer = (substitutions + deletions + insertions) / Math.max(1, expectedTokens.length);

  const critical = (options.criticalTerms ?? []).flatMap((term) => normalizeForComparison(term, aliases));
  const missingTerms = [...new Set(critical.filter((term) => !heardTokens.includes(term)))];
  const matched = new Set(ops.filter((op) => op.op === "equal").map((op) => op.heard));
  const unexpectedTerms = [...new Set(heardTokens.filter((token) => !expectedTokens.includes(token) && !matched.has(token)))];

  const confidences = heard.filter((word) => typeof word.confidence === "number").map((word) => word.confidence!);
  const meanConfidence =
    confidences.length === 0 ? null : confidences.reduce((sum, value) => sum + value, 0) / confidences.length;
  const lowConfidenceWords = heard.filter((word) => (word.confidence ?? 1) < 0.6);

  const maxWer = options.maxWer ?? 0.34;
  const minMeanConfidence = options.minMeanConfidence ?? 0.5;
  const confidentWord = options.confidentWord ?? 0.75;
  // Only a disagreement the provider itself doubts can be called uncertain. An
  // omitted word has no confidence, so an omission is always a mismatch.
  const disagreements = ops.filter((op) => op.op !== "equal");
  const doubtful = disagreements.every((op) => op.heard !== null && op.confidence !== null && op.confidence < confidentWord);

  let status: NarrationComparison["status"] = "PASS";
  let reason: string | null = null;
  if (expectedTokens.length > 0 && heardTokens.length === 0) {
    status = "FAIL";
    reason = "NO_SPEECH";
  } else if (missingTerms.length > 0) {
    status = "FAIL";
    reason = "MISSING_CRITICAL_TERM";
  } else if (wer > maxWer) {
    status = "FAIL";
    reason = "SCRIPT_MISMATCH";
  } else if (equal === 0 && expectedTokens.length > 0) {
    status = "FAIL";
    reason = "SCRIPT_MISMATCH";
  } else if (disagreements.length > 0 && !doubtful) {
    // One confident wrong word, such as an added "not", changes the line.
    status = "FAIL";
    reason = "SCRIPT_MISMATCH";
  } else if (disagreements.length > 0 || (meanConfidence !== null && meanConfidence < minMeanConfidence)) {
    status = "UNCERTAIN";
    reason = "LOW_CONFIDENCE";
  }

  return {
    expectedTokens,
    heardTokens,
    ops,
    substitutions,
    deletions,
    insertions,
    wer: Number(wer.toFixed(4)),
    missingTerms,
    unexpectedTerms,
    meanConfidence: meanConfidence === null ? null : Number(meanConfidence.toFixed(4)),
    lowConfidenceWords,
    status,
    reason,
  };
};

export const diffForDisplay = (comparison: NarrationComparison): string =>
  comparison.ops
    .map((op) => {
      if (op.op === "equal") return op.heard ?? "";
      if (op.op === "substitute") return `[${op.expected} → ${op.heard}]`;
      if (op.op === "delete") return `[-${op.expected}]`;
      return `[+${op.heard}]`;
    })
    .join(" ");
