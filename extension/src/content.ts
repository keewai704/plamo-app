import { needsTranslation } from "./lib/language";
import type { BackgroundMessage, ContentMessage, PageState, TranslateResult } from "./lib/messages";
import { loadSettings, type Settings } from "./lib/settings";

declare global {
  // The script is injected on every command; only the first injection may register listeners.
  var __kotobaLoaded: boolean | undefined;
}

const CONCURRENCY = 4;
const RESCAN_DELAY_MS = 600;
const OVERLAY_ID = "kotoba-overlay";
const EXCLUDED =
  "script,style,noscript,textarea,input,select,option,code,pre,kbd,samp,var,svg,math,canvas,template," +
  "[hidden],[aria-hidden='true'],.sr-only,.visually-hidden,.visuallyhidden,.screen-reader-text," +
  `[translate="no"],.notranslate,[contenteditable=""],[contenteditable="true"],#${OVERLAY_ID}`;
/** Menus and the footer: translated where they stand, never absorbed by a block around them. */
const CHROME = "nav,footer,[role='navigation'],[role='contentinfo']";
/** Inline emphasis that a label line keeps while it is translated. */
const FORMATTED = "strong,em,b,i,u,mark,sup,sub";
/** Blocks of prose. The text of each leaf block is replaced with its translation. */
const UNIT_SELECTOR =
  "p,li,td,th,dt,dd,h1,h2,h3,h4,h5,h6,blockquote,figcaption,summary,caption,legend,label," +
  "div,section,article,main,header,footer,aside,nav,form,fieldset";

function requestTranslation(text: string): Promise<TranslateResult> {
  const message: BackgroundMessage = { type: "translate", text };
  return chrome.runtime.sendMessage(message);
}

// --- Overlay ---------------------------------------------------------------

const OVERLAY_STYLE = `
  :host { all: initial; position: fixed; z-index: 2147483647; }
  .card {
    box-sizing: border-box; width: min(420px, calc(100vw - 16px)); max-height: 50vh; overflow: auto;
    padding: 12px 14px; border-radius: 10px; font: 14px/1.6 system-ui, sans-serif;
    color: #1c2321; background: #fff; box-shadow: 0 6px 24px rgb(0 0 0 / 28%); white-space: pre-wrap;
  }
  .card[data-state="loading"]::before {
    content: ""; display: block; width: 18px; height: 18px; border-radius: 50%;
    border: 2px solid #6b7572; border-top-color: transparent; animation: spin .8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .card[data-state="error"] { color: #b3261e; }
  @media (prefers-color-scheme: dark) {
    .card { color: #e7ecea; background: #1f2624; }
    .card[data-state="error"] { color: #f2b8b5; }
  }
`;

function closeOverlay(): void {
  document.getElementById(OVERLAY_ID)?.remove();
  document.removeEventListener("pointerdown", onOutsidePointer, true);
  document.removeEventListener("keydown", onEscape, true);
}

function onOutsidePointer(event: Event): void {
  if ((event.target as Element | null)?.id !== OVERLAY_ID) closeOverlay();
}

function onEscape(event: KeyboardEvent): void {
  if (event.key === "Escape") closeOverlay();
}

function openOverlay(anchor: DOMRect | undefined): HTMLElement {
  closeOverlay();
  const host = document.createElement("div");
  host.id = OVERLAY_ID;
  host.style.left = `${Math.max(8, Math.min(anchor?.left ?? 8, window.innerWidth - 428))}px`;
  if (anchor && anchor.bottom < window.innerHeight * 0.6) {
    host.style.top = `${anchor.bottom + 8}px`;
  } else {
    host.style.bottom = "8px";
  }
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = OVERLAY_STYLE;
  const card = document.createElement("div");
  card.className = "card";
  card.setAttribute("role", "status");
  shadow.append(style, card);
  document.documentElement.append(host);
  document.addEventListener("pointerdown", onOutsidePointer, true);
  document.addEventListener("keydown", onEscape, true);
  return card;
}

