// Phase 3.6 acceptance evals: the page with real predictions and a real leaderboard. A real
// browser, server and PostgreSQL. Written from the roadmap checklist and the owner's rule that
// viewers are never inconvenienced. Needs TEST_DATABASE_URL and a browser (see BROWSER_EXE).
/* global document, getComputedStyle, innerWidth, MutationObserver, window */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { options, out, run, startMatch, wide } from './support.js';

const staticDir = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const dots = Array(6).fill(run(0));
// Buckets are written with a dash on the page and a hyphen in the API.
const bucket = (name) => new RegExp(`^${name.replace('-', '[-–]').replace('+', '\\+')}`);

const inPage = (page, check) => page.waitForFunction(check, undefined, { polling: 20 });

let browser;
before(async () => {
  if (!options.skip) browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

async function open(t, match, { width = 390, ...settings } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, ...settings });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://${match.origin}/?match=${match.id}`);
  await page.locator('.badge.Live').waitFor();
  const button = (name) => page.getByRole('button', { name }).first();
  const tab = (name) =>
    page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
  const shows = (text) => page.getByText(text).first().waitFor();
  async function signUp(name) {
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Email', { exact: true }).fill(`${match.id}-page-${name}@example.test`);
    await page.getByLabel('Password', { exact: true }).fill('password');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  }
  return { page, errors, button, tab, shows, signUp };
}

test('correctness: sign in from the card, lock, and see the points arrive', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const { page, errors, button, tab, shows, signUp } = await open(t, match);
  await tab('Predict');
  await button(bucket('0-5')).click();
  await button(/sign in to predict/i).click();
  await signUp('Asha');
  // The choice made before signing in is still there.
  assert.equal(await button(bucket('0-5')).getAttribute('aria-pressed'), 'true');
  await button(/lock prediction/i).click();
  await page
    .getByText(/locked/i)
    .first()
    .waitFor();
  const [stored] = await match.stored();
  assert.deepEqual([stored.over, stored.bucket, stored.status], [1, '0-5', 'pending']);

  await match.bowl(...dots);
  await shows(/\+?10 pts/);
  await tab('Leaderboard');
  await shows(/\bYou\b/);
  await page.reload();
  await tab('Leaderboard');
  await shows(/\bYou\b/);
  assert.deepEqual(errors, []);
});

test(
  'correctness: the card says when it locks, and closes in the last over',
  options,
  async (t) => {
    const match = await startMatch(t, { overs: 1, staticDir });
    const { page, button, tab, shows } = await open(t, match);
    await tab('Predict');
    await shows(/locks when over 1 starts/i);
    await match.bowl(wide); // Starts over 1, so the next one is innings 2, over 1.
    await shows(/2nd innings/i);
    await match.bowl(...dots);
    await match.bowl(run(0)); // The last over of the game has begun.
    await shows(/reopen when the next match starts/i);
    for (const name of ['0-5', '6-10', '11+']) {
      assert.ok(await button(bucket(name)).isDisabled(), `${name} while closed`);
    }
    await match.bowl(run(2)); // The wide made the target 2. Won: the next match starts.
    await shows(/locks when over 1 starts/i);
    await page
      .getByText(/match 2/i)
      .first()
      .waitFor();
  },
);

test('correctness: the timeline grows with every ball, newest first', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const { page } = await open(t, match);
  const rows = page.locator('#feed .delivery');
  await match.bowl(run(4));
  await rows.filter({ hasText: 'FOUR!' }).waitFor();
  await match.bowl(wide, out);
  await rows.first().filter({ hasText: 'OUT!' }).waitFor();
  assert.equal(await rows.count(), 3);
  await page.locator('#feed').getByText('Over 1 · 5 runs').waitFor();
  await match.bowl(...dots.slice(2), run(2)); // The last ball opens over 2.
  await page.locator('#feed').getByText('Over 2 · 2 runs').waitFor();
  assert.match(await rows.first().innerText(), /2 runs/);
  assert.equal(await rows.count(), 8);
});

test('correctness: ties, last match and other fans appear without a reload', options, async (t) => {
  const match = await startMatch(t, { overs: 1, staticDir });
  const names = ['Bea', 'Chen', 'Dev'];
  const fans = await match.signUp(3, (i) => names[i]);
  const { page, tab, shows } = await open(t, match);
  await tab('Leaderboard');
  await shows(/no points yet/i);
  await fans[0].predict(1, 1, '0-5');
  await fans[1].predict(1, 1, '0-5');
  await fans[2].predict(1, 1, '6-10');
  await match.bowl(...dots);
  await shows('Dev');
  const text = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
  assert.match(text, /#?1\b[^#]*Bea.*#?1\b[^#]*Chen.*#?3\b[^#]*Dev/);
  await match.bowl(run(1));
  await page
    .locator('.leaderboard')
    .getByText(/last match/i)
    .waitFor(); // The hero says it too.
  await shows('Bea');
  await shows(/no points yet/i);
});

test('edge: another tab and an expired session are explained, not hidden', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const { page, button, tab, shows, signUp } = await open(t, match);
  await tab('Predict');
  await button(/sign in to predict/i).click();
  await signUp('Bo');
  await shows('No predictions yet.'); // Loaded, so the page cannot know about the other tab.
  await button(bucket('0-5')).click();
  // The same fan locks something else in another tab first.
  const { rows } = await match.pool.query('SELECT id FROM users WHERE email = $1', [
    `${match.id}-page-bo@example.test`,
  ]);
  await match.store.createPrediction({
    userId: rows[0].id,
    matchId: match.id,
    innings: 1,
    over: 1,
    bucket: '11+',
  });
  await button(/lock prediction/i).click();
  await page
    .getByText(/locked/i)
    .first()
    .waitFor();
  await inPage(page, () =>
    [...document.querySelectorAll('.choices [aria-pressed="true"]')].some((e) =>
      e.textContent.startsWith('11'),
    ),
  );

  // The session ends while the page is open.
  await page.route('**/api/matches/*/predictions', (route) =>
    route.fulfill({ status: 401, json: { error: 'Invalid authentication token' } }),
  );
  await match.bowl(run(0));
  await button(bucket('0-5'))
    .click()
    .catch(() => {});
  const lock = button(/lock prediction/i);
  if (await lock.count()) await lock.click().catch(() => {});
  await shows(/session expired/i);
  await page.locator('.badge.Live').waitFor();
  await match.bowl(run(4));
  await page.locator('.score strong:text-is("4/0")').first().waitFor();
});

