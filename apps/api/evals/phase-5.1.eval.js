// Phase 5.1 acceptance evals: the design system, seen in a real browser. Written from the
// roadmap checklist. Needs a browser (see BROWSER_EXE), but no database.
/* global document, getComputedStyle, MutationObserver, window */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import {
  lowContrast,
  luminance,
  noSidewaysScroll,
  settled,
  staticDir,
  useBrowser,
} from './browser.js';
import { startServer } from './support.js';

const options = { timeout: 90_000 };
const open = useBrowser();
const source = new URL('../../web/src/', import.meta.url);
const TABS = ['Live', 'Scorecard', 'Predict', 'Leaderboard', 'Fan chat'];
const themeButton = (page) => page.getByRole('button', { name: /switch to (dark|light) theme/i });

async function start(t, settings) {
  const server = await startServer(t, { staticDir });
  for (let i = 0; i < 9; i += 1) await server.bowl();
  await server.bowl('demo', { kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: true });
  await server.bowl('demo', { kind: 'legal', totalRuns: 4, batterRuns: 4, wicket: false });
  await server.bowl('demo', { kind: 'wide', totalRuns: 1, batterRuns: 0, wicket: false });
  const url = `http://${server.origin}/?match=demo`;
  const opened = await open(t, url, settings);
  await opened.page.locator('.badge.Live').waitFor();
  return { ...server, ...opened, url };
}

test('correctness: the page follows the system theme, also when it changes', options, async (t) => {
  const { page } = await start(t, { colorScheme: 'dark' });
  assert.ok((await luminance(page)) < 60, 'dark page');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => {
    const parts = getComputedStyle(document.documentElement).backgroundColor.match(/[\d.]+/g);
    return Number(parts[0]) > 200;
  });
});

test(
  'correctness: the button switches the theme and the choice outlives a reload',
  options,
  async (t) => {
    const { page, errors } = await start(t, { colorScheme: 'light' });
    await themeButton(page).click();
    await settled(page);
    assert.ok((await luminance(page)) < 60, 'dark after the click');
    await page.reload();
    await page.locator('.badge.Live').waitFor();
    assert.ok((await luminance(page)) < 60, 'dark after a reload on a light system');
    await themeButton(page).focus();
    await page.keyboard.press('Enter');
    await settled(page);
    assert.ok((await luminance(page)) > 200, 'light again, by keyboard');
    assert.deepEqual(errors, []);
  },
);

for (const colorScheme of ['light', 'dark']) {
  test(`correctness: all text is readable in the ${colorScheme} theme`, options, async (t) => {
    const { page } = await start(t, { colorScheme, reducedMotion: 'reduce' });
    for (const name of TABS) {
      await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
      await settled(page);
      const { checked, found } = await lowContrast(page);
      // Proves that text was found at all. The smallest screens have little over ten.
      assert.ok(checked >= 10, `${name}: only ${checked} texts were checked`);
      assert.deepEqual(found, [], `${name} (${colorScheme})`);
    }
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('dialog').waitFor();
    assert.deepEqual((await lowContrast(page)).found, [], `account (${colorScheme})`);
  });
}

test('edge: the first paint already has the chosen theme', options, async (t) => {
  const { context, url } = await start(t, { colorScheme: 'light' });
  await context.addInitScript(() => {
    localStorage.setItem('krik-theme', 'dark');
    window.themes = [];
    const note = () => window.themes.push(document.documentElement.dataset.theme);
    new MutationObserver(note).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  });
  const page = await context.newPage();
  // The app itself never arrives, so only what the page does before it counts.
  await page.route('**/assets/*.js', (route) => route.abort());
  await page.goto(url);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.ok((await luminance(page)) < 60);
  assert.ok(!(await page.evaluate(() => window.themes)).includes('light'));
});

test(
  'edge: a broken stored theme and blocked storage leave the page working',
  options,
  async (t) => {
    const { context, url } = await start(t, { colorScheme: 'dark' });
    const junk = await context.newPage();
    await junk.addInitScript(() => localStorage.setItem('krik-theme', '{"not":"a theme"'));
    await junk.goto(url);
    await junk.locator('.badge.Live').waitFor();
    assert.ok((await luminance(junk)) < 60, 'the system theme is used');

    const blocked = await context.newPage();
    const errors = [];
    blocked.on('pageerror', (error) => errors.push(error.message));
    await blocked.addInitScript(() => {
      for (const name of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(window, name, {
          get() {
            throw new Error('blocked');
          },
        });
      }
    });
    await blocked.goto(url);
    await blocked.locator('.badge.Live').waitFor();
    await themeButton(blocked).click();
    await settled(blocked);
    assert.ok((await luminance(blocked)) > 200, 'the button works without storage');
    assert.deepEqual(errors, []);
  },
);

