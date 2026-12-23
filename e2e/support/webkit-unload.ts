import type { Page } from "@playwright/test";

/**
 * Makes Chromium lose IndexedDB work as a page goes, as Safari on iOS does:
 * from `pagehide` on, every transaction the page hasn't completed is aborted,
 * even one it was told to `commit()`, and every transaction it begins then is
 * aborted instead of committed. Chromium itself lets a committed transaction
 * land; Safari has been seen losing an edit made just before a navigation
 * even so. Every page load in `page`'s context gets it, before the app's own
 * scripts, so its `pagehide` listener runs first.
 */
export async function loseIndexedDbWorkOnPagehide(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let gone = false;
    const open = new Set<IDBTransaction>();
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args: Parameters<typeof transaction>) {
      const started = transaction.apply(this, args);
      open.add(started);
      const done = () => open.delete(started);
      started.addEventListener("complete", done);
      started.addEventListener("abort", done);
      return started;
    };
    const commit = IDBTransaction.prototype.commit;
    IDBTransaction.prototype.commit = function (this: IDBTransaction) {
      if (gone) this.abort();
      else commit.call(this);
    };
    window.addEventListener(
      "pagehide",
      () => {
        gone = true;
        for (const started of open) {
          try {
            started.abort();
          } catch {
            // Committing already: Chromium won't take it back, so neither can this.
          }
        }
      },
      { capture: true },
    );
  });
}
