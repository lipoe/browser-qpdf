/**
 * Runs the shared content filter scenario against the built package (dist/)
 * in a real browser, on the main thread and in a Web Worker, and compares
 * with the same expectation the Node test uses.
 */

import { test, expect } from '@playwright/test';
import { CONTENT_FILTER_EXPECTED } from '../scenarios/content-filter-scenarios.mjs';

test.beforeEach(async ({ page }) => {
    await page.goto('/test/browser/harness.html');
    await page.waitForFunction(() => window.harnessReady === true);
});

test('content filter scenario in the page', async ({ page }) => {
    const observation = await page.evaluate(() => window.runSuiteInPage('contentFilter'));
    expect(observation).toEqual(CONTENT_FILTER_EXPECTED);
});

test('content filter scenario in a Web Worker', async ({ page }) => {
    const observation = await page.evaluate(() => window.runSuiteInWorker('contentFilter'));
    expect(observation).toEqual(CONTENT_FILTER_EXPECTED);
});
