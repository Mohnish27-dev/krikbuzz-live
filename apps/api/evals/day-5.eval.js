// The end criterion of Day 5: "usable from signup through every mandatory feature on desktop
// and mobile". One fan walks the whole site on a real server process, PostgreSQL and Redis,
// with a fake AI provider, and what the page says is compared with what the API says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startFakeAi } from './fake-ai.js';
import { createWorld, options as serverOptions } from './server.js';
import { useBrowser } from './browser.js';

const options = { ...serverOptions, timeout: 120_000 };
const open = useBrowser();
const DEVICES = {
  phone: { width: 390, height: 844, hasTouch: true, isMobile: true },
  desktop: { width: 1360, height: 900 },
};

// Answers each kind of question the way a well-behaved model would.
function answer(call) {
  const schema = JSON.stringify(call.body.response_format ?? {});
  if (/intent/.test(schema)) return { json: { intent: 'sixes', player: null } };
  if (/highlights/.test(schema)) {
    const ids = JSON.parse(/"enum":\s*(\[[^\]]+\])/.exec(schema)[1]).slice(0, 3);
    return { json: { highlights: ids.map((fact) => ({ fact, line: 'Stood out: {fact}.' })) } };
  }
  if (/abusive/.test(schema)) return { json: { abusive: /NASTY/.test(call.input) } };
  return { json: { line: '{bowler} runs in, {batter} watches it closely: {result}.' } };
}

for (const [device, settings] of Object.entries(DEVICES)) {
  test(`end to end: from signup through every feature on a ${device}`, options, async (t) => {
    const ai = await startFakeAi(t, answer);
    const { start } = await createWorld(t, { aiUrl: ai.url });
    const server = await start();
    const match = async () => (await server.call('matches/demo')).body.match;
    await server.bowl();

    // The landing page, and signing up from it.
    const { page, errors } = await open(t, `http://${server.origin}/`, settings);
    const score = ({ runs, wickets }) =>
      page.locator(`.score strong:text-is("${runs}/${wickets}")`).first().waitFor();
    const go = (name) =>
      page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
    const fits = async (name) => {
      const wide = await page.evaluate('document.documentElement.scrollWidth > innerWidth');
      assert.equal(wide, false, `${name} scrolls sideways`);
    };
    const dialog = page.getByRole('dialog');
    async function logIn(email) {
      await dialog.getByLabel('Email', { exact: true }).fill(email);
      await dialog.getByLabel('Password', { exact: true }).fill('password');
      await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
    }
    await page.locator('.badge.Live').waitFor();
    await score(await match());
    await fits('Landing');
    await page.getByRole('button', { name: 'Sign in or create account' }).click();
    await dialog.getByRole('button', { name: 'Create an account' }).click();
    await dialog.getByLabel('Name', { exact: true }).fill('Asha');
    await dialog.getByLabel('Email', { exact: true }).fill('asha@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill('password');
    await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText('Welcome, Asha').waitFor();

    // The live score moves without a reload.
    await page.getByRole('button', { name: 'Watch live' }).click();
    await server.bowl();
    await score(await match());
    await fits('Live');

    // A prediction for the next over, locked before it starts.
    await go('Predict');
    await page.locator('.choices button', { hasText: '6–10' }).click();
    await page.getByRole('button', { name: 'Lock prediction' }).click();
    await page.getByText(/^Locked: 6–10 runs for over 2/).waitFor();
    await fits('Predict');

    // The innings is played out, which scores the prediction and brings the AI summary.
    let now = await match();
    for (let i = 0; i < 40 && now.currentInnings === 1; i += 1) {
      await server.bowl();
      now = await match();
    }
    assert.equal(now.currentInnings, 2);

    await go('Leaderboard');
    const row = page.locator('.standing', { hasText: 'Asha' }).first();
    await row.waitFor();
    const { body } = await server.call('matches/demo/leaderboard');
    const mine = body.entries.find(({ name }) => name === 'Asha');
    assert.match(await row.innerText(), new RegExp(`\\b${mine.points}\\b`));
    await page.getByRole('heading', { name: 'Your performance' }).waitFor();
    await fits('Leaderboard');

    // Both innings on the scorecard, with the summary.
    await go('Scorecard');
    await page
      .getByText(/Stood out: /)
      .first()
      .waitFor({ timeout: 20_000 });
    await page.getByRole('button', { name: /1st/ }).click();
    const card = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
    assert.match(card, new RegExp(`\\b${now.target - 1}/\\d`));
    for (const word of ['Econ', 'Extras', 'Fall of wickets']) assert.ok(card.includes(word), word);
    await fits('Scorecard');

    // Every ball, with the AI's line on some of them.
    await go('Commentary');
    const { balls } = (await server.call('matches/demo/balls?since=0')).body;
    await page
      .locator('#feed .delivery')
      .nth(balls.length - 1)
      .waitFor();
    assert.equal(await page.locator('#feed .delivery').count(), balls.length);
    await page
      .getByText(/watches it closely/)
      .first()
      .waitFor();
    await fits('Commentary');

    // Chat, both ways, and moderated.
    await go('Fan chat');
    const box = page.getByLabel('Chat message');
    await box.fill('What a finish!');
    await box.press('Enter');
    const log = page.getByRole('log');
    await log.getByText('What a finish!').waitFor();
    const ravi = await server.signUp('Ravi');
    await server.call('matches/demo/chat', { token: ravi.token, body: { text: 'Well played' } });
    await log.getByText('Well played').waitFor();
    await box.fill('you NASTY person');
    await box.press('Enter');
    await page.locator('.chat').getByRole('alert').waitFor();
    await delay(300);
    assert.equal(await log.getByText('NASTY').count(), 0);
    await fits('Fan chat');

    // A question in the fan's own words, answered from the stored balls.
    await go('Ask the match');
    await page.getByRole('textbox', { name: 'Ask the match' }).fill('Did anyone clear the rope?');
    await page.keyboard.press('Enter');
    const sixes = balls.filter((ball) => ball.batterRuns === 6).length;
    const words = new RegExp(`Sixes hit in Match 1: ${sixes} six(es)?\\b`);
    await page.locator('.response', { hasText: words }).waitFor();
    await fits('Ask the match');

    // Out, and back in as the admin, who bowls a ball that everyone sees.
    await page.getByRole('button', { name: 'Asha', exact: true }).click();
    await dialog.getByRole('button', { name: 'Sign out' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(
      await page.getByRole('button', { name: 'Admin', exact: true }).count(),
      0,
      'a guest is not offered the admin screen',
    );
    await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
    await logIn('admin@example.test');
    await go('Admin');
    const { lastSeq } = await match();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Resume', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Bowl one ball' }).click();
    for (let i = 0; i < 50 && (await match()).lastSeq === lastSeq; i += 1) await delay(100);
    now = await match();
    assert.equal(now.lastSeq, lastSeq + 1);
    await score(now);
    await fits('Admin');
    assert.deepEqual(errors, []);
  });
}
