/**
 * Real-browser smoke tests for ligHTMetaL::CALloy (Chromium + Firefox).
 * Verifies the built dist/calloy.js and dist/calloy.css bundles, standalone demo,
 * view switching, item creation/editing, narrow layout, data-lightmetal-theme, and file://.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, firefox } = require('playwright');
const { createDevServer } = require('../examples/server');

async function runForBrowser(browserType, name, base) {
  const browser = await browserType.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    // 1. Standalone demo over HTTP loads semester-2027 fixture and renders Month grid.
    await page.goto(base + 'calloy/index.html');
    await page.locator('.ntcal .ntcal-month').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelectorAll('.ntcal .ntcal-chip').length > 0);
    const colCount = await page.locator('.ntcal .ntcal-month-head > *').count();
    assert.equal(colCount, 7, name + ': Month view renders 7 weekday columns');
    const jsonText = await page.locator('#json-panel').textContent();
    assert.match(jsonText, /"format":\s*"CALloy"/, name + ': canonical JSON uses CALloy format');

    // 2. View switching: Week -> Day -> Agenda -> Month via segmented view switcher.
    for (const [label, selector] of [
      ['Week', '.ntcal .ntcal-tg'],
      ['Day', '.ntcal .ntcal-tg'],
      ['Agenda', '.ntcal .ntcal-agenda'],
      ['Month', '.ntcal .ntcal-month'],
    ]) {
      await page.locator('.ntcal .ntcal-viewseg-btn', { hasText: label }).click();
      await page.locator(selector).waitFor({ state: 'visible' });
    }

    // 3. Create an event via the real sheet and verify onCommit updates canonical JSON.
    await page.locator('.ntcal button', { hasText: 'New' }).first().click();
    const dialog = page.locator('.ntcal [role="dialog"]');
    await dialog.waitFor({ state: 'visible' });
    const titleInput = dialog.locator('input[type="text"]').first();
    await titleInput.fill('CALloy browser smoke event');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => (window.__lastCommit || '').includes('CALloy browser smoke event'));
    assert.match(await page.locator('#json-panel').textContent(), /CALloy browser smoke event/, name + ': saved event appears in canonical JSON');

    // 4. data-lightmetal-theme switches surface and text colors in both light and dark modes.
    await page.locator('#appearance').selectOption('light');
    const lightColors = await page.locator('.ntcal .ntcal-month').evaluate(el => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, color: s.color, scheme: s.colorScheme };
    });
    await page.locator('#appearance').selectOption('dark');
    const darkColors = await page.locator('.ntcal .ntcal-month').evaluate(el => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, color: s.color, scheme: s.colorScheme };
    });
    assert.equal(lightColors.scheme, 'light', name + ': light theme sets color-scheme: light');
    assert.equal(darkColors.scheme, 'dark', name + ': dark theme sets color-scheme: dark');
    assert.notEqual(lightColors.bg, darkColors.bg, name + ': dark theme changes surface background');
    assert.notEqual(lightColors.color, darkColors.color, name + ': dark theme changes text color');

    // 5. Default item colour: uncategorized chips take the shared theme-aware default token;
    //    an explicit palette hue keeps its own colour. Probes the real chip class and the
    //    data-color path the views set, in both themes, so fixture dates cannot skew it.
    const probeDefaultColors = () => page.evaluate(() => {
      const root = document.querySelector('.ntcal');
      const chip = (color) => {
        const el = document.createElement('span');
        el.className = 'ntcal-chip';
        el.setAttribute('data-color', color);
        root.appendChild(el);
        const s = getComputedStyle(el);
        const out = { c: s.getPropertyValue('--c').trim(), bg: s.backgroundColor, edge: s.borderLeftColor };
        el.remove();
        return out;
      };
      return { uncat: chip('uncategorized'), teal: chip('teal') };
    });
    await page.locator('#appearance').selectOption('light');
    const lightProbe = await probeDefaultColors();
    await page.locator('#appearance').selectOption('dark');
    const darkProbe = await probeDefaultColors();
    assert.notEqual(lightProbe.uncat.c, lightProbe.teal.c, name + ': uncategorized default differs from an explicit palette hue');
    assert.notEqual(lightProbe.uncat.bg, lightProbe.teal.bg, name + ': uncategorized chip paints a distinct default fill');
    assert.match(lightProbe.uncat.c, /light-dark\(/, name + ': the default colour adapts to the skin');
    assert.notEqual(lightProbe.uncat.bg, darkProbe.uncat.bg, name + ': the default fill resolves per theme');
    assert.notEqual(lightProbe.uncat.edge, darkProbe.uncat.edge, name + ': the default hue itself resolves per theme');
    assert.equal(darkProbe.teal.c, lightProbe.teal.c, name + ': explicit palette tokens are theme-independent');
    assert.equal(darkProbe.teal.edge, lightProbe.teal.edge, name + ': explicit palette hues still paint the same colour');

    // 6. Narrow host width triggers compact responsive state without errors.
    await page.locator('#host-width').selectOption('380px');
    await page.waitForFunction(() => document.querySelector('.ntcal')?.classList.contains('ntcal--narrow'));

    assert.deepEqual(errors, [], name + ': no uncaught page errors over HTTP');

    // 7. Standalone demo also mounts cleanly over file:// (empty fallback without uncaught errors).
    const filePage = await context.newPage();
    const fileErrors = [];
    filePage.on('pageerror', err => fileErrors.push(err.message));
    await filePage.goto('file://' + path.join(__dirname, '../examples/calloy/index.html'));
    await filePage.locator('.ntcal').waitFor({ state: 'visible' });
    assert.deepEqual(fileErrors, [], name + ': no uncaught page errors over file://');

    await context.close();
    console.log(`PASS calloy-browser (${name})`);
  } finally {
    await browser.close();
  }
}

(async () => {
  const server = createDevServer({ log: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  try {
    await runForBrowser(chromium, 'chromium', base);
    await runForBrowser(firefox, 'firefox', base);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
