import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../lib/dashboard-pptx/${name}`, import.meta.url), 'utf8');
const html = read('pptx.html');
const js = read('pptx.js');
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);

describe('PPTX page', () => {
  it('has every element its script and its labels name, once', () => {
    expect(new Set(ids).size).toBe(ids.length);
    const used = [
      ...[...js.matchAll(/(?:\$|\bclick|\bask)\('([^']+)'/g)].map(m => m[1]),
      ...[...html.matchAll(/\s(?:for|aria-labelledby|aria-describedby)="([^"]+)"/g)].flatMap(m => m[1].split(' ')),
    ];
    expect(used.length).toBeGreaterThan(40);
    expect(used.filter(id => !ids.includes(id))).toEqual([]);
  });

  it('writes what a file contains as text only', () => {
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|setHTML/);
  });

  it('runs under the dashboard policy: no inline script or style, nothing from elsewhere', () => {
    expect(html).not.toMatch(/\son\w+=|\sstyle=|<style|<script(?![^>]*\ssrc=)/i);
    expect([...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map(m => m[1]).sort()).toEqual(['dashboard.css', 'pptx.css', 'pptx.js']);
  });

  it('explains every refusal of the API that a user can meet', () => {
    const routes = ['routes.ts', 'run.ts', 'publish.ts', 'jobs.ts'].map(name => readFileSync(new URL(`../api/src/pptx/${name}`, import.meta.url), 'utf8')).join('\n');
    const codes = new Set([...routes.matchAll(/new HttpError\(\d+, '([a-z_]+)'/g)].map(m => m[1]));
    const known = js.slice(js.indexOf('const messages'), js.indexOf('const explain'));
    expect([...codes].filter(code => !known.includes(`  ${code}:`))).toEqual([]);
  });
});
