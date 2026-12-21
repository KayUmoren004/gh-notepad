/**
 * The results file of a smoke test run: `results.md` for people (and the
 * maintainer) to read, `results.json` with the same data structurally, in the
 * run's folder under `manual-results/` (the layout and format are the shared
 * contract of the manual-test scripts).
 */
import { writeFileSync } from "node:fs";
import path from "node:path";

export type Status = "PASS" | "FAIL" | "SKIP" | "MANUAL";
export type StepKind = "ok" | "FAIL" | "skip" | "manual" | "info";

export interface Step {
  kind: StepKind;
  text: string;
}

export interface Entry {
  id: string;
  title: string;
  status: Status;
  /** Why a check was skipped or left to a person. */
  reason?: string;
  steps: Step[];
  durationMs?: number;
  /** Screenshots and traces, by file name in the run's folder. */
  files: string[];
}

export interface Header {
  kind: "smoke";
  app: string;
  date: string;
  checkout: string;
  /** `name: value` lines: browser version, GitHub access, flags. */
  environment: string[];
}

const ICON: Record<Status, string> = { PASS: "✔", FAIL: "✘", SKIP: "–", MANUAL: "✋" };

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export class Results {
  readonly entries: Entry[] = [];
  readonly cleanup: Step[] = [];

  constructor(
    readonly dir: string,
    readonly header: Header,
  ) {}

  add(entry: Entry) {
    this.entries.push(entry);
    const suffix = entry.reason ? `: ${entry.reason}` : entry.durationMs !== undefined ? ` (${seconds(entry.durationMs)})` : "";
    console.log(`${ICON[entry.status]} ${entry.status} ${entry.id} ${entry.title}${suffix}`);
  }

  counts() {
    const count = (status: Status) => this.entries.filter((entry) => entry.status === status).length;
    return { passed: count("PASS"), failed: count("FAIL"), skipped: count("SKIP"), manual: count("MANUAL") };
  }

  markdown(): string {
    const { header } = this;
    const lines = [
      "# gh-notepad smoke test results",
      "",
      `kind: ${header.kind}`,
      `app: ${header.app}`,
      `date: ${header.date}`,
      `checkout: ${header.checkout}`,
      ...header.environment,
      "",
      "## Results",
      "",
    ];
    for (const entry of this.entries) {
      const tail = entry.reason ? `: ${entry.reason}` : entry.durationMs !== undefined ? ` (${seconds(entry.durationMs)})` : "";
      lines.push(`- **${entry.status}** ${entry.id} ${entry.title}${tail}`);
      for (const step of entry.steps) lines.push(`  - ${step.kind}: ${step.text}`);
      if (entry.files.length > 0) lines.push(`  - files: ${entry.files.join(", ")}`);
    }
    if (this.cleanup.length > 0) {
      lines.push("", "## Cleanup", "");
      for (const step of this.cleanup) lines.push(`- ${step.kind}: ${step.text}`);
    }
    const { passed, failed, skipped, manual } = this.counts();
    lines.push("", "## Summary", "", `passed: ${passed}, failed: ${failed}, skipped: ${skipped}, manual: ${manual}`, "");
    return lines.join("\n");
  }

  /** Writes both files and returns the path of `results.md`. */
  write(): string {
    const file = path.join(this.dir, "results.md");
    writeFileSync(file, this.markdown());
    writeFileSync(
      path.join(this.dir, "results.json"),
      `${JSON.stringify({ ...this.header, results: this.entries, cleanup: this.cleanup, summary: this.counts() }, null, 2)}\n`,
    );
    return file;
  }
}
