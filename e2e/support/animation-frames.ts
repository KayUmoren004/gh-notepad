import type { Page } from "@playwright/test";

/**
 * Delays every animation frame on `page` by half a second from now on, as a
 * busy device does. Dialogs move focus inside on the next frame, so keys
 * typed right after one opens arrive before focus does.
 */
export async function holdAnimationFrames(page: Page) {
  await page.evaluate(() => {
    const requestFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => requestFrame(() => setTimeout(() => callback(performance.now()), 500));
  });
}
