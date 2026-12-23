/**
 * Keeps Safari's session working through a run (the checks' `SessionKeeper`).
 * Safari under WebDriver can lose its session mid-run: the window goes away
 * ("no such window"), the session is gone ("invalid session id"), or a request
 * never answers and every one after it waits behind it. `SafariTransport`
 * notices (its `lost`); this then quits that session (bounded), starts a new one
 * on the same simulator (ios.ts `restart`: Safari quit and relaunched, the third
 * try after restarting safaridriver), signs it in as the run did at the start
 * (main.ts `ensureSignedIn`: the simulator's kept sign-in, the saved cookies, or
 * the owner), and redoes the input and typing calibrations. A session lost
 * during the calibrations is recovered the same way. Each recovery is one line
 * in the log, and `summary` gives the device's header line: how many sessions
 * the run took, and why.
 */
import { calibrateSession } from "./calibrate";
import type { SafariTransport } from "./ios";
import type { SessionKeeper } from "./transport";

export class SafariKeeper implements SessionKeeper {
  private readonly recoveries: string[] = [];
  private calibration: { input: string; swipes: string; typing: string } | null = null;

  constructor(
    private readonly transport: SafariTransport,
    private readonly slug: string,
    /** results.md's header lines. */
    private readonly environment: string[],
    /** Signs the session in as the start of the run did; resolves with how. */
    readonly signIn: () => Promise<string>,
    private readonly log: (line: string) => void,
  ) {}

  lost() {
    return this.transport.lost;
  }

  /**
   * The calibrations of a session. The first session's go to the header as they
   * always have; a later session's only where they found something different.
   * Returns why the session was lost during them, or null.
   */
  private async calibrate(quiet: boolean) {
    const lines: string[] = [];
    await calibrateSession(this.transport, this.slug, lines, quiet ? () => undefined : this.log, () => this.lost() !== null);
    const lost = this.lost();
    if (lost) return lost;
    const summary = (kind: string) => lines.find((line) => line.startsWith(`${this.slug} ${kind}: `))?.slice(`${this.slug} ${kind}: `.length) ?? "";
    const found = { input: summary("input"), swipes: summary("swipes"), typing: summary("typing") };
    if (!this.calibration) this.environment.push(...lines);
    else
      for (const kind of ["input", "swipes", "typing"] as const)
        if (found[kind] !== this.calibration[kind]) this.environment.push(`${this.slug} ${kind} (session ${this.transport.sessionsStarted}): ${found[kind]}`);
    this.calibration = found;
    return null;
  }

  /**
   * The first session's calibrations; a session lost during them is replaced (and
   * calibrated) here. Before them, a marker goes into the app's site data, so each
   * new session can report whether it starts with it or empty (`summary`), and the
   * transport signs a new session in as this does (5.13's restart).
   */
  async start() {
    this.transport.signIn = () => this.signIn();
    await this.transport.markSiteData().catch((error: unknown) => this.log(`    couldn't leave a marker in the site data (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`));
    const lost = await this.calibrate(false);
    if (lost) await this.recover(`during the calibrations (${lost})`);
  }

  async recover(after: string) {
    const failures: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.transport.restart();
        await this.signIn();
        const lost = await this.calibrate(true);
        if (!lost) {
          this.recoveries.push(after);
          this.log(
            `    Safari's session was lost ${after}: started session ${this.transport.sessionsStarted}, signed in and calibrated again${failures.length ? ` (after ${failures.length} that failed: ${failures.join("; ")})` : ""}`,
          );
          return;
        }
        failures.push(`lost during the calibrations (${lost})`);
      } catch (error) {
        failures.push(error instanceof Error ? error.message.split("\n")[0] : String(error));
      }
    }
    this.recoveries.push(`${after}, and no new session worked`);
    this.log(`    Safari's session was lost ${after}, and no new session worked: ${failures.join("; ")}`);
    throw new Error(`Safari's session was lost ${after}, and no new session worked (${failures.join("; ")})`);
  }

  /** The header line, e.g. "ipad sessions: 3 (recovered after losing it during 5.08 (…); 1 started by 5.13 to apply Reduce Motion)". */
  summary() {
    const notes = [
      ...(this.recoveries.length ? [`recovered after losing it ${this.recoveries.join("; ")}`] : []),
      ...(this.transport.restartsForReducedMotion ? [`${this.transport.restartsForReducedMotion} started by 5.13 to apply Reduce Motion`] : []),
    ];
    return `${this.slug} sessions: ${this.transport.sessionsStarted}${notes.length ? ` (${notes.join("; ")})` : ""}`;
  }

  /** The header line on what a new session starts with, e.g. "iphone site data: new sessions start with empty site data …", or null with no new session. */
  siteData() {
    const report = this.transport.siteDataReport();
    return report ? `${this.slug} site data: ${report}` : null;
  }
}
