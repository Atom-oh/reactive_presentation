import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import { defaultThemeSlug, themes } from '../astryx-themes';

// Remarp's light surfaces and state pairs, shared by all standalone pages.
const accent = '#2454d6';
const selectedText = '#1d43ad';
const ink = '#182336';
const secondary = '#536279';
const muted = '#eef1f6';
const success = '#146347';
const warning = '#894a0b';
const error = '#ad303c';

export default {
  ...themes[defaultThemeSlug].tokens,
  '--color-accent': accent,
  '--color-accent-muted': accent + '33',
  '--color-background-body': '#f5f7fa',
  '--color-background-muted': muted,
  '--color-background-inverted': ink,
  '--color-text-primary': ink,
  '--color-text-secondary': secondary,
  '--color-text-disabled': secondary,
  '--color-text-accent': accent,
  '--color-text-info': selectedText,
  '--color-text-success': success,
  '--color-text-warning': warning,
  '--color-text-error': error,
  '--color-border': '#dde3ec',
  '--color-border-emphasized': '#c2ccda',
  '--color-border-control': '#7c899d',
  '--color-background-blue': '#e8efff',
  '--color-border-blue': '#b8cbfa',
  '--color-text-blue': selectedText,
  '--color-background-gray': muted,
  '--color-border-gray': '#dde3ec',
  '--color-text-gray': secondary,
  '--color-background-green': '#e5f6ed',
  '--color-border-green': '#abdcc5',
  '--color-text-green': success,
  '--color-background-orange': '#fff3df',
  '--color-border-orange': '#efcd9b',
  '--color-text-orange': warning,
  '--color-background-red': '#fdecef',
  '--color-border-red': '#efb9c1',
  '--color-text-red': error,
};
