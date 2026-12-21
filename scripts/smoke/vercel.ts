/**
 * The real redeploy for 4.15: the Vercel CLI (`vercel` if installed, otherwise
 * `npx --yes vercel@latest`) redeploys the deployment the app's URL points at
 * to production, then waits until the URL serves the new one.
 */
import { spawn, spawnSync } from "node:child_process";
import type { Redeployer } from "./world";

function cliCommand(): string[] {
  const installed = spawnSync("vercel", ["--version"], { encoding: "utf8" });
  return installed.status === 0 ? ["vercel"] : ["npx", "--yes", "vercel@latest"];
}

function run(command: string[], args: string[], log?: (line: string) => void): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], [...command.slice(1), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const take = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      if (log) for (const line of text.split("\n")) if (line.trim()) log(line.trim());
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

/** The deployment `target` currently resolves to: its id and unique URL. */
async function inspect(command: string[], target: string, scope: string[]): Promise<{ id: string; url: string }> {
  const { code, output } = await run(command, ["inspect", target, "--json", ...scope]);
  if (code !== 0) throw new Error(`vercel inspect ${target} failed: ${output.trim().split("\n").slice(-2).join(" ")}`);
  const start = output.indexOf("{");
  try {
    const parsed = JSON.parse(output.slice(start)) as { id?: string; uid?: string; url?: string };
    const id = parsed.id ?? parsed.uid ?? "";
    if (id && parsed.url) return { id, url: parsed.url.replace(/^https?:\/\//, "") };
  } catch {
    // Older CLIs print text: fall back to what it names.
  }
  const id = /dpl_[A-Za-z0-9]+/.exec(output)?.[0] ?? "";
  const url = /[a-z0-9-]+\.vercel\.app/.exec(output)?.[0] ?? "";
  if (!id || !url) throw new Error("couldn't read the deployment's id and URL from `vercel inspect`");
  return { id, url };
}

/** A redeployer for `appUrl`, or the reason there can't be one. */
export function vercelRedeployer(appUrl: string, vercelScope: string | null): Redeployer | string {
  const command = cliCommand();
  const scope = vercelScope ? ["--scope", vercelScope] : [];
  const whoami = spawnSync(command[0], [...command.slice(1), "whoami", ...scope], { encoding: "utf8" });
  if (whoami.status !== 0) return "the Vercel CLI isn't signed in: run `npx vercel login` (and pass --vercel-scope <team> if the project is a team's)";
  const host = new URL(appUrl).host;
  return {
    url: appUrl,
    describe: `redeploy: \`${command.join(" ")} redeploy <current production deployment> --environment production\`, signed in as ${whoami.stdout.trim().split("\n").pop()}`,
    redeploy: async (log) => {
      const before = await inspect(command, host, scope);
      log(`${host} serves ${before.id} (${before.url}); redeploying it to production…`);
      const { code, output } = await run(command, ["redeploy", before.url, "--environment", "production", ...scope], log);
      if (code !== 0) throw new Error(`vercel redeploy failed: ${output.trim().split("\n").slice(-2).join(" ")}`);
      const deadline = Date.now() + 5 * 60_000;
      for (;;) {
        const after = await inspect(command, host, scope);
        if (after.id !== before.id) return `${host} moved from ${before.id} to ${after.id}`;
        if (Date.now() > deadline) throw new Error(`${host} still serves ${before.id} five minutes after the redeploy`);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    },
    close: async () => undefined,
  };
}