test(
  'edge: nothing scrolls sideways on any tab, at any width, in the dark theme',
  options,
  async (t) => {
    const { page } = await start(t, { colorScheme: 'dark' });
    for (const name of TABS) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
      await noSidewaysScroll(page);
    }
  },
);

test('edge: reduced motion stops every animation', options, async (t) => {
  const { page, bowl } = await start(t, { reducedMotion: 'reduce' });
  await bowl('demo', { kind: 'legal', totalRuns: 6, batterRuns: 6, wicket: false });
  await page.locator('.recent .six').waitFor();
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await bowl('demo', { kind: 'legal', totalRuns: 6, batterRuns: 6, wicket: false });
  await page.waitForFunction(() => document.getAnimations().length > 0);
});

// The rules of the stylesheets, without comments and pictures.
async function readStyles() {
  const files = (await readdir(source, { recursive: true })).filter((f) => f.endsWith('.css'));
  const sheets = await Promise.all(
    files.map(async (file) => {
      const css = await readFile(new URL(file.replaceAll('\\', '/'), source), 'utf8');
      return [file, css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\([^)]*\)/g, '')];
    }),
  );
  return {
    palette: sheets.filter(([file]) => /tokens/.test(file)),
    rules: sheets
      .filter(([file]) => !/tokens/.test(file))
      .map(([, css]) => css)
      .join('\n'),
  };
}

test('correctness: spacing and type come from their scales', options, async () => {
  const { palette, rules } = await readStyles();
  const steps = [...palette[0][1].matchAll(/--space-\d+:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(steps.length >= 6);
  assert.deepEqual(
    steps.filter((px) => px % 4 !== 0),
    [],
    'a 4 px base',
  );
  const spacing = rules.match(/\b(?:margin|padding|gap)[\w-]*:[^;]+;/g);
  // A few optical corrections of single pixels are allowed; a second scale is not.
  const raw = spacing.filter((line) =>
    /\d*\.?\d+px/.test(line.replace(/(?<![\d.])0px|100% - \d+px/g, '')),
  );
  assert.ok(raw.length <= spacing.length * 0.08, raw.join('\n'));
  assert.deepEqual(
    rules.match(/font-(?:size|weight|family):(?!\s*(?:var|inherit|clamp))[^;]+;/g),
    null,
  );
});

test('correctness: screens share the components and one icon set', options, async () => {
  const files = (await readdir(source)).filter((file) => file.endsWith('.jsx'));
  assert.ok(files.includes('ui.jsx'));
  const code = new Map();
  for (const file of files) code.set(file, await readFile(new URL(file, source), 'utf8'));
  const users = [...code].filter(([, text]) => /from '\.\/ui(\.jsx)?'/.test(text));
  assert.ok(users.length >= 5, 'most screens are built from ui.jsx');
  for (const [file, text] of code) {
    if (file === 'ui.jsx') continue;
    assert.doesNotMatch(
      text,
      /<section[^>]*className=["'{`]+\s*panel/,
      `${file} has a panel of its own`,
    );
    assert.doesNotMatch(text, />\s*Try again\s*</, `${file} has a retry button of its own`);
    // Sizes come from the tokens, so an icon looks the same wherever it is used.
    const icons = [...text.matchAll(/import \{([^}]*)\} from 'lucide-react'/g)]
      .flatMap((m) => m[1].split(','))
      .map((name) => name.trim())
      .filter(Boolean);
    for (const icon of icons) {
      assert.doesNotMatch(
        text,
        new RegExp(`<${icon}\\b[^>]*\\b(size|width|height)=`),
        `${file}: ${icon}`,
      );
    }
    assert.doesNotMatch(text, /from '(?!lucide-react)[^']*icons?[^']*'/i, file);
  }
});

test('end to end: every colour comes from the palette', options, async () => {
  const { palette, rules } = await readStyles();
  assert.equal(palette.length, 1, 'one palette file');
  const raw = rules.match(
    /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch)a?\([^v)]*\)|:\s*(?:white|black)\b/gi,
  );
  assert.deepEqual(raw, null);
  // Every variable the styles use is defined somewhere, so no value silently falls away.
  const all = palette[0][1] + rules;
  const defined = new Set(all.match(/--[\w-]+(?=\s*:)/g));
  const used = new Set([...all.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
  assert.deepEqual(
    [...used].filter((name) => !defined.has(name)),
    [],
  );
});