function setOverlay(card: HTMLElement, state: "loading" | "done" | "error", text: string): void {
  card.dataset.state = state;
  card.textContent = text;
  card.setAttribute("aria-busy", String(state === "loading"));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function showSelection(text: string): Promise<void> {
  const selection = window.getSelection();
  const anchor = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : undefined;
  const card = openOverlay(anchor);
  setOverlay(card, "loading", "");
  try {
    const result = await requestTranslation(selection?.toString() || text);
    if (result.ok) setOverlay(card, "done", result.text);
    else setOverlay(card, "error", result.error);
  } catch (error) {
    setOverlay(card, "error", messageOf(error));
  }
}

function showError(message: string): void {
  setOverlay(openOverlay(undefined), "error", message);
}

// --- Page text -------------------------------------------------------------

/** The text of an element without the parts the page reads as code or leaves untranslated. */
function inlineText(element: Element): string {
  let text = "";
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue ?? "";
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as Element;
      if (child.tagName === "BR") text += " ";
      else if (!child.matches(EXCLUDED) && !child.matches(CHROME)) text += inlineText(child);
    }
  }
  return text;
}

/** The text nodes of an element that hold words, skipping code and page chrome. */
function textNodesOf(element: Element): Text[] {
  const nodes: Text[] = [];
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (/\p{L}/u.test(node.nodeValue ?? "")) nodes.push(node as Text);
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as Element;
      if (!child.matches(EXCLUDED) && !child.matches(CHROME)) nodes.push(...textNodesOf(child));
    }
  }
  return nodes;
}

/**
 * A label line such as "**Test Files**: 3 passed · 3 total". Its emphasis stays
 * because each piece is translated where it stands instead of as one sentence.
 */
function isLabelLine(element: HTMLElement, text: string): boolean {
  if (text.length > 160 || /[.!?。！？]$/.test(text)) return false;
  let formatted = 0;
  for (const child of element.querySelectorAll(FORMATTED)) {
    if (/\p{L}/u.test(unitText(child))) formatted++;
  }
  return formatted >= 2;
}

function unitText(element: Element): string {
  return inlineText(element).replace(/\s+/g, " ").trim();
}

/** Adds the translation after any leading icon, so that icons stay in front of the label. */
function insertTranslation(element: Element, text: string): Text {
  const node = document.createTextNode(text);
  let anchor: Node | null = element.firstChild;
  while (anchor && anchor.nodeType === Node.ELEMENT_NODE && !/\p{L}/u.test((anchor as Element).textContent ?? "")) {
    anchor = anchor.nextSibling;
  }
  element.insertBefore(node, anchor);
  return node;
}

/** File names and identifiers, which read worse translated. */
function looksLikeCode(text: string): boolean {
  return !/\s/.test(text) && /[._/\\]/.test(text) && /\p{L}/u.test(text);
}

/** The links, buttons and summaries of a block that carry a label. */
function labelsOf(element: HTMLElement): HTMLElement[] {
  return [...element.querySelectorAll<HTMLElement>("a, button, summary")];
}

/**
 * Leaf blocks of prose. A block that is only a link, or a list of labels, is
 * translated link by link: a file name stays as it is, and labels are not run
 * together into one sentence.
 */
