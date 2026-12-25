// Phase 5.3 acceptance evals: the page reacts to the match, explains every state and works
// without a mouse, a screen or motion. A real browser, server and hub with an in-memory match.
// Written from the roadmap checklist. Needs a browser (see BROWSER_EXE), but no database.
/* global document, getComputedStyle, innerHeight, MutationObserver, window */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { applyDelivery } from '../src/engine.js';
import { staticDir, useBrowser } from './browser.js';
import { createStore, out, run, startServer, until, wide } from './support.js';

const options = { timeout: 90_000 };
const open = useBrowser();
const nav = (page, name) => page.getByRole('navigation').getByRole('button', { name, exact: true });
const live = (page) => page.locator('.badge.Live').waitFor();
const score = (page, value) => page.locator(`.score strong:text-is("${value}")`).first().waitFor();

async function start(t, { settings, screen, balls = 1, ...server } = {}) {
  const running = await startServer(t, { staticDir, ...server });
  for (let i = 0; i < balls; i += 1) await running.bowl();
  const url = `http://${running.origin}/?match=demo${screen ? `&screen=${screen}` : ''}`;
  const opened = await open(t, url, settings);
  return { ...running, ...opened, url };
}

async function comesToRest(condition, ms = 6000) {
  for (const end = Date.now() + ms; !(await condition()); await delay(50)) {
    assert.ok(Date.now() < end, 'it never came to rest');
  }
}

