import { parse } from 'yaml';

export type DeckMeta = {
  title: string;
  description?: string;
  tags: string[];
  duration?: number;
  level?: number;
  event?: string;
  date?: string;
  lang?: string;
};

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** Returns null unless the text opens with front matter that has `remarp: true`. */
export function parsePresentationMd(text: string): DeckMeta | null {
  const match = FRONT_MATTER.exec(text.replace(/^﻿/, ''));
  if (!match) return null;
  let doc: unknown;
  try {
    doc = parse(match[1]);
  } catch {
    return null;
  }
  if (typeof doc !== 'object' || doc === null) return null;
  const fm = doc as Record<string, unknown>;
  if (fm.remarp !== true) return null;

  const blocks = Array.isArray(fm.blocks) ? fm.blocks : [];
  const tags = blocks.flatMap((b) => {
    const t = typeof b === 'object' && b !== null ? str((b as Record<string, unknown>).title) : undefined;
    return t ? [t] : [];
  });

  const date = fm.date instanceof Date ? fm.date.toISOString().slice(0, 10) : str(fm.date);
  return {
    title: str(fm.title) ?? '',
    description: str(fm.description),
    tags,
    duration: num(fm.duration),
    level: num(fm.level),
    event: str(fm.event),
    date,
    lang: str(fm.lang),
  };
}