function collectUnits(): HTMLElement[] {
  const body = document.body;
  if (!body) return [];
  const candidates = new Set<HTMLElement>();
  for (const element of body.querySelectorAll<HTMLElement>(UNIT_SELECTOR)) {
    if (element.closest(EXCLUDED) || element.isContentEditable) continue;
    if (!/\p{L}/u.test(unitText(element))) continue;
    candidates.add(element);
  }

  const nested = new Set<HTMLElement>();
  for (const element of candidates) {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (candidates.has(parent)) nested.add(parent);
    }
  }

  const units = new Set<HTMLElement>();
  for (const element of candidates) {
    if (nested.has(element)) {
      // A container can still carry a label of its own, such as a job name above its log.
      for (const link of element.querySelectorAll<HTMLElement>(":scope > a, :scope > button, :scope > summary")) {
        if (/\p{L}/u.test(unitText(link)) && !link.querySelector(UNIT_SELECTOR)) units.add(link);
      }
      continue;
    }
    const text = unitText(element);
    if (looksLikeCode(text)) continue;

    const links = labelsOf(element);
    const whole = links.find((link) => unitText(link) === text);
    if (whole) {
      // A single label: a file name stays as it is, a menu item is translated.
      if (text.includes(" ") || element.closest(CHROME)) units.add(whole);
      continue;
    }
    if (links.length >= 2 && !/[.!?。！？]$/.test(text)) {
      // A menu or a list of labels: translate each one where it stands.
      for (const link of links) if (unitText(link).includes(" ")) units.add(link);
      continue;
    }
    units.add(element);
  }
  return [...units];
}

interface Unit {
  target: HTMLElement | Text;
  text: string;
}

/**
 * Replaces the text of each block with its translation, keeping icons and images,
 * and remembers the original nodes so that the page can be put back as it was.
 * Only what the reader is about to see is sent to the server.
 */
class PageSession {
  private readonly settings: Settings;
  private readonly queue: Unit[] = [];
  private readonly scheduled = new WeakSet<HTMLElement>();
  /** Text nodes taken out of a block, with where they belong. */
  private readonly removed: { parent: Node; next: Node | null; node: Text }[] = [];
  /** The translation put in place of each unit. */
  private readonly inserted = new Map<HTMLElement | Text, Text>();
  /** Blocks this session rewrote, whose mutations are its own doing. */
  private readonly replaced = new WeakSet<Element>();
  private readonly observer: IntersectionObserver;
  private readonly mutations: MutationObserver;
  private running = 0;
  private stopped = false;
  private scanTimer: number | undefined;

  constructor(settings: Settings) {
    this.settings = settings;
    this.observer = new IntersectionObserver((entries) => this.onIntersect(entries), { rootMargin: "400px" });
    // Infinite feeds and other pages built by scripts keep adding prose.
    this.mutations = new MutationObserver((records) => {
      if (records.every((record) => this.replaced.has(record.target as Element))) return;
      this.scheduleScan();
    });
    if (document.body) this.mutations.observe(document.body, { childList: true, subtree: true });
    this.scan();
  }

  get active(): boolean {
    return !this.stopped;
  }

  restore(): void {
    this.halt();
    for (const node of this.inserted.values()) node.remove();
    this.inserted.clear();
    for (const { parent, next, node } of this.removed.reverse()) {
      if (next && next.parentNode === parent) parent.insertBefore(node, next);
      else parent.appendChild(node);
    }
    this.removed.length = 0;
  }

  /**
   * Takes the words out of a block, keeping its icons, images and symbols. Alt text
   * and aria labels stay on their elements, so the icons keep looking like icons.
   */
  private removeText(element: Element): void {
    for (const node of [...element.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node as Text;
        if (!/\p{L}/u.test(text.data)) continue;
        this.removed.push({ parent: element, next: text.nextSibling, node: text });
        text.remove();
      } else if (
        node.nodeType === Node.ELEMENT_NODE &&
        !(node as Element).matches(EXCLUDED) &&
        !(node as Element).matches(CHROME)
      ) {
        this.removeText(node as Element);
      }
    }
  }

  private halt(): void {
    this.stopped = true;
    this.observer.disconnect();
    this.mutations.disconnect();
    if (this.scanTimer !== undefined) clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    this.queue.length = 0;
  }

  private scheduleScan(): void {
    if (this.stopped || this.scanTimer !== undefined) return;
    this.scanTimer = window.setTimeout(() => {
      this.scanTimer = undefined;
      this.scan();
    }, RESCAN_DELAY_MS);
  }

