/**
 * 4.15 update prompt: an open app offers a new deployment's build and Reload
 * picks it up. Redeploying is outward (it replaces the production build), so
 * it runs only with `--redeploy`.
 */
import { createHash } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import { waitUntilControlled } from "../ui";
import type { CheckDefinition } from "../world";

async function workerHash(request: APIRequestContext, base: string): Promise<string> {
  const response = await request.get(new URL("/serwist/sw.js", base).toString());
  return createHash("sha256").update(await response.body()).digest("hex").slice(0, 12);
}

export const updatePrompt: CheckDefinition = {
  id: "4.15",
  title: "Update prompt",
  run: async (check) => {
    const { world } = check;
    const deployment = world.redeployer;
    if (!deployment) return check.skip(world.noRedeployReason);
    check.info(deployment.describe);
    const context = await check.context({ serviceWorkers: "allow" });
    const page = await check.page(context);
    const prompt = page.getByRole("status").filter({ hasText: "Update available" });
    let before = "";
    await check.step("an open app, controlled by the current build's service worker, shows no prompt", async () => {
      await page.goto(deployment.url);
      await waitUntilControlled(page);
      await expect(prompt).toHaveCount(0);
      before = await workerHash(context.request, deployment.url);
      return `service worker script ${before}`;
    });
    await check.step("a new deployment is made", () => deployment.redeploy((line) => console.log(`    ${line}`)));
    let after = "";
    await check.step("the open app shows \"Update available\"", async () => {
      after = await workerHash(context.request, deployment.url);
      const start = Date.now();
      // Browsers look for a new worker on each page load: reload until it is found.
      const limit = world.selfTest ? 60_000 : 10 * 60_000;
      await expect(async () => {
        await page.reload();
        await expect(prompt).toBeVisible({ timeout: 15_000 });
      }).toPass({ timeout: limit, intervals: [5_000, 15_000] });
      await check.screenshot(page, "update-available");
      return `after ${((Date.now() - start) / 1000).toFixed(1)} s; service worker script ${before} → ${after}`;
    }).catch((error) => {
      if (before && before === after) {
        check.info("the new deployment serves the same service worker script byte for byte, so browsers see nothing to update: a redeploy of the same commit may not change it; deploy a new commit instead");
      }
      throw error;
    });
    await check.step("Reload picks up the new build", async () => {
      const loaded = page.waitForEvent("load");
      await prompt.getByRole("button", { name: "Reload" }).click();
      await loaded;
      await expect(prompt).toHaveCount(0);
      const worker = await page.evaluate(async () => ({
        waiting: !!(await navigator.serviceWorker.getRegistration())?.waiting,
        controller: navigator.serviceWorker.controller?.state,
      }));
      expect(worker).toEqual({ waiting: false, controller: "activated" });
      return "no worker left waiting; the new one controls the page";
    });
  },
};
