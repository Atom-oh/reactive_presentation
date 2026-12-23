/**
 * Whether a caption model's answer may be shown. A port of TTOBAK's validateInterpretation and
 * validateCaptionCorrection (backend/internal/service/translate.go and translate_caption.go),
 * without their slide terms, which Remarp does not send.
 */
import type { Language } from './translate-text.js';

/** Labels a model may put before the answer instead of answering. "Here is" alone is ordinary speech. */
const META_PREFIXES = [
  'translation:', 'translated text:', 'translation result:', 'english translation:', 'korean translation:',
  'here is the translation', "here's the translation", 'here is the translated', "here's the translated",
  'here is your translation', "here's your translation",
  '번역:', '번역 결과:', '번역문:', '통역:',
];
/** A Latin-only name or acronym may stay as spoken; an echoed sentence may not. */
const KEPT_LATIN_WORDS = 4;

/** Every answer: no label, no echo of the request, nothing far longer than what was said (in bytes). */
function isPlain(source: string, output: string): boolean {
  const lower = output.trim().toLowerCase();
  return !META_PREFIXES.some((prefix) => lower.startsWith(prefix))
    && !lower.startsWith('{') && !lower.includes('current_segment') && !lower.includes('previous_segments')
    && Buffer.byteLength(output) <= 4 * Buffer.byteLength(source) + 200;
}

const letters = (text: string) => text.match(/\p{L}/gu) ?? [];
const HANGUL = /\p{sc=Hangul}/u;
const HAN = /\p{sc=Han}/u;
const KANA = /[\p{sc=Hiragana}\p{sc=Katakana}]/u;
const LATIN = /\p{sc=Latin}/u;
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{Nd}]+/u).filter(Boolean);

function keptAsSpoken(source: string, output: string): boolean {
  if (!letters(source).every((letter) => LATIN.test(letter))) return false;
  const kept = words(output), said = new Set(words(source));
  return kept.length <= KEPT_LATIN_WORDS && kept.every((word) => said.has(word));
}

/** Whether `output` can be a translation of `source` into `target`. */
export function isTranslation(source: string, output: string, target: Language): boolean {
  if (!isPlain(source, output)) return false;
  const all = letters(output);
  if (!all.length) return true; // numbers, punctuation
  const share = (script: RegExp) => all.filter((letter) => script.test(letter)).length / all.length;
  const hangul = share(HANGUL), cjk = share(HAN) + share(KANA);
  switch (target) {
    case 'ko': return hangul >= 0.3 || keptAsSpoken(source, output);
    case 'en': return hangul <= 0.1 && cjk <= 0.1;
    case 'ja': return hangul <= 0.1 && (cjk > 0 || keptAsSpoken(source, output));
    case 'zh': return hangul <= 0.1 && (share(HAN) > 0 || keptAsSpoken(source, output));
  }
}

/** The shares of Hangul, Han, kana and Latin among the letters; a translation changes them, a correction does not. */
function scriptMix(text: string): number[] {
  const all = letters(text);
  return [HANGUL, HAN, KANA, LATIN].map((script) => all.filter((letter) => script.test(letter)).length / (all.length || 1));
}

/** Whether `output` is a light edit of `source`: the same language, and a length that a fixed word explains. */
export function isCorrection(source: string, output: string): boolean {
  if (!isPlain(source, output)) return false;
  const after = scriptMix(output);
  if (scriptMix(source).some((share, i) => Math.abs(share - after[i]) > 0.3)) return false;
  if (letters(source).length && !letters(output).length) return false;
  const before = [...source.trim()].length, now = [...output.trim()].length;
  return now * 2 >= before && now <= before + Math.floor(before / 2) + 8;
}