test('edge: a failing leaderboard never touches the score', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const real = match.store.getLeaderboard;
  match.store.getLeaderboard = () => Promise.reject(new Error('down'));
  const { page, errors, tab, shows } = await open(t, match);
  await tab('Leaderboard');
  await match.bowl(run(4), run(1));
  await page.locator('.score strong:text-is("5/0")').first().waitFor();
  assert.equal(await page.locator('.badge.Live').count(), 1);
  match.store.getLeaderboard = real;
  await match.bowl(...Array(4).fill(run(0)));
  const [fan] = await match.signUp(1, () => 'Later');
  await fan.predict(1, 2, '0-5');
  await match.bowl(...dots);
  await shows('Later');
  assert.deepEqual(errors, []);
});

test('edge: the score animates once a change and not without one', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const { page, tab } = await open(t, match);
  await page.evaluate(() => {
    window.pops = 0;
    document.addEventListener('animationstart', (event) => {
      if (event.target.closest('.score')) window.pops += 1;
    });
  });
  await match.bowl(run(4));
  await inPage(page, () => window.pops === 1);
  await match.bowl(run(0)); // Same score.
  await tab('Scorecard');
  await tab('Live');
  // A silent replacement and a real reconnect.
  for (const socket of match.hub.wss.clients) socket.close();
  await page.locator('.badge.Reconnecting').waitFor();
  await page.locator('.badge.Live').waitFor();
  assert.equal(await page.evaluate(() => window.pops), 1);
  await match.bowl(run(6));
  await inPage(page, () => window.pops === 2);
});

test('edge: small screens, long and hostile names, and reduced motion', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const names = ['N'.repeat(80), '<img src=x onerror=window.hacked=1>'];
  const fans = await match.signUp(2, (i) => names[i]);
  for (const fan of fans) await fan.predict(1, 1, '0-5');
  await match.bowl(...dots);
  const { page, tab, shows } = await open(t, match, { width: 320, reducedMotion: 'reduce' });
  for (const name of ['Leaderboard', 'Predict', 'Live']) {
    await tab(name);
    if (name === 'Leaderboard') await shows('<img src=x');
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), name);
  }
  assert.equal(await page.evaluate(() => window.hacked), undefined);
  const animation = await page.evaluate(
    () => getComputedStyle(document.querySelector('.score strong')).animationName,
  );
  assert.equal(animation, 'none');
});

test('end to end: a fan follows two matches without touching reload', options, async (t) => {
  const match = await startMatch(t, { overs: 1, maxWickets: 2, staticDir });
  const [rival] = await match.signUp(1, () => 'Rival');
  const { page, errors, button, tab, shows, signUp } = await open(t, match);
  await page.evaluate(() => {
    window.statuses = [];
    new MutationObserver(() => {
      const text = document.querySelector('.badge')?.textContent;
      if (text !== window.statuses.at(-1)) window.statuses.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await tab('Predict');
  await button(/sign in to predict/i).click();
  await signUp('Cy');
  await button(bucket('6-10')).click();
  await button(/lock prediction/i).click();
  await page
    .getByText(/locked/i)
    .first()
    .waitFor();
  await rival.predict(1, 1, '0-5');
  await match.bowl(...dots); // Cy 3, Rival 10
  await shows(/\+?3 pts/);
  await button(bucket('0-5')).click();
  await button(/lock prediction/i).click();
  await inPage(page, () => /locked/i.test(document.querySelector('.prediction').textContent));
  await match.bowl(run(1)); // Won on the first ball: that over is void.
  await shows(/void/i);
  await tab('Leaderboard');
  await page
    .locator('.leaderboard')
    .getByText(/last match/i)
    .waitFor(); // The hero says it too.
  await shows('Rival');
  await tab('Predict');
  await button(bucket('0-5')).click();
  await button(/lock prediction/i).click();
  await inPage(page, () => /locked/i.test(document.querySelector('.prediction').textContent));
  await match.bowl(out, ...dots.slice(1));
  await tab('Leaderboard');
  await inPage(page, () => /You[^]*10/.test(document.querySelector('main').innerText));

  const rows = await match.stored();
  assert.deepEqual(
    rows.filter((row) => row.fan !== rival.id).map((r) => [r.game, r.status, r.points]),
    [
      [1, 'scored', 3],
      [1, 'void', null],
      [2, 'scored', 10],
    ],
  );
  assert.deepEqual(await page.evaluate(() => window.statuses.filter((s) => s !== 'Live')), []);
  assert.equal(await page.evaluate(() => localStorage.getItem('krik-picks-demo')), null);
  assert.deepEqual(errors, []);
});
