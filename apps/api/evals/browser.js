// Shared by the Day 5 evals: a real browser on a page served by the real API, and checks that
// measure what a fan can see.
/* global document, getComputedStyle */
import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const staticDir = fileURLToPath(new URL('../../web/dist/', import.meta.url));
export const LOAD_MS = 30_000;

// Starts one browser for the file. Call it once, at the top.
export function useBrowser() {
  let browser;
  before(async () => {
    browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
  });
  after(() => browser?.close());

  return async function open(t, url, { width = 390, height = 844, ...settings } = {}) {
    const context = await browser.newContext({ viewport: { width, height }, ...settings });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(url, { timeout: LOAD_MS });
    return { context, page, errors };
  };
}

export async function noSidewaysScroll(page, widths = [320, 375, 560, 800, 920, 1360]) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.equal(wide, 0, `sideways scroll at ${width} px`);
  }
}

// Visible text whose contrast with the plain colour behind it is too low. Text over a picture
// or a gradient has no single background, so it is left out here and looked at by eye.
export function lowContrast(page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const brush = canvas.getContext('2d', { willReadFrequently: true });
    // The canvas turns any CSS colour into red, green, blue and alpha.
    function rgba(colour) {
      brush.clearRect(0, 0, 1, 1);
      brush.fillStyle = colour;
      brush.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = brush.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    }
    const over = (top, below) =>
      [0, 1, 2].map((i) => top[i] * top[3] + below[i] * (1 - top[3])).concat(1);
    function behind(element) {
      const layers = [];
      for (let e = element; e; e = e.parentElement) {
        const style = getComputedStyle(e);
        if (style.backgroundImage !== 'none') return null;
        const colour = rgba(style.backgroundColor);
        layers.push(colour);
        if (colour[3] === 1) break;
      }
      const bottom = layers.at(-1)[3] === 1 ? layers.pop() : [255, 255, 255, 1];
      return layers.reduceRight((below, top) => over(top, below), bottom);
    }
    function light([r, g, b]) {
      const [x, y, z] = [r, g, b].map((v) =>
        v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
      );
      return 0.2126 * x + 0.7152 * y + 0.0722 * z;
    }
    const found = [];
    let checked = 0;
    for (const element of document.querySelectorAll('body *')) {
      const own = [...element.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
      if (!own || !element.checkVisibility({ opacityProperty: true })) continue;
      const box = element.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue; // Text for screen readers only.
      const back = behind(element);
      if (!back) continue;
      checked += 1;
      const style = getComputedStyle(element);
      const front = over(rgba(style.color), back);
      const [a, b] = [light(front), light(back)].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      const size = parseFloat(style.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) {
        found.push(`${ratio.toFixed(2)} "${element.textContent.trim().slice(0, 40)}"`);
      }
    }
    return { checked, found: [...new Set(found)] };
  });
}

// Lets running animations end, so that no colour is read half way through a change.
export const settled = (page) =>
  page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect.getTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );

export const luminance = (page) =>
  page.evaluate(() => {
    const [r, g, b] = getComputedStyle(document.body.parentElement)
      .backgroundColor.match(/[\d.]+/g)
      .map(Number);
    return (r + g + b) / 3;
  });
