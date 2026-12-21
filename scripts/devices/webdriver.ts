/**
 * A minimal W3C WebDriver client over `fetch`, enough to drive Safari on the
 * iOS Simulator through Apple's `safaridriver`: sessions, navigation, scripts,
 * elements, actions (touch, keys), cookies and screenshots.
 * https://www.w3.org/TR/webdriver2/
 */

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

export class WebDriverError extends Error {
  constructor(
    readonly error: string,
    message: string,
    readonly status: number,
  ) {
    super(`${error}: ${message}`);
  }
}

export type Action = Record<string, unknown>;

/**
 * The id in a web element reference, as execute-script returns a DOM element
 * (W3C "JSON clone": `{ "element-6066-…": id }`; older drivers used `ELEMENT`), or null.
 */
export function elementIdOf(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = record[ELEMENT] ?? record.ELEMENT;
  return typeof id === "string" ? id : null;
}

export interface InputSource {
  type: "pointer" | "key" | "none";
  id: string;
  parameters?: { pointerType: "touch" | "mouse" | "pen" };
  actions: Action[];
}

/** W3C key values for the keys the checks press. */
export const keys: Record<string, string> = {
  Enter: "\uE007",
  Escape: "\uE00C",
  Tab: "\uE004",
  Backspace: "\uE003",
  Shift: "\uE008",
  Control: "\uE009",
  Alt: "\uE00A",
  Meta: "\uE03D",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
};

export class WebDriverSession {
  private constructor(
    readonly base: string,
    readonly id: string,
    readonly capabilities: Record<string, unknown>,
  ) {}

  static async create(base: string, capabilities: Record<string, unknown>, timeoutMs = 120_000): Promise<WebDriverSession> {
    const value = (await request(base, "POST", "/session", { capabilities: { alwaysMatch: capabilities } }, timeoutMs)) as {
      sessionId: string;
      capabilities: Record<string, unknown>;
    };
    return new WebDriverSession(base, value.sessionId, value.capabilities);
  }

  private call(method: string, path: string, body?: unknown, timeoutMs?: number) {
    return request(this.base, method, `/session/${this.id}${path}`, body, timeoutMs);
  }

  navigate(url: string) {
    return this.call("POST", "/url", { url }, 120_000);
  }
  currentUrl() {
    return this.call("GET", "/url") as Promise<string>;
  }
  refresh() {
    return this.call("POST", "/refresh", {}, 120_000);
  }
  execute(script: string, args: unknown[] = []) {
    return this.call("POST", "/execute/sync", { script, args }, 60_000);
  }
  /** Runs `script` and resolves with what it passes to the callback given as its last argument. */
  executeAsync(script: string, args: unknown[] = []) {
    return this.call("POST", "/execute/async", { script, args }, 90_000);
  }
  setTimeouts(timeouts: { script?: number; pageLoad?: number; implicit?: number }) {
    return this.call("POST", "/timeouts", timeouts);
  }
  async findElement(css: string): Promise<string> {
    const value = (await this.call("POST", "/element", { using: "css selector", value: css })) as Record<string, string>;
    return value[ELEMENT];
  }
  async activeElement(): Promise<string> {
    const value = (await this.call("GET", "/element/active")) as Record<string, string>;
    return value[ELEMENT];
  }
  click(element: string) {
    return this.call("POST", `/element/${element}/click`, {});
  }
  sendKeys(element: string, text: string) {
    return this.call("POST", `/element/${element}/value`, { text });
  }
  performActions(actions: InputSource[]) {
    return this.call("POST", "/actions", { actions }, 60_000);
  }
  releaseActions() {
    return this.call("DELETE", "/actions");
  }
  addCookie(cookie: { name: string; value: string; path?: string; domain?: string; secure?: boolean; httpOnly?: boolean; expiry?: number; sameSite?: "Lax" | "Strict" | "None" }) {
    return this.call("POST", "/cookie", { cookie });
  }
  async screenshot(): Promise<Buffer> {
    const value = (await this.call("GET", "/screenshot", undefined, 60_000)) as string;
    return Buffer.from(value, "base64");
  }
  windowRect() {
    return this.call("GET", "/window/rect") as Promise<{ x: number; y: number; width: number; height: number }>;
  }
  delete() {
    return this.call("DELETE", "", undefined, 30_000);
  }
}

async function request(base: string, method: string, path: string, body: unknown, timeoutMs = 30_000): Promise<unknown> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json; charset=utf-8" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload: { value?: unknown } = {};
  try {
    payload = text ? (JSON.parse(text) as { value?: unknown }) : {};
  } catch {
    throw new WebDriverError("invalid response", `${response.status} ${text.slice(0, 200)}`, response.status);
  }
  const value = payload.value as { error?: string; message?: string } | undefined;
  if (!response.ok || (value && typeof value === "object" && typeof value.error === "string")) {
    throw new WebDriverError(value?.error ?? "unknown error", value?.message ?? `HTTP ${response.status}`, response.status);
  }
  return payload.value;
}
