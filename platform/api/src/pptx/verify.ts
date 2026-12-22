import { HttpError } from '../http-error.js';

/**
 * The last check before converted files become public. The conversion function reads untrusted documents, so its
 * output is treated as untrusted too: whatever it wrote, a page that passes here can only show text, shapes and
 * its own pictures, and runs no script but the framework's own file.
 *
 * It accepts what the converter writes (converter/app/document_html.py) and nothing more, so a tag or attribute
 * that a newer converter adds has to be added here. test/pptx-verify.test.ts runs the real converter against it.
 */
const refuse = (what: string) => new HttpError(422, 'unsafe_output', `converted deck refused: ${what}`);

const words = (text: string) => new Set(text.split(' '));
const SHAPES = words('svg g path rect circle ellipse line polyline polygon text tspan defs linearGradient radialGradient stop clipPath');
const TAGS = words('div section img p span br h2 table colgroup col tbody tr td');
const HTML_ATTRIBUTES = words('class style id alt role aria-label aria-hidden colspan rowspan data-fit data-rp-block data-rp-title '
  + 'data-hide-chrome data-rp-id data-hidden');
// svg_clean.py's PRESENTATION and GEOMETRY, and what the converter's own shapes and charts use.
const SVG_ATTRIBUTES = words('xmlns role aria-label aria-hidden style fill fill-opacity fill-rule stroke stroke-width stroke-opacity '
  + 'stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity color clip-path clip-rule display '
  + 'visibility overflow stop-color stop-opacity font-family font-size font-weight font-style text-anchor letter-spacing '
  + 'dominant-baseline id class x y x1 y1 x2 y2 cx cy r rx ry fx fy dx dy width height viewBox preserveAspectRatio points transform '
  + 'gradientUnits gradientTransform spreadMethod offset clipPathUnits d href');
const IMAGE = /^images\/[0-9a-f]{64}\.(?:png|jpg|jpeg|gif|svg)$/;
const LOCAL = /^#[\w.-]+$/;
const TOKEN = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z][a-zA-Z0-9:-]*(?:="[^"<>]*")?)*)\s*(\/?)>|[^<]+/y;
const ATTRIBUTE = /([a-zA-Z][a-zA-Z0-9:-]*)(?:="([^"<>]*)")?/g;

const NAMED: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'", '&#39;': "'" };
/** Only the entities Python's html.escape writes; any other could hide a word from the checks below. */
function decode(value: string): string {
  const plain = value.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, found => NAMED[found]);
  if (/&/.test(value.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, ''))) throw refuse('entity');
  return plain;
}

/** Declarations that load, import or escape nothing. */
function checkCss(css: string): void {
  const rest = css.replace(/url\(\s*#[\w.-]+\s*\)/g, '');
  if (/[\\@<]|\/\*|url\s*\(|image(?:-set)?\s*\(|src\s*\(|expression|javascript|behavior|-moz-binding/i.test(rest)) throw refuse('style');
}

function checkTokens(text: string, visit: (tag: string, closing: boolean, attributes: [string, string][]) => void): void {
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (!match) throw refuse(`markup at ${at}`);
    const [, closing, tag, raw] = match;
    if (!tag) continue;
    visit(tag, closing === '/', [...raw.matchAll(ATTRIBUTE)].map(([, name, value]) => [name, value ?? '']));
  }
}

function checkAttribute(name: string, value: string, allowed: Set<string>): void {
  if (!allowed.has(name)) throw refuse(`attribute ${name}`);
  if (name === 'style') checkCss(decode(value));
  else if (name === 'href' && !LOCAL.test(value)) throw refuse('link');
  else if (name === 'xmlns' && value !== 'http://www.w3.org/2000/svg') throw refuse('namespace');
  // Presentation attributes are CSS too. Decoded first, so an entity cannot hide a url().
  else if (allowed === SVG_ATTRIBUTES && name !== 'aria-label') checkCss(decode(value));
}

/** An SVG picture as svg_clean.py writes it: no script, no event handler, no outside reference. */
export function checkSvg(svg: string): void {
  const text = svg.replace(/<style>([^<]*)<\/style>/g, (_, css: string) => {
    checkCss(decode(css));
    return '';
  });
  let first = true;
  checkTokens(text, (tag, closing, attributes) => {
    if (first && (tag !== 'svg' || closing)) throw refuse('svg root');
    first = false;
    if (!SHAPES.has(tag) && tag !== 'title' && tag !== 'desc') throw refuse(`svg element ${tag}`);
    for (const [name, value] of attributes) checkAttribute(name, value, SVG_ATTRIBUTES);
  });
  if (first) throw refuse('svg root');
}

const HEAD = new RegExp('^<!DOCTYPE html>\\n<html lang="ko" data-rp-format="1" data-rp-fw="4\\.0" data-rp-modules="nav pen">\\n<head>\\n'
  + '<meta charset="utf-8">\\n<meta name="generator" content="remarp">\\n<title>([^<>]*)</title>\\n'
  + '<link rel="stylesheet" href="_fw/4\\.0/theme\\.css">\\n<style>([^<]*)</style>\\n'
  + '<script src="_fw/4\\.0/remarp\\.js"></script>\\n</head>\\n<body>\\n');
const TAIL = '</body>\n</html>';

/** The published page. Returns the pictures it shows. */
export function checkPage(html: string): Set<string> {
  const head = HEAD.exec(html);
  if (!head || !html.trimEnd().endsWith(TAIL)) throw refuse('page frame');
  // The framework writes the title into the presenter window as HTML.
  if (/[<>]/.test(decode(head[1]))) throw refuse('title');
  checkCss(head[2]);
  const images = new Set<string>();
  let slides = 0;
  checkTokens(html.slice(head[0].length, html.trimEnd().length - TAIL.length), (tag, closing, attributes) => {
    const shape = SHAPES.has(tag);
    if (!shape && !TAGS.has(tag)) throw refuse(`element ${tag}`);
    if (closing) return;
    if (tag === 'section') slides++;
    for (const [name, value] of attributes) {
      if (tag === 'img' && name === 'src') {
        if (!IMAGE.test(value)) throw refuse('image');
        images.add(value);
      } else {
        checkAttribute(name, value, shape ? SVG_ATTRIBUTES : HTML_ATTRIBUTES);
        // Speaker notes never leave the private job.
        if (name === 'class' && /\bnotes\b/i.test(value)) throw refuse('notes');
      }
    }
  });
  if (!slides) throw refuse('no slides');
  return images;
}

export const isImagePath = (path: string) => IMAGE.test(path);