// Records every text that appears on the page or in a live region, however briefly.
const record = (page) =>
  page.evaluate(() => {
    window.seen = [];
    window.said = [];
    const regions = () =>
      [
        ...document.querySelectorAll(
          '[aria-live="polite"],[aria-live="assertive"],[role="status"],[role="alert"]',
        ),
      ]
        .map((e) => e.textContent.trim())
        .join(' | ');
    let last = regions();
    new MutationObserver(() => {
      window.seen.push(document.querySelector('.hero')?.textContent ?? '');
      const now = regions();
      if (now !== last) window.said.push(now);
      last = now;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
const count = (page, pattern) =>
  page.evaluate(
    (source) =>
      window.seen.filter(
        (text, i) =>
          new RegExp(source).test(text) && !new RegExp(source).test(window.seen[i - 1] ?? ''),
      ).length,
    pattern,
  );

test(
  'correctness: four, six and wicket are celebrated, each in its own way',
  options,
  async (t) => {
    const { page, bowl } = await start(t);
    await live(page);
    const looks = [];
    for (const [ball, word, total] of [
      [run(4), /^four!?$/i, '5/0'],
      [run(6), /^six!?$/i, '11/0'],
      [out, /^wicket!?$/i, '11/1'],
    ]) {
      await bowl('demo', ball);
      await score(page, total); // The number never waits for the show.
      const party = page.locator('.hero').getByText(word).filter({ visible: true }).first();
      await party.waitFor({ timeout: 1500 });
      looks.push(
        await party.evaluate((e) => {
          let node = e;
          while (
            getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)' &&
            getComputedStyle(node).backgroundImage === 'none' &&
            node.parentElement
          )
            node = node.parentElement;
          const style = getComputedStyle(node);
          return `${style.backgroundColor} ${style.backgroundImage} ${getComputedStyle(e).color}`;
        }),
      );
      await party.waitFor({ state: 'hidden', timeout: 5000 });
    }
    assert.equal(new Set(looks).size, 3, looks.join('\n'));
  },
);

test('correctness: the score, a four, a six and a wicket each move', options, async (t) => {
  const { page, bowl } = await start(t);
  await live(page);
  // What runs inside the scoreboard: in the score, and in the drawing of the celebration.
  const moving = () =>
    page.evaluate(() => {
      const names = (selector) =>
        document
          .getAnimations()
          .filter((a) => a.effect.target?.closest('.hero')?.contains(a.effect.target))
          .filter((a) => a.effect.target.closest(selector))
          .map((a) => a.animationName)
          .sort()
          .join();
      return { score: names('.score strong'), drawing: names('[aria-hidden="true"] svg') };
    });
  const still = await moving();
  assert.deepEqual(still, { score: '', drawing: '' }, 'nothing moves before a ball');
  const drawings = [];
  for (const [ball, total] of [
    [run(4), '5/0'],
    [run(6), '11/0'],
    [out, '11/1'],
  ]) {
    await bowl('demo', ball);
    await score(page, total);
    const now = await moving();
    assert.ok(now.score, `the score moves for ${total}`);
    assert.ok(now.drawing, `the celebration moves for ${total}`);
    drawings.push(now.drawing);
    await comesToRest(async () => !(await moving()).drawing);
  }
  assert.equal(new Set(drawings).size, 3, drawings.join(' / '));
  await bowl('demo', run(2));
  await score(page, '13/1');
  await page.locator('.hero').getByText('+2', { exact: true }).waitFor();
});

test(
  'edge: runs off a no-ball or wide are no four, and two fours show twice',
  options,
  async (t) => {
    const { page, bowl } = await start(t);
    await live(page);
    await record(page);
    await bowl('demo', { kind: 'wide', totalRuns: 4, batterRuns: 0, wicket: false });
    await score(page, '5/0');
    await delay(400);
    assert.equal(await count(page, 'Four!'), 0);
    await bowl('demo', run(4));
    await page.locator('.hero').getByText(/four/i).filter({ visible: true }).first().waitFor();
    await page.waitForFunction(
      () => !/FOUR/.test(document.querySelector('.hero').innerText),
      undefined,
      { timeout: 6000 },
    );
    await bowl('demo', run(4));
    await page.locator('.hero').getByText(/four/i).filter({ visible: true }).first().waitFor();
  },
);

test('edge: a catch-up celebrates nothing and is announced once', options, async (t) => {
  const { page, bowl, hub } = await start(t);
  await live(page);
  await record(page);
  for (const client of hub.wss.clients) client.terminate();
  await page.locator('.badge.Reconnecting').waitFor();
  for (const ball of [run(4), run(6), out, run(4), run(1)]) await bowl('demo', ball);
  await live(page);
  await score(page, '16/1');
  await page
    .getByText(/back online/i)
    .first()
    .waitFor();
  assert.match(await page.locator('body').innerText(), /5 balls/i);
  await delay(500);
  assert.equal(await count(page, 'Four!|Six!|Wicket!'), 0);
  const said = await page.evaluate(
    () => window.said.filter((text) => /back online/i.test(text)).length,
  );
  assert.ok(said >= 1, 'the return is announced');
  // The bar goes. What a screen reader was told may stay in its region.
  await page
    .locator(':not(.sr-only)')
    .getByText(/back online/i)
    .and(page.locator(':not(.sr-only)'))
    .first()
    .waitFor({ state: 'hidden', timeout: 10_000 });
});

test(
  'edge: a silent replacement of a live connection shows no loss and no return',
  options,
  async (t) => {
    const { page, bowl, store } = await start(t);
    await live(page);
    await page.evaluate(() => {
      window.loss = 0;
      new MutationObserver(() => {
        if (/back online|connection lost|offline/i.test(document.body.innerText)) window.loss += 1;
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    // Stored but never sent: the next ball shows the gap, and the page swaps its connection.
    await store.commitNextBall('demo', (match) => applyDelivery(match, run(1)));
    await bowl('demo', run(2));
    await score(page, '4/0');
    await delay(1000);
    assert.equal(await page.evaluate(() => window.loss), 0);
  },
);

test(
  'correctness: offline and server trouble are told apart, with the last update',
  options,
  async (t) => {
    const { page, context, hub } = await start(t, { screen: 'scorecard' });
    await live(page);
    await context.setOffline(true);
    const bar = page.getByText(/you('|’)?(re| are) offline/i).first();
    await bar.waitFor();
    assert.match(await page.locator('body').innerText(), /\d{1,2}:\d{2}/);
    await score(page, '1/0');
    assert.ok(await page.locator('.totals').isVisible(), 'the scorecard stays');
    await context.setOffline(false);
    await bar.waitFor({ state: 'hidden' });
    await live(page);
    await page
      .getByText(/back online/i)
      .first()
      .waitFor();

    for (const client of hub.wss.clients) client.terminate();
    await page
      .getByText(/connection lost/i)
      .first()
      .waitFor();
    assert.equal(await bar.count(), 0, 'the browser itself is online');
    await page.getByRole('button', { name: 'Retry' }).click();
    await live(page);
    await page.getByRole('button', { name: 'Retry' }).waitFor({ state: 'detached' });
  },
);

test(
  'correctness: loading shows shapes, then content; an error offers a working retry',
  options,
  async (t) => {
    const store = createStore();
    store.getScorecardSnapshot = async () => null;
    let release;
    let fail = false;
    store.listChatMessages = async () => {
      if (fail) throw new Error('down');
      await new Promise((resolve) => (release = resolve));
      return [];
    };
    const { page } = await start(t, { store, screen: 'chat' });
    await live(page);
    const chat = page.locator('.chat');
    await until(() => release, 'the history request');
    await chat.locator('[aria-hidden="true"][class*="skeleton" i]').first().waitFor();
    assert.match(await chat.locator('[role="status"]').first().textContent(), /loading/i);
    release();
    await chat.getByText(/no messages yet/i).waitFor();
    assert.equal(await chat.locator('[class*="skeleton" i]').count(), 0);

    fail = true;
    await nav(page, 'Live').click();
    await nav(page, 'Fan chat').click();
    await chat.getByRole('alert').waitFor();
    const retry = chat.getByRole('button', { name: /try again/i });
    await retry.focus();
    fail = false;
    release = null;
    await page.keyboard.press('Enter');
    await until(() => release, 'the retry');
    release();
    await chat.getByText(/no messages yet/i).waitFor();
    assert.ok(await page.evaluate(() => document.activeElement !== document.body), 'focus is kept');
  },
);

// Every other panel that loads something of its own: its screen, its address, what it says when
// there is nothing yet, and an answer that has something to show.
const PANELS = {
  leaderboard: {
    screen: 'leaderboard',
    path: '**/api/matches/demo/leaderboard',
    empty: { game: 1, asOf: 1, players: 0, entries: [], lastGame: null, me: null },
    says: /no points yet/i,
    full: {
      ...{ game: 1, asOf: 2, players: 1, lastGame: null, me: null },
      entries: [{ userId: '9', name: 'Ravi', rank: 1, points: 10, predictions: 1 }],
    },
    shows: 'Ravi',
    shape: true,
  },
  summaries: {
    screen: 'scorecard',
    path: '**/api/matches/demo/summaries',
    empty: { summaries: [] },
    says: /summary of each innings appears/i,
    full: {
      summaries: [
        {
          ...{ game: 1, innings: 1, team: 'Mumbai Indians', runs: 9, wickets: 1, overs: '2.0' },
          highlights: ['A quiet start'],
        },
      ],
    },
    shows: 'A quiet start',
  },
};
for (const [name, panel] of Object.entries(PANELS)) {
  test(`correctness: the ${name} load, fail, retry and explain being empty`, options, async (t) => {
    const { origin, bowl } = await startServer(t, { staticDir });
    await bowl();
    const { page } = await open(t, `http://${origin}/api/health`);
    let answer;
    const waiting = [];
    await page.route(panel.path, async (route) => {
      if (!answer) await new Promise((resolve) => waiting.push(resolve));
      await route.fulfill(answer);
    });
    await page.goto(`http://${origin}/?match=demo&screen=${panel.screen}`);
    await live(page);
    await until(() => waiting.length, 'the request');
    if (panel.shape) await page.locator('main .skeleton[aria-hidden="true"]').first().waitFor();
    answer = { status: 500, json: { error: 'down' } };
    for (const go of waiting) go();
    const retry = page.locator('main').getByRole('button', { name: 'Try again' });
    await retry.first().waitFor();
    assert.match(await page.locator('main').getByRole('alert').first().innerText(), /could not/i);
    answer = { json: panel.full };
    await retry.first().focus();
    await page.keyboard.press('Enter');
    await page.locator('main').getByText(panel.shows).first().waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal(
      await page.evaluate(() => /^H[12]$/.test(document.activeElement.tagName)),
      true,
      'the focus moves to the heading of what appeared',
    );
    answer = { json: panel.empty };
    await page.reload();
    await page.locator('main').getByText(panel.says).waitFor();
    assert.equal(await page.locator('main .skeleton').count(), 0);
  });
}

test(
  'correctness: an unknown match says so and leads back, with no made-up score',
  options,
  async (t) => {
    const { origin } = await startServer(t, { staticDir });
    const { page } = await open(t, `http://${origin}/?match=nope`);
    await page
      .getByText(/match not found/i)
      .first()
      .waitFor();
    assert.equal(await page.locator('.score').count(), 0);
    assert.equal(await page.locator('.badge.Preview').count(), 0);
    await page
      .locator('main')
      .getByRole('button')
      .or(page.locator('main').getByRole('link'))
      .first()
      .click();
    await live(page);
  },
);

test('correctness: the whole journey works from the keyboard', options, async (t) => {
  const { page, url } = await start(t);
  await live(page);
  await page.goto(url);
  await live(page);
  await page.keyboard.press('Tab');
  const skip = await page.evaluate(() => document.activeElement.textContent);
  assert.match(skip, /skip/i);
  await page.keyboard.press('Enter');
  assert.ok(
    await page.evaluate(() => {
      const main = document.querySelector('main');
      return main.contains(document.activeElement) || main === document.activeElement;
    }),
    'the skip link reaches the content',
  );
  await nav(page, 'Scorecard').focus();
  await page.keyboard.press('Enter');
  await page.locator('.totals').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Scorecard');
  // Every stop shows where it is.
  await page.locator('body').press('Home');
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const e = document.activeElement;
      if (e === document.body) return null;
      // A text box may show its ring on the frame around it.
      const ring = [e, e.closest('.entry')].some(
        (x) => x && getComputedStyle(x).outlineStyle !== 'none',
      );
      return { name: e.outerHTML.slice(0, 90), ring };
    });
    if (stop) assert.ok(stop.ring, stop.name);
  }
  const opener = page.getByRole('button', { name: 'Sign in', exact: true }).first();
  await opener.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal(await opener.evaluate((e) => e === document.activeElement), true);
});

test('correctness: a screen reader hears the events, not every ball', options, async (t) => {
  const { page, bowl } = await start(t);
  await live(page);
  await record(page);
  await bowl('demo', run(0));
  await page.waitForFunction(() => document.querySelectorAll('.recent .ball').length === 2);
  await delay(300);
  assert.deepEqual(await page.evaluate(() => window.said), [], 'a dot ball is silent');
  await bowl('demo', run(4));
  await page.waitForFunction(() => window.said.some((text) => /four/i.test(text)));
  await delay(300);
  await bowl('demo', out);
  await page.waitForFunction(() => window.said.some((text) => /wicket|out/i.test(text)));
  await delay(300);
  await bowl('demo', run(1));
  await delay(300);
  await bowl('demo', run(1));
  await page.waitForFunction(() => window.said.some((text) => /end of over 1/i.test(text)));
});

test(
  'correctness: every screen has one h1, ordered headings, named controls',
  options,
  async (t) => {
    const { page } = await start(t, { balls: 8 });
    await live(page);
    for (const name of [
      'Live',
      'Scorecard',
      'Commentary',
      'Predict',
      'Leaderboard',
      'Fan chat',
      'Ask the match',
    ]) {
      await nav(page, name).click();
      const problems = await page.evaluate(() => {
        const found = [];
        const shown = (e) => e.checkVisibility();
        const levels = [...document.querySelectorAll('h1,h2,h3,h4')]
          .filter(shown)
          .map((e) => Number(e.tagName[1]));
        if (levels.filter((l) => l === 1).length !== 1) found.push('h1 count ' + levels);
        levels.forEach(
          (l, i) => l - (levels[i - 1] ?? 0) > 1 && found.push('heading jump ' + levels),
        );
        for (const e of document.querySelectorAll('button,a[href]')) {
          if (shown(e) && !e.getAttribute('aria-label') && !e.textContent.trim())
            found.push(e.outerHTML.slice(0, 80));
        }
        for (const e of document.querySelectorAll('input,select')) {
          if (shown(e) && !e.getAttribute('aria-label') && !e.labels?.length)
            found.push(e.outerHTML.slice(0, 80));
        }
        for (const e of document.querySelectorAll('table')) {
          if (!e.caption && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby'))
            found.push('unnamed table');
        }
        if (document.querySelectorAll('main').length !== 1) found.push('main');
        return found;
      });
      assert.deepEqual(problems, [], name);
    }
  },
);

test('correctness: the bottom navigation is thumb-sized and hides nothing', options, async (t) => {
  const { page } = await start(t, { balls: 20 });
  await live(page);
  const boxes = await page
    .getByRole('navigation', { name: 'Match centre' })
    .getByRole('button')
    .evaluateAll((all) => all.map((e) => e.getBoundingClientRect().toJSON()));
  assert.equal(boxes.length, 5);
  for (const box of boxes) {
    assert.ok(box.height >= 48 && box.width >= 48, JSON.stringify(box));
    assert.ok(box.bottom > 800, 'at the bottom of the phone');
  }
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction(() => {
    const last = [...document.querySelectorAll('main .panel')].at(-1).getBoundingClientRect();
    const bar = document.querySelector('nav[aria-label="Match centre"]').getBoundingClientRect();
    return last.bottom <= bar.top + 1 || last.bottom < innerHeight - bar.height + 1;
  });
});

test(
  'edge: with reduced motion everything is still said, and nothing moves',
  options,
  async (t) => {
    const { page, bowl } = await start(t, { settings: { reducedMotion: 'reduce' } });
    await live(page);
    await bowl('demo', run(6));
    await page
      .locator('.hero')
      .getByText(/six/i)
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: 1500 });
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    await page.waitForFunction(
      () => !/SIX/.test(document.querySelector('.hero').innerText),
      undefined,
      { timeout: 6000 },
    );
  },
);

test('end to end: a fan loses the network mid-over and misses nothing', options, async (t) => {
  const { page, context, bowl, errors } = await start(t);
  await live(page);
  for (const ball of [run(4), wide, run(1)]) {
    await bowl('demo', ball);
    await delay(100);
  }
  await score(page, '7/0');
  await context.setOffline(true);
  await page
    .getByText(/offline/i)
    .first()
    .waitFor();
  for (const ball of [out, run(6), run(2)]) await bowl('demo', ball);
  await score(page, '7/0');
  await context.setOffline(false);
  await score(page, '15/1');
  await page
    .getByText(/back online/i)
    .first()
    .waitFor();
  assert.match(await page.locator('body').innerText(), /3 balls/i);
  await nav(page, 'Commentary').click();
  assert.equal(await page.locator('#feed .delivery').count(), 7);
  await bowl('demo', run(4));
  await page.locator('.hero').getByText(/four/i).filter({ visible: true }).first().waitFor();
  assert.deepEqual(errors, []);
});
