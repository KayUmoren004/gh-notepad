/**
 * The run's results, in the shared format (`results.md` for people and the
 * maintainer, `results.json` the same data structurally), and the folder they
 * and the screenshots go in: `manual-results/devices-<YYYYMMDD-HHMMSS>/`
 * (`devices-diagnose-…` for `--diagnose`).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export type Status = "PASS" | "FAIL" | "SKIP" | "MANUAL";

export interface Step {
  /** `true` ok, `false` FAIL, `null` a measurement reported without a verdict. */
  ok: boolean | null;
  text: string;
}

export interface CheckResult {
  id: string;
  title: string;
  device: string;
  status: Status;
  reason: string | null;
  steps: Step[];
  screenshots: string[];
}

export class Check {
  readonly steps: Step[] = [];
  readonly screenshots: string[] = [];
  private forced: { status: "SKIP" | "MANUAL"; reason: string } | null = null;

  constructor(
    readonly id: string,
    readonly title: string,
    readonly device: string,
  ) {}

  ok(text: string) {
    this.steps.push({ ok: true, text });
  }
  fail(text: string) {
    this.steps.push({ ok: false, text });
  }
  info(text: string) {
    this.steps.push({ ok: null, text });
  }
  /** Records a judged measurement: ok when `pass`, FAIL otherwise. */
  expect(pass: boolean, text: string) {
    if (pass) this.ok(text);
    else this.fail(text);
    return pass;
  }
  skip(reason: string) {
    this.forced = { status: "SKIP", reason };
  }
  /** What a person still has to do; automated sub-steps recorded so far stay listed. */
  manual(reason: string) {
    this.forced = { status: "MANUAL", reason };
  }
  get failed() {
    return this.steps.some((step) => step.ok === false);
  }
  result(): CheckResult {
    const status: Status = this.failed ? "FAIL" : (this.forced?.status ?? "PASS");
    return {
      id: this.id,
      title: this.title,
      device: this.device,
      status,
      reason: this.forced?.reason ?? null,
      steps: this.steps,
      screenshots: this.screenshots,
    };
  }
}

export interface RunInfo {
  app: string;
  environment: string[];
  /** "devices" (default) or "devices-diagnose". */
  kind?: string;
  /** The heading (default: the phone checks'). */
  title?: string;
}

function stamp(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function createResultsDir(root: string, now = new Date(), prefix = "devices") {
  const dir = join(root, "manual-results", `${prefix}-${stamp(now)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function checkoutSha(root: string) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function localDate(date: Date) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${date.toLocaleString("sv-SE", { hour12: false })} ${zone}`;
}

export function writeResults(root: string, dir: string, info: RunInfo, results: CheckResult[], started: Date) {
  const lines = [
    `# ${info.title ?? "gh-notepad phone checks results"}`,
    "",
    `kind: ${info.kind ?? "devices"}`,
    `app: ${info.app}`,
    `date: ${localDate(started)}`,
    `checkout: ${checkoutSha(root)}`,
    ...info.environment,
    "",
    "## Results",
  ];
  const devices = [...new Set(results.map((result) => result.device))];
  for (const device of devices) {
    lines.push("", `### ${device}`, "");
    for (const result of results.filter((entry) => entry.device === device)) {
      const reason = result.reason ? `: ${result.reason}` : "";
      lines.push(`- **${result.status}** ${result.id} ${result.title}${reason}`);
      for (const step of result.steps) lines.push(`  - ${step.ok === null ? "info" : step.ok ? "ok" : "FAIL"}: ${step.text}`);
      if (result.screenshots.length > 0) lines.push(`  - screenshots: ${result.screenshots.map((path) => relative(dir, path)).join(", ")}`);
    }
  }
  const count = (status: Status) => results.filter((result) => result.status === status).length;
  lines.push(
    "",
    "## Summary",
    "",
    `passed: ${count("PASS")}, failed: ${count("FAIL")}, skipped: ${count("SKIP")}, manual: ${count("MANUAL")}`,
    "",
  );
  const markdown = lines.join("\n");
  writeFileSync(join(dir, "results.md"), markdown);
  writeFileSync(
    join(dir, "results.json"),
    `${JSON.stringify(
      {
        kind: info.kind ?? "devices",
        app: info.app,
        date: started.toISOString(),
        checkout: checkoutSha(root),
        environment: info.environment,
        results: results.map((result) => ({ ...result, screenshots: result.screenshots.map((path) => relative(dir, path)) })),
        summary: { passed: count("PASS"), failed: count("FAIL"), skipped: count("SKIP"), manual: count("MANUAL") },
      },
      null,
      2,
    )}\n`,
  );
  return markdown;
}

/** On a Mac, puts results.md on the clipboard. */
export function copyToClipboard(markdown: string): boolean {
  if (process.platform !== "darwin") return false;
  const copied = spawnSync("pbcopy", { input: markdown });
  return copied.status === 0;
}
