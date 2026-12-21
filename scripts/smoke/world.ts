/**
 * What every check runs in: the browser, the saved sign-ins, GitHub's side,
 * the results, and the run id that names everything the run creates. A check
 * is a function of a `CheckContext`, which records its sub-steps with what was
 * measured, and keeps a trace and screenshots of the browsers it opened for
 * when it fails.
 */
import { writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { devices, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "@playwright/test";
import type { GitHubSide } from "./github";
import { seconds, type Entry, type Results, type Step } from "./results";

export type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;

/** Finishes GitHub's part of a sign-in the app started: a person's saved GitHub session, or the fake's account chooser. */
export interface SignInDriver {
  completeGitHub(page: Page, account: "owner" | "second"): Promise<void>;
}

/** Opens a page on a deployment, redeploys it, and says how to tell the builds apart (4.15). */
export interface Redeployer {
  readonly url: string;
  readonly describe: string;
  /** Starts the new deployment and returns once it serves; returns what to record. */
  redeploy(log: (line: string) => void): Promise<string>;
  close(): Promise<void>;
}

export interface Accounts {
  app: string;
  owner: string;
  second: string | null;
}

export interface World {
  appUrl: string;
  runId: string;
  headed: boolean;
  selfTest: boolean;
  waitAccess: boolean;
  browser: Browser;
  results: Results;
  dir: string;
  accounts: Accounts;
  /** The owner's sign-in, refreshed at the start of the run; every owner browser starts from it. */
  ownerState: StorageState;
  ownerStatePath: string;
  /** The second account's saved GitHub sign-in (it is never let into the app itself). */
  secondState: StorageState | null;
  github: GitHubSide;
  /** Why GitHub's side has no token, for steps that need one. */
  noTokenReason: string | null;
  branch: string;
  signIn: SignInDriver;
  redeployer: Redeployer | null;
  noRedeployReason: string;
  /** What the run made outside the personal notebook, for the cleanup. */
  created: { sharedNotebook?: string; invited?: string };
  /** The personal notebook's paths when the run started: attachments not among them are the run's. */
  baseline: Set<string>;
}

/** A title (or name) carrying the run id, so the cleanup finds it and touches nothing else. */
export const titled = (world: World, what: string) => `Smoke ${world.runId} ${what}`;

export class Skip extends Error {}
export class Manual extends Error {}
class StepFailed extends Error {}

const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

/** An error's message, short: Playwright's call logs aside. */
export function brief(error: unknown): string {
  const message = stripAnsi(error instanceof Error ? error.message : String(error));
  const lines = message.split("\n");
  const end = lines.findIndex((line) => line.trim().startsWith("Call log"));
  const kept = (end === -1 ? lines : lines.slice(0, end)).map((line) => line.trim()).filter((line) => line && !line.startsWith("at "));
  return kept.slice(0, 12).join(" · ").slice(0, 900);
}

type ContextKind = { phone?: boolean; serviceWorkers?: "allow" | "block"; state?: StorageState | null; permissions?: string[] };

export class CheckContext {
  readonly steps: Step[] = [];
  readonly files: string[] = [];
  private readonly contexts: BrowserContext[] = [];

  constructor(
    readonly world: World,
    readonly id: string,
  ) {}

  private push(kind: Step["kind"], text: string) {
    this.steps.push({ kind, text });
    if (kind !== "ok") console.log(`    ${kind}: ${text}`);
  }

  info(text: string) {
    this.push("info", text);
  }
  skipStep(text: string) {
    this.push("skip", text);
  }
  manualStep(text: string) {
    this.push("manual", text);
  }

  /**
   * One sub-step: runs `run`, recording `ok: <text>[: <what it returned>] (<time>)`,
   * or the failure, which ends the check.
   */
  async step<T>(text: string, run: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try {
      const value = await run();
      const detail = typeof value === "string" && value ? `: ${value}` : "";
      this.push("ok", `${text}${detail} (${seconds(Date.now() - start)})`);
      return value;
    } catch (error) {
      if (error instanceof Skip || error instanceof Manual || error instanceof StepFailed) throw error;
      this.push("FAIL", `${text}: ${brief(error)} (after ${seconds(Date.now() - start)})`);
      throw new StepFailed(text);
    }
  }

  /** Like `step`, but a failure is recorded and the check carries on. */
  async softStep(text: string, run: () => Promise<unknown>): Promise<boolean> {
    try {
      await this.step(text, run);
      return true;
    } catch (error) {
      if (error instanceof StepFailed) return false;
      throw error;
    }
  }

  skip(reason: string): never {
    throw new Skip(reason);
  }
  manual(reason: string): never {
    throw new Manual(reason);
  }

  /** A browser of the owner's (its own storage, from the saved sign-in), a desktop unless `phone`. */
  ownerContext(kind: Omit<ContextKind, "state"> = {}): Promise<BrowserContext> {
    return this.context({ ...kind, state: this.world.ownerState });
  }

  /** A browser with its own storage: `state` null for one never signed in. */
  async context({ phone = false, serviceWorkers = "block", state = null, permissions }: ContextKind = {}): Promise<BrowserContext> {
    // A device descriptor names its browser too, which isn't a context option.
    const { defaultBrowserType, ...device } = devices[phone ? "Pixel 7" : "Desktop Chrome"];
    void defaultBrowserType;
    const context = await this.world.browser.newContext({
      ...device,
      baseURL: this.world.appUrl,
      serviceWorkers,
      storageState: state ?? undefined,
      permissions,
    });
    context.setDefaultTimeout(20_000);
    await context.tracing.start({ screenshots: true, snapshots: true });
    this.contexts.push(context);
    return context;
  }

  async page(context: BrowserContext): Promise<Page> {
    return context.newPage();
  }

  /** Saves a screenshot of `page` as `<check>-<label>.png` and lists it with the check. */
  async screenshot(page: Page, label: string): Promise<string> {
    const name = `${this.id}-${label}.png`;
    await page.screenshot({ path: path.join(this.world.dir, name) }).catch(() => undefined);
    this.files.push(name);
    return name;
  }

  /** Closes the check's browsers, keeping a trace and screenshots of each if it failed. */
  async close(failed: boolean) {
    let index = 0;
    for (const context of this.contexts) {
      index++;
      if (failed) {
        for (const [pageIndex, page] of context.pages().entries()) await this.screenshot(page, `failed-${index}-${pageIndex + 1}`);
        const trace = `${this.id}-trace-${index}.zip`;
        await context.tracing.stop({ path: path.join(this.world.dir, trace) }).catch(() => undefined);
        this.files.push(trace);
      } else {
        await context.tracing.stop().catch(() => undefined);
      }
      await context.close().catch(() => undefined);
    }
    this.contexts.length = 0;
  }
}

export interface CheckDefinition {
  id: string;
  title: string;
  run: (check: CheckContext) => Promise<void>;
}

/** Runs one check on its own: whatever happens, the result is recorded and the run goes on. */
export async function runCheck(world: World, definition: CheckDefinition): Promise<Entry> {
  console.log(`\n▶ ${definition.id} ${definition.title}`);
  const check = new CheckContext(world, definition.id);
  const start = Date.now();
  let entry: Entry;
  try {
    await definition.run(check);
    const failed = check.steps.some((step) => step.kind === "FAIL");
    entry = { id: definition.id, title: definition.title, status: failed ? "FAIL" : "PASS", steps: check.steps, files: check.files };
  } catch (error) {
    if (error instanceof Skip || error instanceof Manual) {
      entry = {
        id: definition.id,
        title: definition.title,
        status: error instanceof Skip ? "SKIP" : "MANUAL",
        reason: error.message,
        steps: check.steps,
        files: check.files,
      };
    } else {
      if (!(error instanceof StepFailed)) check.steps.push({ kind: "FAIL", text: brief(error) });
      entry = { id: definition.id, title: definition.title, status: "FAIL", steps: check.steps, files: check.files };
    }
  }
  await check.close(entry.status === "FAIL");
  entry.durationMs = Date.now() - start;
  world.results.add(entry);
  return entry;
}

/** Writes a storage state with only its owner able to read it. */
export function writeSecret(file: string, value: unknown) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
