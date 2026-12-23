/**
 * The page side of the phone checks: plain functions evaluated in the page,
 * the same code whichever transport drives the browser (Playwright on Android
 * Chrome or in the self-test, Safari's WebDriver on the iOS Simulator). They
 * measure and return structured findings; `checks.ts` judges them.
 *
 * Everything lives inside `probeLibrary`, which is sent to the page as source
 * text, so nothing in it may refer to anything outside it (imports, module
 * constants). `transport.ts` installs it once per page load as
 * `window.__devicesProbes` and calls its functions by name.
 */

/** What to find on the page: a role and accessible name, or a CSS selector, optionally inside another element. */
export interface Spec {
  role?: string;
  name?: string;
  /** The name must match in full (default), or only start with `name`. */
  exact?: boolean;
  selector?: string;
  within?: Spec;
  /** Only elements whose text includes this. */
  hasText?: string;
  /** Which of several matches, in document order (default 0). */
  index?: number;
}

export interface Box {
  found: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  name: string;
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface TapRecord {
  armed: boolean;
  events: { type: string; at: number; pointerType?: string }[];
  before: Record<string, string>;
  /** The styles sampled while held, at each of the `pressDelaysMs` after it went down. */
  pressed: { afterMs: number; styles: Record<string, string> }[];
  after: Record<string, string> | null;
  hoverMatches: boolean | null;
  touchToClickMs: number | null;
  downToClickMs: number | null;
  selection: string;
  contextMenu: boolean;
}

export function probeLibrary() {
  const w = window as unknown as Record<string, unknown>;
  const norm = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
  const round = (value: number) => Math.round(value * 10) / 10;

  const roles: Record<string, string> = {
    button: 'button, [role="button"], summary',
    link: 'a[href], [role="link"]',
    textbox:
      'input:not([type]), input[type="text"], input[type="search"], input[type="url"], input[type="email"], textarea, [role="textbox"], [contenteditable="true"]',
    combobox: '[role="combobox"]',
    dialog: '[role="dialog"], [role="alertdialog"]',
    menu: '[role="menu"]',
    menuitem: '[role="menuitem"]',
    option: '[role="option"]',
    toolbar: '[role="toolbar"]',
    status: '[role="status"]',
    complementary: 'aside, [role="complementary"]',
    navigation: 'nav, [role="navigation"]',
    region: 'section[aria-label], section[aria-labelledby], [role="region"]',
    list: 'ul, ol, [role="list"]',
    listitem: 'li, [role="listitem"]',
    group: '[role="group"]',
    heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
  };

  /** Text content as assistive tech reads it: without `aria-hidden` parts (shortcut hints, icons). */
  function textOf(element: Element): string {
    let text = "";
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
      else if (node instanceof Element && node.getAttribute("aria-hidden") !== "true") text += textOf(node);
    }
    return text;
  }

