/**
 * Normalizes and deduplicates a list of validation rule strings.
 * Exact duplicate removal after normalization; returns unique rules + count removed.
 */

export function deduplicateRules(rules) {
  const seen    = new Map();  // normalized → original
  const unique  = [];
  let duplicateCount = 0;

  for (const rule of rules) {
    const norm = normalize(rule);
    if (!norm) continue;
    if (seen.has(norm)) {
      duplicateCount++;
    } else {
      seen.set(norm, rule);
      unique.push(rule);
    }
  }

  return { unique, duplicateCount };
}

function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")   // remove punctuation
    .replace(/\s+/g, " ")            // collapse whitespace
    .trim();
}
