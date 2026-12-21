/**
 * `smoke --self-test`: the smoke test against a local world, as the end-to-end
 * tests build it (`playwright.config.ts`, `e2e/support/env.ts`): the fake
 * GitHub and a production build of the app on ports of their own, the app
 * pointed at the fake, with the e2e allow list and `ENABLE_DEV_ROUTES`. Both
 * accounts sign in through the fake GitHub's account chooser instead of a
 * person, GitHub's API is the fake's, and 4.15 redeploys through the e2e
 * stand-in (a proxy that serves a changed service worker).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { chromium } from "@playwright/test";
import { captureSignIn, fakeChooserDriver, fakeOperator } from "./sign-in";
import { runSmoke, type RunOptions } from "./run";

const started: ChildProcess[] = [];

/** Stops what the self-test started, by PID. */
function stopAll() {
  for (const child of started) {
    if (child.exitCode === null && child.pid) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
}
process.on("exit", stopAll);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130));

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitFor(url: string, timeout: number, child: ChildProcess) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`${url}: its server exited with ${child.exitCode}`);
    const ok = await fetch(url).then((response) => response.status < 500, () => false);
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`${url} didn't answer within ${timeout / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function start(command: string, args: string[], env: Record<string, string>, log: string): ChildProcess {
  const out = createWriteStream(log);
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  started.push(child);
  return child;
}

function runToEnd(command: string, args: string[], env: Record<string, string>, log: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(log, { flags: "a" });
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    started.push(child);
    let output = "";
    const take = (chunk: Buffer) => {
      output += chunk.toString();
      out.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

export async function selfTest(
  options: Pick<RunOptions, "headed" | "only" | "waitAccess"> & { skipBuild: boolean; withoutToken: boolean },
): Promise<number> {
  const appPort = process.env.SMOKE_APP_PORT ?? "3410";
  const fakePort = process.env.SMOKE_FAKE_GITHUB_PORT ?? "4410";
  // e2e/support/env.ts reads its ports when it loads.
  process.env.E2E_APP_PORT = appPort;
  process.env.E2E_FAKE_GITHUB_PORT = fakePort;
  const { appEnv, appUrl, fakeGitHubEnv, fakeGitHubUrl, members } = await import("../../e2e/support/env");
  const { connectFakeGitHub } = await import("../../test/fake-github/client");
  const { startDeployment } = await import("../../e2e/support/service-worker");

  for (const port of [appPort, fakePort]) {
    if (await portInUse(Number(port))) {
      console.error(`✘ Port ${port} is taken: set SMOKE_APP_PORT / SMOKE_FAKE_GITHUB_PORT to free ones`);
      return 2;
    }
  }
  const logs = path.join("manual-results", "self-test-logs");
  mkdirSync(logs, { recursive: true });

  console.log(`Self-test: the fake GitHub on ${fakeGitHubUrl}, the app on ${appUrl} (logs in ${logs}/)`);
  const fake = start(process.execPath, ["--import", "tsx", "test/fake-github/main.ts"], fakeGitHubEnv, path.join(logs, "fake-github.log"));
  await waitFor(`${fakeGitHubUrl}/_fake/health`, 30_000, fake);

  const next = path.join("node_modules", "next", "dist", "bin", "next");
  if (!options.skipBuild) {
    for (let attempt = 1; ; attempt++) {
      console.log(`Building the app (next build, attempt ${attempt})…`);
      const build = await runToEnd(process.execPath, [next, "build"], appEnv, path.join(logs, "build.log"));
      if (build.code === 0) break;
      // AGENTS.md: a Next.js advisory makes the build exit with SecurityFatalError; running it again gets past it.
      if (attempt < 3 && build.output.includes("SecurityFatalError")) continue;
      console.error(`✘ next build failed (exit ${build.code}); see ${logs}/build.log`);
      return 2;
    }
  }
  const server = start(process.execPath, [next, "start", "--port", appPort], appEnv, path.join(logs, "app.log"));
  await waitFor(appUrl, 60_000, server);

  const logins = { owner: members.owner, second: members.stranger };
  const control = connectFakeGitHub(fakeGitHubUrl);
  for (const login of Object.values(logins)) await control.addUser({ login });

  const authDir = path.join("manual-results", ".auth-self-test");
  const browser = await chromium.launch();
  try {
    console.log("Signing both accounts in through the fake GitHub's login flow:");
    for (const account of ["owner", "second"] as const) await captureSignIn(browser, appUrl, account, authDir, fakeOperator(logins));
  } finally {
    await browser.close();
  }
  const tokens = await control.accessTokensFor(logins.owner);
  const deployment = await startDeployment();

  return runSmoke({
    app: appUrl,
    authDir,
    headed: options.headed,
    yes: true,
    redeploy: true,
    waitAccess: options.waitAccess,
    githubApi: fakeGitHubUrl,
    vercelScope: null,
    only: options.only,
    selfTest: {
      // Without a token, GitHub's side goes through the app's own routes, as on a Mac without the GitHub CLI.
      token: options.withoutToken ? null : tokens[tokens.length - 1],
      signIn: fakeChooserDriver(appUrl, logins),
      redeployer: {
        url: deployment.url,
        describe: "stand-in for a redeploy: the e2e deployment proxy (e2e/support/service-worker.ts) starts serving a changed service worker script",
        redeploy: async () => {
          deployment.deployNewVersion();
          return "the proxy serves the next version";
        },
        close: () => deployment.close(),
      },
      environment: [
        `self-test: fake GitHub ${fakeGitHubUrl}, production build on ${appUrl} (ENABLE_DEV_ROUTES=1, e2e allow list), sign-ins through the fake's account chooser`,
      ],
    },
  });
}