  function nameOf(element: Element): string {
    const label = element.getAttribute("aria-label");
    if (label) return norm(label);
    const by = element.getAttribute("aria-labelledby");
    if (by) return norm(by.split(/\s+/).map((id) => { const node = document.getElementById(id); return node ? textOf(node) : ""; }).join(" "));
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const labels = element.labels;
      if (labels && labels.length > 0) return norm(labels[0].textContent);
      return norm(element.placeholder || element.title);
    }
    return norm(textOf(element)) || norm(element.getAttribute("title"));
  }

  function visible(element: Element): boolean {
    if (element.closest("[inert], [aria-hidden='true']")) return false;
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none";
  }

  function all(spec: Spec, root: ParentNode = document): Element[] {
    const scope = spec.within ? find(spec.within, root) : root;
    if (!scope) return [];
    const selector = spec.selector ?? (spec.role ? roles[spec.role] : "*");
    if (!selector) throw new Error(`No selector for role ${spec.role}`);
    let found = [...scope.querySelectorAll(selector)].filter(visible);
    if (spec.hasText !== undefined) {
      const text = norm(spec.hasText);
      found = found.filter((element) => norm(element.textContent).includes(text));
    }
    if (spec.name !== undefined) {
      const wanted = norm(spec.name);
      found = found.filter((element) => {
        const name = nameOf(element);
        return spec.exact === false ? name.startsWith(wanted) : name === wanted;
      });
    }
    return found;
  }

  function find(spec: Spec, root: ParentNode = document): Element | null {
    return all(spec, root)[spec.index ?? 0] ?? null;
  }

  function boxOf(element: Element | null): Box {
    if (!element) return { found: false, x: 0, y: 0, width: 0, height: 0, cx: 0, cy: 0, name: "" };
    const box = element.getBoundingClientRect();
    return {
      found: true,
      x: round(box.x),
      y: round(box.y),
      width: round(box.width),
      height: round(box.height),
      cx: round(box.x + box.width / 2),
      cy: round(box.y + box.height / 2),
      name: nameOf(element).slice(0, 60),
    };
  }

  function describe(element: Element): string {
    const name = nameOf(element).slice(0, 40);
    return `${element.tagName.toLowerCase()}${name ? ` "${name}"` : ""}`;
  }

  /** The first background colour that isn't transparent, from `element` up. */
  function paintedBackground(element: Element | null): string {
    for (let node = element; node; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
    }
    return getComputedStyle(document.documentElement).backgroundColor;
  }

  function viewport() {
    const vv = window.visualViewport;
    return {
      innerWidth,
      innerHeight,
      clientWidth: document.documentElement.clientWidth,
      vvWidth: round(vv?.width ?? innerWidth),
      vvHeight: round(vv?.height ?? innerHeight),
      vvOffsetTop: round(vv?.offsetTop ?? 0),
      vvOffsetLeft: round(vv?.offsetLeft ?? 0),
      scale: vv?.scale ?? 1,
      scrollX: round(scrollX),
      scrollY: round(scrollY),
      landscape: innerWidth > innerHeight,
      dpr: devicePixelRatio,
    };
  }

  function insets(): Insets {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.cssText =
      "position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)";
    const style = getComputedStyle(probe);
    const result = {
      top: parseFloat(style.paddingTop),
      right: parseFloat(style.paddingRight),
      bottom: parseFloat(style.paddingBottom),
      left: parseFloat(style.paddingLeft),
    };
    probe.remove();
    return result;
  }

  /** The part of an element its scrolling or clipping ancestors leave on screen, or null if none. */
  function clipped(element: Element) {
    const box = element.getBoundingClientRect();
    let top = box.top;
    let bottom = box.bottom;
    let left = box.left;
    let right = box.right;
    for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowY !== "visible") {
        const rect = node.getBoundingClientRect();
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
      if (style.overflowX !== "visible") {
        const rect = node.getBoundingClientRect();
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
    }
    if (bottom - top <= 0 || right - left <= 0) return null;
    return { top, bottom, left, right, width: right - left, height: bottom - top };
  }

  const interactive = "a[href], button, input, textarea, select, [role=button], [role=menuitem], [role=option], [contenteditable=true], h1, h2, h3, [role=status]";

  return {
    /** Where the page is, and whether the signed-in app shell is showing. */
    state() {
      return {
        url: location.href,
        path: location.pathname,
        signedIn: document.querySelector("[data-app-shell]") !== null,
        phase: document.querySelector("[data-phase]")?.getAttribute("data-phase") ?? null,
        input: document.documentElement.dataset.input ?? null,
        title: document.title,
        userAgent: navigator.userAgent,
        reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
        coarse: matchMedia("(pointer: coarse)").matches,
        hoverFine: matchMedia("(hover: hover) and (pointer: fine)").matches,
        standalone: matchMedia("(display-mode: standalone)").matches,
        online: navigator.onLine,
        viewport: viewport(),
      };
    },

    locate(spec: Spec): Box {
      return boxOf(find(spec));
    },

    /** A field's value, or an element's text. */
    value(spec: Spec): string | null {
      const element = find(spec);
      if (!element) return null;
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value;
      return norm(element.textContent);
    },

    attribute(spec: Spec, name: string): string | null {
      return find(spec)?.getAttribute(name) ?? null;
    },

    count(spec: Spec): number {
      return all(spec).length;
    },

    /** Scrolls the element to the middle of its scroller and returns where it ended up. */
    reveal(spec: Spec): Box {
      const element = find(spec);
      element?.scrollIntoView({ block: "center", inline: "nearest" });
      return boxOf(element);
    },

    /** Focuses without a tap: for keyboard flows only; zoom checks tap for real. */
    focus(spec: Spec): boolean {
      const element = find(spec);
      if (element instanceof HTMLElement) element.focus();
      return element !== null && document.activeElement === element;
    },

    blur() {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },

    /** What has focus, its font size, and the zoom. */
    focused() {
      const active = document.activeElement;
      return {
        element: active && active !== document.body ? describe(active) : null,
        fontSize: active && active !== document.body ? getComputedStyle(active).fontSize : null,
        viewport: viewport(),
      };
    },

    styles(spec: Spec, properties: string[]) {
      const element = find(spec);
      if (!element) return null;
      const style = getComputedStyle(element);
      const result: Record<string, string> = {};
      for (const property of properties) result[property] = style.getPropertyValue(property).trim();
      return result;
    },

    /** Values of custom properties on the root, e.g. the motion tokens. */
    rootVars(names: string[]) {
      const style = getComputedStyle(document.documentElement);
      const result: Record<string, string> = {};
      for (const name of names) result[name] = style.getPropertyValue(name).trim();
      return result;
    },

    /** Whether the engine knows a CSS property (e.g. `-webkit-touch-callout` only exists in iOS WebKit). */
    supports(property: string, value: string) {
      return CSS.supports(property, value);
    },

    /** `:hover` rules outside `(hover: hover) and (pointer: fine)`, which would stick after a tap. */
    ungatedHoverRules() {
      const found: string[] = [];
      const visit = (rules: CSSRuleList, gated: boolean) => {
        for (const rule of rules) {
          const inside =
            gated ||
            (rule instanceof CSSMediaRule && /hover:\s*hover/.test(rule.conditionText) && /pointer:\s*fine/.test(rule.conditionText));
          if (rule instanceof CSSStyleRule && rule.selectorText.includes(":hover") && !inside) found.push(rule.selectorText);
          if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList) visit(rule.cssRules, inside);
        }
      };
      for (const sheet of document.styleSheets) {
        try {
          visit(sheet.cssRules, false);
        } catch {
          // A cross-origin sheet: not the app's.
        }
      }
      return found;
    },

    /**
     * Watches the next tap on `spec`: the time from touchend (and pointerdown) to click,
     * the element's styles while pressed (sampled `pressDelayMs` after it goes down) and
     * `afterDelayMs` after the click, whether a context menu opened, and what got selected.
     */
    armTap(spec: Spec, properties: string[], pressDelaysMs: number[], afterDelayMs: number) {
      const element = find(spec);
      if (!element) return false;
      const read = () => {
        const style = getComputedStyle(element);
        const result: Record<string, string> = {};
        for (const property of properties) result[property] = style.getPropertyValue(property).trim();
        return result;
      };
      const record: TapRecord = {
        armed: true,
        events: [],
        before: read(),
        pressed: [],
        after: null,
        hoverMatches: null,
        touchToClickMs: null,
        downToClickMs: null,
        selection: "",
        contextMenu: false,
      };
      w.__devicesTap = record;
      const types = ["pointerdown", "touchstart", "touchend", "pointerup", "click", "contextmenu"];
      const listener = (event: Event) => {
        const at = performance.now();
        record.events.push({ type: event.type, at: round(at), pointerType: (event as PointerEvent).pointerType });
        if (event.type === "pointerdown")
          for (const delay of pressDelaysMs) setTimeout(() => record.pressed.push({ afterMs: delay, styles: read() }), delay);
        if (event.type === "contextmenu") record.contextMenu = true;
        if (event.type === "click") {
          // Nothing else happens on this tap: the check only watches.
          const touchEnd = [...record.events].reverse().find((entry) => entry.type === "touchend");
          const down = record.events.find((entry) => entry.type === "pointerdown");
          record.touchToClickMs = touchEnd ? round(at - touchEnd.at) : null;
          record.downToClickMs = down ? round(at - down.at) : null;
          setTimeout(() => {
            record.after = read();
            record.hoverMatches = element.matches(":hover");
          }, afterDelayMs);
        }
      };
      for (const type of types) element.addEventListener(type, listener, { capture: true });
      setTimeout(() => {
        for (const type of types) element.removeEventListener(type, listener, { capture: true });
      }, 30_000);
      return true;
    },

    tapRecord(): TapRecord | null {
      const record = (w.__devicesTap as TapRecord | undefined) ?? null;
      if (record) record.selection = String(getSelection() ?? "");
      return record;
    },

    /** Prevents the next click on `spec` from doing anything (for press and long-press checks on harmless targets). */
    swallowNextClick(spec: Spec) {
      const element = find(spec);
      if (!element) return false;
      const stop = (event: Event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      element.addEventListener("click", stop, { capture: true, once: true });
      setTimeout(() => element.removeEventListener("click", stop, { capture: true }), 10_000);
      return true;
    },

    insets,

    /**
     * Interactive elements and headings inside `spec` (the whole page without one)
     * that reach into the safe-area insets: past the sides, above the top inset, or
     * below the bottom one.
     */
    intoInsets(spec: Spec | null, edges: ("top" | "bottom" | "sides")[]) {
      const area = insets();
      const scope = spec ? find(spec) : document.body;
      if (!scope) return { found: false, insets: area, offenders: [] as string[], checked: 0, box: boxOf(null) };
      const offenders: string[] = [];
      let checked = 0;
      const candidates = [scope, ...scope.querySelectorAll(interactive)].filter((element) => element.matches(interactive));
      const scrollers = new Set<Element>();
      for (const element of candidates) {
        if (!visible(element)) continue;
        const box = clipped(element);
        if (!box || box.width <= 1 || box.height <= 1 || box.bottom < 0 || box.top > innerHeight) continue;
        // Inside a sideways scroller (the format bar, a table): its own clipping keeps it clear.
        let sideways = element.parentElement;
        while (sideways && sideways !== scope && !/(auto|scroll)/.test(getComputedStyle(sideways).overflowX)) sideways = sideways.parentElement;
        const clippedSideways = sideways !== null && sideways !== scope && /(auto|scroll)/.test(getComputedStyle(sideways).overflowX);
        // Inside a list that scrolls: rows pass under the insets on their way; the list's own padding must clear them at its ends.
        let vertical = element.parentElement;
        while (vertical && vertical !== document.body && !(/(auto|scroll)/.test(getComputedStyle(vertical).overflowY) && vertical.scrollHeight > vertical.clientHeight + 1))
          vertical = vertical.parentElement;
        const inScroller = vertical !== null && vertical !== document.body;
        if (inScroller) scrollers.add(vertical as Element);
        checked++;
        const problems: string[] = [];
        if (edges.includes("sides") && !clippedSideways && (box.left < area.left - 0.5 || box.right > innerWidth - area.right + 0.5))
          problems.push(`sides ${round(box.left)}–${round(box.right)}`);
        if (!inScroller && edges.includes("top") && box.top < area.top - 0.5) problems.push(`top ${round(box.top)}`);
        if (!inScroller && edges.includes("bottom") && box.bottom > innerHeight - area.bottom + 0.5) problems.push(`bottom ${round(box.bottom)}`);
        if (problems.length > 0) offenders.push(`${describe(element)} (${problems.join(", ")})`);
      }
      for (const scroller of scrollers) {
        const rect = scroller.getBoundingClientRect();
        const style = getComputedStyle(scroller);
        const intoBottom = rect.bottom - (innerHeight - area.bottom);
        const intoTop = area.top - rect.top;
        if (edges.includes("bottom") && intoBottom > 0.5 && parseFloat(style.paddingBottom) + 0.5 < intoBottom)
          offenders.push(`${describe(scroller)} (scrolls ${round(intoBottom)} px into the bottom inset with ${style.paddingBottom} padding)`);
        if (edges.includes("top") && intoTop > 0.5 && parseFloat(style.paddingTop) + 0.5 < intoTop)
          offenders.push(`${describe(scroller)} (starts ${round(intoTop)} px into the top inset with ${style.paddingTop} padding)`);
      }
      return { found: true, insets: area, offenders, checked, box: boxOf(scope) };
    },

    /** `meta[name=theme-color]` and the colour painted at the top edge, under the status bar. */
    statusBar() {
      const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].filter(
        (meta) => !meta.media || matchMedia(meta.media).matches,
      );
      const top = document.elementFromPoint(innerWidth / 2, 1);
      return {
        themeColor: metas.map((meta) => meta.content),
        topEdge: paintedBackground(top),
        topElement: top ? describe(top) : null,
        statusBarStyle: document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')?.content ?? null,
      };
    },

    /** The formatting bar against the visual viewport, and the caret against the bar. */
    formatBar() {
      const bar = document.querySelector('[role="toolbar"][aria-label="Formatting"]');
      const vv = window.visualViewport;
      const vvBottom = (vv?.offsetTop ?? 0) + (vv?.height ?? innerHeight);
      const selection = getSelection();
      let caret: { top: number; bottom: number } | null = null;
      if (selection && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0).cloneRange();
        range.collapse(false);
        let rect = range.getBoundingClientRect();
        if (rect.height === 0 && range.startContainer instanceof Element) rect = range.startContainer.getBoundingClientRect();
        if (rect.height > 0) caret = { top: round(rect.top), bottom: round(rect.bottom) };
      }
      const box = bar?.getBoundingClientRect();
      return {
        shown: !!bar && visible(bar),
        barTop: box ? round(box.top) : null,
        barBottom: box ? round(box.bottom) : null,
        vvBottom: round(vvBottom),
        keyboardHeight: round(innerHeight - (vv?.height ?? innerHeight) - (vv?.offsetTop ?? 0)),
        caret,
        viewport: viewport(),
      };
    },

    /** Puts the caret at the end of the editor's text. */
    caretToEnd(spec: Spec) {
      const element = find(spec);
      if (!(element instanceof HTMLElement)) return false;
      element.focus();
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },

    /** Pastes text into an editor as the clipboard would (data setup only). */
    pasteText(spec: Spec, text: string) {
      const element = find(spec);
      if (!(element instanceof HTMLElement)) return false;
      element.focus();
      const transfer = new DataTransfer();
      transfer.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      return true;
    },

    /** Scroll containment: html/body and the inner scrollers' `overscroll-behavior`, and whether the page scrolls. */
    overscroll() {
      const root = getComputedStyle(document.documentElement);
      const body = getComputedStyle(document.body);
      const scrollers: { element: string; y: string; x: string; scrolls: string }[] = [];
      for (const element of document.querySelectorAll("*")) {
        if (!visible(element)) continue;
        const style = getComputedStyle(element);
        const y = /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
        const x = /(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
        if (!x && !y) continue;
        scrollers.push({
          element: describe(element),
          y: style.overscrollBehaviorY,
          x: style.overscrollBehaviorX,
          scrolls: [y && "y", x && "x"].filter(Boolean).join("+"),
        });
      }
      const before = scrollY;
      scrollTo(0, 200);
      const moved = scrollY;
      scrollTo(0, before);
      return {
        html: { y: root.overscrollBehaviorY, x: root.overscrollBehaviorX },
        body: { y: body.overscrollBehaviorY, x: body.overscrollBehaviorX },
        documentScrollHeight: document.documentElement.scrollHeight,
        innerHeight,
        pageMovedTo: moved,
        scrollers,
      };
    },

    /** A marker that a page reload (pull to refresh) would wipe. */
    mark(value: string) {
      w.__devicesMarker = value;
      return value;
    },
    marker() {
      return (w.__devicesMarker as string | undefined) ?? null;
    },

    /** The app shell against the viewport, and fixed chrome that ends below it. */
    shell() {
      const shell = document.querySelector("[data-app-shell]");
      const box = shell?.getBoundingClientRect();
      const vv = window.visualViewport;
      const below: string[] = [];
      for (const element of document.querySelectorAll(interactive)) {
        if (!visible(element)) continue;
        const position = getComputedStyle(element).position;
        const rect = element.getBoundingClientRect();
        if (position === "fixed" && rect.bottom > innerHeight + 0.5) below.push(describe(element));
      }
      return {
        found: !!box,
        top: box ? round(box.top) : null,
        height: box ? round(box.height) : null,
        innerHeight,
        vvHeight: round(vv?.height ?? innerHeight),
        scrollY: round(scrollY),
        belowViewport: below,
      };
    },

    /** What sticks out past the viewport's sides (as e2e/worst-case.spec.ts measures it). */
    overflow(spec: Spec | null) {
      const width = document.documentElement.clientWidth;
      const scope = spec ? find(spec) : document;
      const offScreen: string[] = [];
      if (scope) {
        for (const element of scope.querySelectorAll<HTMLElement>("button, a[href], input, textarea, select, [role=button]")) {
          if (!visible(element)) continue;
          let scroller: HTMLElement | null = element.parentElement;
          while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement;
          if (scroller && scroller !== document.documentElement && scroller !== document.body) continue;
          const box = element.getBoundingClientRect();
          if (box.left < -0.5 || box.right > width + 0.5) offScreen.push(`${describe(element)} (${round(box.left)}–${round(box.right)})`);
        }
      }
      return { pageWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), viewport: width, offScreen };
    },

    /** How an element moves: its keyframes, durations and current transform. */
    motion(spec: Spec) {
      const element = find(spec);
      if (!element) return null;
      const style = getComputedStyle(element);
      return {
        animationName: style.animationName,
        animationDuration: style.animationDuration,
        transitionProperty: style.transitionProperty,
        transitionDuration: style.transitionDuration,
        translate: style.translate,
        scale: style.scale,
        transform: style.transform,
        opacity: style.opacity,
      };
    },

    /**
     * Records the note screen's movement from now on: each phase it passes through
     * with its computed translate and opacity, and the longest transition seen.
     */
    watchNoteScreen() {
      const screen = document.querySelector("[data-phase]");
      const log: { phase: string | null; translate: string; opacity: string; at: number }[] = [];
      w.__devicesScreenLog = log;
      if (!screen) return false;
      const sample = () => {
        const style = getComputedStyle(screen);
        log.push({ phase: screen.getAttribute("data-phase"), translate: style.translate, opacity: style.opacity, at: round(performance.now()) });
      };
      const observer = new MutationObserver(sample);
      observer.observe(screen, { attributes: true, attributeFilter: ["data-phase", "style"] });
      // Sample frames too: the slide happens between attribute changes.
      const started = performance.now();
      const frame = () => {
        sample();
        if (performance.now() - started < 1200) requestAnimationFrame(frame);
        else observer.disconnect();
      };
      requestAnimationFrame(frame);
      return true;
    },
    noteScreenLog() {
      return (w.__devicesScreenLog as { phase: string | null; translate: string; opacity: string; at: number }[] | undefined) ?? [];
    },

    /** The service worker and the cached notes shell. */
    async serviceWorker() {
      const controller = navigator.serviceWorker?.controller ?? null;
      let cached = false;
      try {
        cached = !!(await caches.match(new URL("/notes", location.href).href));
      } catch {
        cached = false;
      }
      return { supported: "serviceWorker" in navigator, controlled: !!controller, state: controller?.state ?? null, shellCached: cached };
    },

    /** Notes in the tree, from the notebook rows' "name: N notes" titles. */
    noteCount() {
      let total = 0;
      for (const button of document.querySelectorAll<HTMLElement>("[data-tree-row] > button[title]")) {
        const match = /:\s*([\d,]+) notes?$/.exec(button.title);
        if (match) total += Number(match[1].replace(/,/g, ""));
      }
      return total;
    },

    /** Starts recording frame times and long tasks (where the engine reports them). */
    startFrames() {
      const frames: number[] = [];
      const longTasks: number[] = [];
      let last = performance.now();
      let running = true;
      const tick = (now: number) => {
        frames.push(now - last);
        last = now;
        if (running) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      let observer: PerformanceObserver | null = null;
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) longTasks.push(entry.duration);
        });
        observer.observe({ type: "longtask", buffered: false });
      } catch {
        observer = null;
      }
      w.__devicesFrames = {
        stop: () => {
          running = false;
          observer?.disconnect();
          return { frames: frames.slice(1), longTasks, longTasksSupported: observer !== null };
        },
      };
      return true;
    },
    stopFrames() {
      const recorder = w.__devicesFrames as { stop: () => { frames: number[]; longTasks: number[]; longTasksSupported: boolean } } | undefined;
      if (!recorder) return null;
      const { frames, longTasks, longTasksSupported } = recorder.stop();
      const sorted = [...frames].sort((a, b) => a - b);
      const at = (fraction: number) => (sorted.length ? round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]) : 0);
      return {
        count: frames.length,
        median: at(0.5),
        p95: at(0.95),
        worst: sorted.length ? round(sorted[sorted.length - 1]) : 0,
        over50: frames.filter((frame) => frame > 50).length,
        longTasks: longTasks.length,
        longTaskTotal: round(longTasks.reduce((sum, value) => sum + value, 0)),
        longTasksSupported,
      };
    },

    /** Scrolls an element by `dy` (a fallback where the transport can't swipe). */
    scrollBy(spec: Spec, dy: number) {
      const element = find(spec);
      if (!element) return null;
      element.scrollBy(0, dy);
      return element.scrollTop;
    },

    /** The open note's tag chips (the Tags group's buttons), each with whether the probes count it as visible, and why not. */
    tagChips() {
      const group = document.querySelector('[role="group"][aria-label="Tags"]');
      if (!group) return { group: false, chips: [] as { name: string; visible: boolean; why: string | null }[] };
      const chips = [...group.querySelectorAll("button")].map((button) => {
        const hiddenBy = button.closest("[inert], [aria-hidden='true']");
        const box = button.getBoundingClientRect();
        const why = hiddenBy ? `inside ${describe(hiddenBy)} (${hiddenBy.hasAttribute("inert") ? "inert" : "aria-hidden"})` : box.width <= 0 || box.height <= 0 ? "zero size" : null;
        return { name: nameOf(button), visible: visible(button), why };
      });
      return { group: true, chips };
    },

    /** The box of the nearest ancestor of `spec` that scrolls vertically (the page's if none). */
    scrollerOf(spec: Spec): Box {
      let node = find(spec)?.parentElement ?? null;
      while (node && node !== document.body) {
        const overflow = getComputedStyle(node).overflowY;
        if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return boxOf(node);
        node = node.parentElement;
      }
      return boxOf(document.documentElement);
    },

    /** The first control Tab reaches from the top of the page (document order, tabindex ≥ 0, visible), as "tag \"name\"". */
    firstTabbable(): string | null {
      const candidates = document.querySelectorAll<HTMLElement>('a[href], button, input, textarea, select, summary, [tabindex], [contenteditable="true"]');
      for (const element of candidates) {
        if (element.tabIndex < 0 || (element as HTMLButtonElement).disabled || !visible(element)) continue;
        return describe(element);
      }
      return null;
    },

    /** Whether `spec` (or something inside it) has focus. */
    isFocused(spec: Spec): boolean {
      const element = find(spec);
      const active = document.activeElement;
      return !!element && !!active && (element === active || element.contains(active));
    },

    /**
     * The element itself, for a WebDriver transport: execute-script returns it as a
     * web element reference (W3C "JSON clone"), which Element Click and Send Keys take.
     */
    element(spec: Spec): Element | null {
      return find(spec);
    },

    /** The control under a point (the nearest interactive ancestor of what is hit), as a web element reference. */
    elementAt(x: number, y: number): Element | null {
      const hit = document.elementFromPoint(x, y);
      if (!hit) return null;
      return (
        hit.closest(
          'a[href], button, input, textarea, select, label, summary, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="tab"], [role="combobox"], [role="switch"], [role="checkbox"], [contenteditable="true"], [tabindex]',
        ) ?? hit
      );
    },

    /** A click from script on what `spec` finds: synthetic, `isTrusted` false. For a control a finger can't reach (outside the visible area). */
    clickSpec(spec: Spec): string | null {
      const element = find(spec);
      if (!(element instanceof HTMLElement)) return null;
      element.click();
      return describe(element);
    },

    /** A click from script on the control under a point (focusing it first if it is a field): synthetic, `isTrusted` false. */
    scriptClickAt(x: number, y: number): string | null {
      const hit = document.elementFromPoint(x, y);
      if (!hit) return null;
      const field = hit.closest('input, textarea, select, [contenteditable="true"]');
      if (field instanceof HTMLElement) field.focus();
      const target = hit.closest('a[href], button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="combobox"], label, summary') ?? hit;
      if (target instanceof HTMLElement) target.click();
      else target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return describe(target);
    },

    /** The rendering engine, by features rather than the user agent (Chromium emulating an iPhone sends Safari's). */
    engine(): "webkit" | "blink" | "gecko" | "unknown" {
      if ("chrome" in window) return "blink";
      if (typeof (w as { GestureEvent?: unknown }).GestureEvent === "function") return "webkit";
      if (CSS.supports("-moz-appearance", "none")) return "gecko";
      return "unknown";
    },

    /**
     * The input calibration's overlay: a transparent layer over the whole viewport, on
     * top of everything, that records what a tap delivers (type, pointerType, where,
     * isTrusted, and whether the page got user activation from it). Read and cleared
     * with `readInputProbe`, taken out with `removeInputProbe`. With `moves` (the swipe
     * test) it also records pointermove/touchmove and cancels, and takes every touch
     * itself (touch-action: none), so a drag on it is a drag, not a scroll.
     */
    armInputProbe(moves = false) {
      document.getElementById("__devices-input-probe")?.remove();
      const overlay = document.createElement("div");
      overlay.id = "__devices-input-probe";
      overlay.style.cssText =
        `position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;background:transparent;cursor:pointer;touch-action:${moves ? "none" : "manipulation"};-webkit-user-select:none;user-select:none;-webkit-touch-callout:none`;
      const events: { type: string; pointerType: string | null; x: number; y: number; trusted: boolean; activation: boolean | null; at: number }[] = [];
      w.__devicesInputEvents = events;
      const activation = () => {
        const state = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
        return state ? state.isActive : null;
      };
      const record = (event: Event) => {
        let x = NaN;
        let y = NaN;
        if (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) {
          const touch = event.changedTouches[0] ?? event.touches[0];
          if (touch) {
            x = touch.clientX;
            y = touch.clientY;
          }
        } else if (event instanceof MouseEvent) {
          x = event.clientX;
          y = event.clientY;
        }
        events.push({
          type: event.type,
          pointerType: event instanceof PointerEvent ? event.pointerType : null,
          x: round(x),
          y: round(y),
          trusted: event.isTrusted,
          activation: activation(),
          at: round(performance.now()),
        });
      };
      const types = ["pointerdown", "touchstart", "mousedown", "pointerup", "touchend", "mouseup", "click"];
      if (moves) types.push("pointermove", "touchmove", "pointercancel", "touchcancel");
      for (const type of types) overlay.addEventListener(type, record, { passive: true });
      document.body.appendChild(overlay);
      return { width: innerWidth, height: innerHeight, scale: window.visualViewport?.scale ?? 1 };
    },

    /**
     * What the overlay recorded since the last read (and clears it), and whether it is
     * still :active: a press that went down and never came up leaves it so.
     */
    readInputProbe() {
      const events = (w.__devicesInputEvents as { type: string; pointerType: string | null; x: number; y: number; trusted: boolean; activation: boolean | null; at: number }[] | undefined) ?? [];
      const overlay = document.getElementById("__devices-input-probe");
      return { events: events.splice(0, events.length), active: !!overlay && overlay.matches(":active") };
    },

    removeInputProbe() {
      document.getElementById("__devices-input-probe")?.remove();
      delete w.__devicesInputEvents;
      return { scale: window.visualViewport?.scale ?? 1, scrollY: round(scrollY) };
    },

    /**
     * The typing calibration's fields: a text input and a contenteditable (the note
     * body is one, through ProseMirror) in a panel over the top of the page, each
     * recording keydown, beforeinput and input with isTrusted. The panel stops those
     * events there, so the app's own shortcuts never see them.
     */
    armTypingProbe() {
      document.getElementById("__devices-typing-probe")?.remove();
      const panel = document.createElement("div");
      panel.id = "__devices-typing-probe";
      panel.style.cssText =
        "position:fixed;left:10%;right:10%;top:12%;z-index:2147483647;display:flex;flex-direction:column;gap:12px;padding:12px;background:#222;border-radius:8px";
      const quiet = (element: HTMLElement) => {
        // 16 px so iOS doesn't zoom on focus; no autocapitalising or autocorrecting what is typed.
        element.style.cssText = "font-size:16px;min-height:44px;padding:8px;background:#fff;color:#000;border:1px solid #888";
        element.setAttribute("autocapitalize", "off");
        element.setAttribute("autocorrect", "off");
        element.setAttribute("autocomplete", "off");
        element.spellcheck = false;
      };
      const input = document.createElement("input");
      input.id = "__devices-typing-input";
      input.type = "text";
      input.setAttribute("aria-label", "Typing calibration input");
      quiet(input);
      const editable = document.createElement("div");
      editable.id = "__devices-typing-editable";
      editable.contentEditable = "true";
      editable.setAttribute("aria-label", "Typing calibration editor");
      quiet(editable);
      type TypingEvent = { type: string; key: string | null; inputType: string | null; trusted: boolean };
      const events: Record<string, TypingEvent[]> = { input: [], editable: [] };
      w.__devicesTypingEvents = events;
      for (const [kind, element] of [
        ["input", input],
        ["editable", editable],
      ] as const) {
        for (const type of ["keydown", "beforeinput", "input"]) {
          element.addEventListener(type, (event) => {
            events[kind].push({
              type,
              key: event instanceof KeyboardEvent ? event.key : null,
              inputType: event instanceof InputEvent ? event.inputType : null,
              trusted: event.isTrusted,
            });
          });
        }
      }
      for (const type of ["keydown", "keypress", "keyup", "beforeinput", "input"]) panel.addEventListener(type, (event) => event.stopPropagation());
      panel.append(input, editable);
      document.body.appendChild(panel);
      return { width: innerWidth, height: innerHeight };
    },

    /** Empties one of the typing calibration's fields, forgets its events, and takes focus off it. */
    resetTypingProbe(kind: "input" | "editable") {
      const input = document.getElementById("__devices-typing-input") as HTMLInputElement | null;
      const editable = document.getElementById("__devices-typing-editable");
      if (input) input.value = "";
      if (editable) editable.textContent = "";
      const events = w.__devicesTypingEvents as Record<string, unknown[]> | undefined;
      if (events) events[kind] = [];
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      return true;
    },

    /** What one of the typing calibration's fields holds (as is, not normalised), and its events since the last reset. */
    readTypingProbe(kind: "input" | "editable") {
      const input = document.getElementById("__devices-typing-input") as HTMLInputElement | null;
      const editable = document.getElementById("__devices-typing-editable");
      const events = (w.__devicesTypingEvents as Record<string, { type: string; key: string | null; inputType: string | null; trusted: boolean }[]> | undefined)?.[kind] ?? [];
      const element = kind === "input" ? input : editable;
      return {
        value: kind === "input" ? (input?.value ?? null) : (editable?.textContent ?? null),
        focused: !!element && document.activeElement === element,
        events: events.slice(),
      };
    },

    removeTypingProbe() {
      document.getElementById("__devices-typing-probe")?.remove();
      delete w.__devicesTypingEvents;
      return true;
    },

    /** Whether `spec` (or, without one, what has focus) is a contenteditable, as typing treats it, or a text field. */
    fieldKind(spec: Spec | null): "input" | "editable" {
      const element = spec ? find(spec) : document.activeElement;
      return element instanceof HTMLElement && element.isContentEditable ? "editable" : "input";
    },

    /**
     * Types from script into what has focus: `execCommand("insertText")`, which edits
     * as the editor would and fires input (React's onChange and ProseMirror's DOM
     * observer take it as typing), but no key events and, per the Input Events spec,
     * no beforeinput. Returns whether the command ran.
     */
    insertText(text: string): boolean {
      const active = document.activeElement;
      if (!active || active === document.body) return false;
      return document.execCommand("insertText", false, text);
    },

    /**
     * A key from script on what has focus: keydown, then keyup, as untrusted
     * KeyboardEvents (React's root listener and ProseMirror handle those; the browser
     * doesn't act on them, so Tab doesn't move focus). Returns whether keydown was cancelled.
     */
    dispatchKey(key: string, modifiers: string[]): boolean {
      const target = document.activeElement ?? document.body;
      const codes: Record<string, number> = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
      const keyCode = codes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
      const code = codes[key] ? key : key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key;
      const make = (type: string) => {
        const event = new KeyboardEvent(type, {
          key,
          code,
          bubbles: true,
          cancelable: true,
          composed: true,
          metaKey: modifiers.includes("Meta"),
          ctrlKey: modifiers.includes("Control"),
          altKey: modifiers.includes("Alt"),
          shiftKey: modifiers.includes("Shift"),
        });
        // Older handlers read keyCode/which, which the constructor can't set.
        Object.defineProperty(event, "keyCode", { get: () => keyCode });
        Object.defineProperty(event, "which", { get: () => keyCode });
        return event;
      };
      const proceed = target.dispatchEvent(make("keydown"));
      target.dispatchEvent(make("keyup"));
      return !proceed;
    },

    /**
     * Leaves a marker in this origin's site data (localStorage and an IndexedDB
     * database of its own), for a later session to look for (`siteData`).
     */
    async markSiteData(value: string) {
      localStorage.setItem("__devices-site-data", value);
      await new Promise<void>((resolve) => {
        const request = indexedDB.open("__devices-site-data", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("marker");
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
        request.onerror = () => resolve();
      });
      return location.origin;
    },

    /** Whether the markers `markSiteData` left are still here, and the IndexedDB databases this origin has. */
    async siteData() {
      const databases = typeof indexedDB.databases === "function" ? await indexedDB.databases().catch(() => null) : null;
      return {
        localStorage: localStorage.getItem("__devices-site-data"),
        indexedDB: databases ? databases.some((entry) => entry.name === "__devices-site-data") : null,
        databases: databases ? databases.map((entry) => entry.name ?? "").filter((name) => name !== "__devices-site-data") : null,
      };
    },

    /** The computed styles of a link on the signed-out landing page, loaded without its scripts in a hidden frame. */
    async landingLink(name: string, properties: string[]) {
      const html = await fetch("/", { credentials: "omit" }).then((response) => response.text());
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-same-origin");
      frame.style.cssText = "position:fixed;left:0;top:0;width:390px;height:800px;opacity:0;pointer-events:none;border:0";
      frame.srcdoc = html.replace("<head>", `<head><base href="${location.origin}/">`);
      document.body.appendChild(frame);
      await new Promise((resolve) => {
        frame.onload = resolve;
        setTimeout(resolve, 5000);
      });
      // Stylesheets inside load after the document does.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const doc = frame.contentDocument;
      const link = doc ? [...doc.querySelectorAll("a")].find((element) => norm(element.textContent) === name) : undefined;
      let result: Record<string, string> | null = null;
      if (link && frame.contentWindow) {
        const style = frame.contentWindow.getComputedStyle(link);
        result = {};
        for (const property of properties) result[property] = style.getPropertyValue(property).trim();
      }
      frame.remove();
      return result;
    },
  };
}

export type ProbeLibrary = ReturnType<typeof probeLibrary>;
export type ProbeName = keyof ProbeLibrary;

/** The script a transport evaluates to call one probe: installs the library if this page load hasn't got it. */
export function probeScript(name: ProbeName, args: unknown[]): string {
  return `var __name = function (target) { return target; };
var library = window.__devicesProbes || (window.__devicesProbes = (${probeLibrary.toString()})());
return library[${JSON.stringify(name)}].apply(null, ${JSON.stringify(args)});`;
}