  private scan(): void {
    if (this.stopped) return;
    for (const element of collectUnits()) {
      if (this.scheduled.has(element)) continue;
      this.scheduled.add(element);
      this.observer.observe(element);
    }
  }

  private onIntersect(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      this.observer.unobserve(entry.target);
      const element = entry.target as HTMLElement;
      const text = unitText(element);
      if (!text || !needsTranslation(text, this.settings.target)) continue;
      if (isLabelLine(element, text) || element.matches("a, button, summary")) {
        // Keep the label's own element: the translation goes where its words were,
        // so a flex menu item keeps its width and its icon.
        for (const node of textNodesOf(element)) {
          const piece = node.data.trim();
          if (piece && needsTranslation(piece, this.settings.target)) this.queue.push({ target: node, text: piece });
        }
      } else {
        this.queue.push({ target: element, text });
      }
    }
    this.pump();
  }

  private pump(): void {
    while (!this.stopped && this.running < CONCURRENCY && this.queue.length > 0) {
      const unit = this.queue.shift()!;
      this.running++;
      void this.translateUnit(unit).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async translateUnit(unit: Unit): Promise<void> {
    let result: TranslateResult;
    try {
      result = await requestTranslation(unit.text);
    } catch (error) {
      // The extension was reloaded or removed while this page stayed open.
      if (this.stopped) return;
      this.halt();
      showError(messageOf(error));
      return;
    }
    if (this.stopped) return;
    if (!result.ok) {
      this.halt();
      showError(result.error);
      return;
    }
    const translated = result.text.trim();
    if (!translated || translated === unit.text) return;

    if (unit.target instanceof Text) {
      const text = unit.target;
      const parent = text.parentNode;
      if (!parent) return;
      const leading = /^\s*/.exec(text.data)?.[0] ?? "";
      const trailing = /\s*$/.exec(text.data)?.[0] ?? "";
      const node = document.createTextNode(`${leading}${translated}${trailing}`);
      this.removed.push({ parent, next: text.nextSibling, node: text });
      parent.insertBefore(node, text);
      text.remove();
      if (parent instanceof Element) this.replaced.add(parent);
      this.inserted.set(unit.target, node);
      return;
    }

    this.replaced.add(unit.target);
    this.removeText(unit.target);
    this.inserted.set(unit.target, insertTranslation(unit.target, translated));
  }
}

// --- Page commands ---------------------------------------------------------

let session: PageSession | undefined;

function failure(error: unknown): PageState {
  return { active: false, error: messageOf(error) };
}

async function setPage(active: boolean): Promise<PageState> {
  if (active && !session?.active) {
    session = new PageSession(await loadSettings());
  } else if (!active && session) {
    const current = session;
    session = undefined;
    current.restore();
  }
  return { active: session?.active ?? false };
}

async function togglePage(): Promise<PageState> {
  return setPage(!(session?.active ?? false));
}

/** Starts over with the current settings, so that a new target language is used. */
async function retranslate(): Promise<PageState> {
  const settings = await loadSettings();
  session?.restore();
  session = new PageSession(settings);
  return { active: session.active };
}

if (!globalThis.__kotobaLoaded) {
  globalThis.__kotobaLoaded = true;
  chrome.runtime.onMessage.addListener((message: ContentMessage, _sender, sendResponse) => {
    switch (message.type) {
      case "set-page":
        void setPage(message.active).then(sendResponse, (error: unknown) => sendResponse(failure(error)));
        return true;
      case "toggle-page":
        void togglePage().then(sendResponse, (error: unknown) => sendResponse(failure(error)));
        return true;
      case "retranslate":
        void retranslate().then(sendResponse, (error: unknown) => sendResponse(failure(error)));
        return true;
      case "page-state":
        sendResponse({ active: session?.active ?? false } satisfies PageState);
        break;
      case "show-selection":
        void showSelection(message.text);
        sendResponse();
        break;
    }
  });
}
