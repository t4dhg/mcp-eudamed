import { EudamedError } from '../errors.js';
// Letters that Unicode does not decompose into a base letter plus a diacritic.
const folds: Record<string, string> = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ı: 'i',
  ħ: 'h',
  ς: 'σ',
};
const foldPattern = new RegExp(`[${Object.keys(folds).join('')}]`, 'g');

/** Case-, accent- and whitespace-insensitive form used for both indexing and queries. */
export function normalizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(foldPattern, (letter) => folds[letter])
    .replace(/\s+/g, ' ')
    .trim();
}

/** Words shorter than this match whole: a one-letter prefix matches most of the file. */
export const minPrefixLength = 3;
export const maxKeywordTokens = 12;

/**
 * Build an FTS5 MATCH expression from free text: every word must match, each as a prefix (words
 * under three characters as whole words). Only letters and digits survive, so user input can
 * never inject FTS5 operators. Returns null when no word remains.
 */
export function ftsMatchQuery(keywords: string, columns: readonly string[] = []): string | null {
  const tokens = normalizeText(keywords).match(/[\p{L}\p{N}]+/gu);
  if (!tokens) return null;
  if (tokens.length > maxKeywordTokens)
    throw new EudamedError(
      'SCHEMA',
      `Keywords hold ${tokens.length} words; use at most ${maxKeywordTokens}, the most distinctive ones.`,
    );
  const query = tokens
    .map((token) => (token.length < minPrefixLength ? `"${token}"` : `"${token}"*`))
    .join(' AND ');
  return columns.length ? `{${columns.join(' ')}} : (${query})` : query;
}
