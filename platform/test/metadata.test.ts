import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parsePresentationMd } from '../api/src/metadata.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

describe('parsePresentationMd', () => {
  const m = parsePresentationMd(fixture('claude-code-fsi._presentation.md'));
  it('reads core fields', () => {
    expect(m?.title).toBe('Claude Code for FSI: 5호망 단말에서 AI 코딩 에이전트를 안전하게');
    expect(m?.duration).toBe(90);
    expect(m?.level).toBe(300);
    expect(m?.lang).toBe('ko');
    expect(m?.event).toBe('하나증권 Claude Code for FSI 세션');
  });
  it('keeps date as a string', () => {
    expect(m?.date).toBe('2026-10-19');
  });
  it('uses block titles as tags', () => {
    expect(m?.tags[0]).toBe('규제: 세 개의 문과 선행 사례');
    expect(m?.tags.length).toBeGreaterThan(1);
  });
  it('returns null without remarp front matter', () => {
    expect(parsePresentationMd('# no front matter')).toBeNull();
    expect(parsePresentationMd('---\ntitle: x\n---\nbody')).toBeNull();
    expect(parsePresentationMd('---\n: : [\n---\n')).toBeNull();
  });
});
