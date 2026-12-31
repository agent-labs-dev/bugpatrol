import type { RoutineStep, Locator as StableLocator } from '@bugpatrol/core';
import type { Locator, Page } from 'playwright';
import type { DriverAction, Observation, UiElement } from './types.js';

/** Keep refs tied to one observation while recording selectors that can be replayed. */
export async function observeDom(page: Page): Promise<UiElement[]> {
  return page.evaluate(() => {
    const candidates = [
      'a',
      'button',
      'input',
      'textarea',
      'select',
      '[role]',
      '[onclick]',
      '[tabindex]:not([tabindex="-1"])',
      '[contenteditable]',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'label',
      'summary',
      '[aria-expanded]',
    ].join(',');
    const result: UiElement[] = [];

    const unique = (selector: string) => {
      try {
        return document.querySelectorAll(selector).length === 1;
      } catch {
        return false;
      }
    };

    const selectorFor = (element: Element) => {
      if (element.id && unique(`#${CSS.escape(element.id)}`)) {
        return `#${CSS.escape(element.id)}`;
      }
      const testId = element.getAttribute('data-testid');
      if (testId) {
        const selector = `[data-testid="${CSS.escape(testId)}"]`;
        if (unique(selector)) {
          return selector;
        }
      }
      const parts: string[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        const current = node;
        const parent = current.parentElement;
        const siblings = parent ? Array.from(parent.children).filter((child) => child.tagName === current.tagName) : [];
        const index = siblings.indexOf(current) + 1;
        parts.unshift(`${current.tagName.toLowerCase()}${siblings.length > 1 ? `:nth-of-type(${index})` : ''}`);
        const selector = parts.join(' > ');
        if (unique(selector)) {
          return selector;
        }
      }
      return parts.join(' > ');
    };

    const trim = (value: string | null | undefined) => value?.trim().replace(/\s+/g, ' ') ?? '';
    const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const isAccessibilityHidden = (el: Element): boolean => {
      for (let cur: Element | null = el; cur; ) {
        const cs = getComputedStyle(cur);
        if (
          cur.hasAttribute('hidden') ||
          cur.getAttribute('aria-hidden') === 'true' ||
          cs.display === 'none' ||
          (cur !== el && cs.contentVisibility === 'hidden')
        ) {
          return true;
        }
        if (cur === el && (cs.visibility === 'hidden' || cs.visibility === 'collapse')) {
          return true;
        }
        const root = cur.getRootNode();
        cur = cur.assignedSlot ?? cur.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      return false;
    };
    const accessibleText = (
      node: Node,
      owner: Element,
      visited: Set<Element>,
      opts: {
        referencedRoot?: boolean;
        inHiddenRoot?: boolean;
        inLabelledBy?: boolean;
        visibilityHidden?: boolean;
      } = {},
    ): string => {
      if (node.nodeType === Node.TEXT_NODE) return opts.visibilityHidden ? '' : (node.textContent ?? '');
      if (!(node instanceof Element)) return '';
      if (node === owner || visited.has(node) || SKIP_TEXT_TAGS.has(node.tagName)) return '';
      const style = getComputedStyle(node);
      const hiddenSubtree =
        node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' || style.display === 'none';
      const inHiddenRoot = opts.referencedRoot ? isAccessibilityHidden(node) : Boolean(opts.inHiddenRoot);
      if (!inHiddenRoot && hiddenSubtree) {
        return node.tagName === 'BR' ? ' ' : '';
      }
      const nextVisibilityHidden = inHiddenRoot
        ? false
        : style.visibility === 'hidden' || style.visibility === 'collapse';
      visited.add(node);
      let chunk = '';
      if (!nextVisibilityHidden && !opts.inLabelledBy) {
        const labelledByIds = node.getAttribute('aria-labelledby');
        if (labelledByIds) {
          const ref = trim(
            labelledByIds
              .split(/\s+/)
              .map((id) => {
                const target = document.getElementById(id);
                return target
                  ? accessibleText(target, owner, new Set(visited), { referencedRoot: true, inLabelledBy: true })
                  : '';
              })
              .join(' '),
          );
          if (ref) chunk = ref;
        }
      }
      if (!chunk && !nextVisibilityHidden) {
        const ariaLabel = trim(node.getAttribute('aria-label'));
        if (ariaLabel) chunk = ariaLabel;
      }
      if (!chunk) {
        if (node instanceof HTMLImageElement && node.hasAttribute('alt') && !nextVisibilityHidden) {
          chunk = node.alt;
        } else {
          chunk = Array.from(node.childNodes)
            .map((child) =>
              accessibleText(child, owner, visited, {
                inHiddenRoot,
                inLabelledBy: opts.inLabelledBy,
                visibilityHidden: nextVisibilityHidden,
              }),
            )
            .join('');
        }
      }
      if (!chunk && !nextVisibilityHidden) {
        const title = trim(node.getAttribute('title'));
        if (title) chunk = title;
      }
      if (node.tagName === 'BR') {
        return chunk ? ` ${chunk} ` : ' ';
      }
      const isInline =
        style.display === 'inline' || style.display === 'contents' || style.display.startsWith('inline-');
      return !isInline && chunk ? ` ${chunk} ` : chunk;
    };
    const isListedControl = (
      el: Element | null,
    ): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement =>
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLButtonElement;
    const implicitRole = (tag: string, type: string | undefined): string => {
      const roles: Record<string, string> = {
        a: 'link',
        button: 'button',
        select: 'combobox',
        textarea: 'textbox',
        label: 'label',
      };
      const inputRoles: Record<string, string> = {
        checkbox: 'checkbox',
        radio: 'radio',
        button: 'button',
        submit: 'button',
        reset: 'button',
        search: 'searchbox',
        file: 'button',
        number: 'spinbutton',
        range: 'slider',
      };
      if (tag === 'input') {
        return inputRoles[type ?? ''] ?? 'textbox';
      }
      if (/^h[1-6]$/.test(tag)) {
        return 'heading';
      }
      return roles[tag] ?? 'button';
    };

    for (const element of Array.from(document.querySelectorAll(candidates))) {
      if (result.length >= 150) {
        break;
      }
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const tabIndex = element.getAttribute('tabindex');
      const known = element.matches(
        'a,button,input,textarea,select,[role],[onclick],h1,h2,h3,h4,h5,h6,label,summary,[aria-expanded]',
      );
      const validTabIndex = tabIndex === null || Number(tabIndex) >= 0;
      const validEditable = element.getAttribute('contenteditable') !== 'false';
      if (!validTabIndex && !known && !element.matches('[contenteditable]')) {
        continue;
      }
      if (!validEditable && !known && tabIndex === null) {
        continue;
      }
      const hasArea = rect.width > 0 && rect.height > 0;
      const inViewport = rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
      if (!hasArea || !inViewport) {
        continue;
      }
      const displayed = style.display !== 'none' && style.visibility !== 'hidden';
      const visible = Number(style.opacity) > 0.01;
      const checkedVisibility = element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (!displayed || !visible || !checkedVisibility) {
        continue;
      }
      const html = element as HTMLElement;
      const input = element as HTMLInputElement;
      const tag = element.tagName.toLowerCase();
      let labelTarget: Element | null = null;
      if (tag === 'label') {
        // The control is listed in its place, unless the label stands in for
        // a hidden one, as a styled label does for a file input.
        const forId = element.getAttribute('for');
        const candidate =
          (forId && document.getElementById(forId)) || (element instanceof HTMLLabelElement ? element.control : null);
        if (isListedControl(candidate)) {
          labelTarget = candidate;
          if (candidate.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
            continue;
          }
        }
      }
      const type = input.type?.toLowerCase();
      const forControl = tag === 'label' && labelTarget !== null;
      const interactive = !/^h[1-6]$/.test(tag) && (tag !== 'label' || forControl);
      const role = element.getAttribute('role') || implicitRole(tag, type);
      const labelledBy = element
        .getAttribute('aria-labelledby')
        ?.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      const associated = isListedControl(element)
        ? trim(
            Array.from(element.labels ?? [])
              .map((label) => accessibleText(label, element, new Set(), { referencedRoot: true }))
              .join(' '),
          )
        : '';
      const text = trim(html.innerText || element.textContent);
      const name = trim(
        element.getAttribute('aria-label') ||
          labelledBy ||
          associated ||
          element.getAttribute('placeholder') ||
          element.getAttribute('alt') ||
          element.getAttribute('title') ||
          text,
      );
      if (!interactive && !text) {
        continue;
      }
      const value =
        tag === 'input' || tag === 'textarea' || tag === 'select'
          ? type === 'password'
            ? '••••'
            : input.value
          : undefined;
      result.push({
        ref: `e${result.length + 1}`,
        role,
        name,
        text,
        value,
        testId: element.getAttribute('data-testid') || undefined,
        selector: selectorFor(element),
        box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        interactive,
        enabled: !input.disabled && element.getAttribute('aria-disabled') !== 'true',
        focused: document.activeElement === element,
        checked:
          type === 'checkbox' || type === 'radio' ? input.checked : element.getAttribute('aria-checked') === 'true',
        expanded:
          tag === 'summary'
            ? Boolean(element.parentElement instanceof HTMLDetailsElement && element.parentElement.open)
            : element.hasAttribute('aria-expanded')
              ? element.getAttribute('aria-expanded') === 'true'
              : undefined,
      });
    }
    return result;
  });
}

/**
 * Visible text rendered in the viewport, including plain copy outside
 * interactive elements and text split across inline nodes, while excluding
 * hidden, sr-only, and scrolled-out text.
 */
export async function observeVisibleText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const MAX_CHARS = 50_000;
    const isBlock = (style: CSSStyleDeclaration) =>
      style.display !== 'inline' && style.display !== 'contents' && !style.display.startsWith('inline-');
    const parentOf = (el: Element): Element | null => {
      if (el.assignedSlot) return el.assignedSlot;
      if (el.parentElement) return el.parentElement;
      const root = el.getRootNode();
      return root instanceof ShadowRoot ? root.host : null;
    };
    const isVisuallyHiddenStyle = (style: CSSStyleDeclaration, rect: DOMRect) => {
      if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') return true;
      if (rect.width <= 1 && rect.height <= 1 && style.overflow === 'hidden') return true;
      return false;
    };
    const clipBoxFor = (el: Element) => {
      let left = 0;
      let top = 0;
      let right = innerWidth;
      let bottom = innerHeight;
      for (let cur: Element | null = el; cur; cur = parentOf(cur)) {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || Number(cs.opacity) <= 0.01) return null;
        if (cs.display === 'contents') continue;
        const cr = cur.getBoundingClientRect();
        if (isVisuallyHiddenStyle(cs, cr)) return null;
        if (
          cur !== document.body &&
          cur !== document.documentElement &&
          /(hidden|clip|scroll|auto)/.test(`${cs.overflowX} ${cs.overflowY}`)
        ) {
          left = Math.max(left, cr.left);
          top = Math.max(top, cr.top);
          right = Math.min(right, cr.right);
          bottom = Math.min(bottom, cr.bottom);
          if (right <= left || bottom <= top) return null;
        }
        if (cs.position === 'fixed') break;
      }
      return { left, top, right, bottom };
    };
    type ClipBox = { left: number; top: number; right: number; bottom: number };
    const rectIntersects = (r: DOMRect, clip: ClipBox) => {
      if (r.width <= 0 || r.height <= 0) return false;
      const visibleW = Math.min(r.right, clip.right) - Math.max(r.left, clip.left);
      const visibleH = Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top);
      return visibleW > Math.min(1, r.width * 0.25) && visibleH > Math.min(4, r.height * 0.25);
    };
    const rectInside = (r: DOMRect, clip: ClipBox) =>
      r.width > 0 &&
      r.height > 0 &&
      r.left >= clip.left - 0.5 &&
      r.right <= clip.right + 0.5 &&
      r.top >= clip.top - 0.5 &&
      r.bottom <= clip.bottom + 0.5;
    const rectsVisibleIn = (rects: DOMRectList | DOMRect[], clip: ClipBox) => {
      for (const r of Array.from(rects)) {
        if (rectIntersects(r, clip)) return true;
      }
      return false;
    };
    const range = document.createRange();
    const visibleTextSlice = (node: Text, raw: string, clip: ClipBox): string => {
      const sliceRange = (start: number, end: number): string => {
        if (start >= end) return '';
        range.setStart(node, start);
        range.setEnd(node, end);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        if (rects.length === 0 || !rects.some((r) => rectIntersects(r, clip))) return '';
        if (rects.every((r) => rectInside(r, clip))) return raw.slice(start, end);
        if (end - start <= 1) return raw.slice(start, end);
        const mid = (start + end) >> 1;
        const leftPart = sliceRange(start, mid);
        const rightPart = sliceRange(mid, end);
        if (leftPart && rightPart && !/\s$/.test(leftPart) && !/^\s/.test(rightPart)) {
          const boundary = raw.slice(Math.max(start, mid - 1), Math.min(end, mid + 1));
          if (/\s/.test(boundary)) return `${leftPart} ${rightPart}`;
        }
        return leftPart + rightPart;
      };
      // Fast path for nodes completely outside or completely inside the clip box.
      range.selectNodeContents(node);
      const allRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (allRects.length === 0 || !allRects.some((r) => rectIntersects(r, clip))) return '';
      if (allRects.every((r) => rectInside(r, clip))) return raw;
      // Split explicit newlines first so preserved lines stay separated cleanly.
      if (raw.includes('\n')) {
        const parts: string[] = [];
        let offset = 0;
        while (offset < raw.length) {
          const nl = raw.indexOf('\n', offset);
          const lineEnd = nl === -1 ? raw.length : nl;
          const piece = sliceRange(offset, lineEnd);
          if (piece) parts.push(piece);
          if (nl === -1) break;
          offset = nl + 1;
        }
        return parts.join('\n');
      }
      return sliceRange(0, raw.length);
    };

    const lines: string[] = [];
    let current = '';
    let total = 0;
    const flush = () => {
      const cleaned = current.replace(/\s+/g, ' ').trim();
      current = '';
      if (!cleaned) return;
      lines.push(cleaned);
      total += cleaned.length + 1;
    };

    const visit = (node: Node) => {
      if (total >= MAX_CHARS) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const textNode = node as Text;
        const raw = textNode.nodeValue ?? '';
        if (!raw) return;
        const parent =
          textNode.parentElement ?? (textNode.parentNode instanceof ShadowRoot ? textNode.parentNode.host : null);
        if (!parent || SKIP_TAGS.has(parent.tagName)) return;
        const owner = textNode.assignedSlot ?? parent;
        const style = getComputedStyle(owner);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          Number(style.opacity) <= 0.01 ||
          (style.display !== 'contents' && !owner.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        ) {
          return;
        }
        const clip = clipBoxFor(owner);
        if (!clip) return;
        const visible = visibleTextSlice(textNode, raw, clip);
        if (!visible) return;
        if (visible.includes('\n')) {
          const segs = visible.split('\n');
          for (let i = 0; i < segs.length; i++) {
            current += segs[i]!;
            if (i < segs.length - 1) flush();
          }
        } else {
          current += visible;
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      if (SKIP_TAGS.has(el.tagName)) return;
      if (el.tagName === 'BR') {
        flush();
        return;
      }
      const style = getComputedStyle(el);
      if (style.display === 'none' || Number(style.opacity) <= 0.01) return;
      const block = isBlock(style);
      if (block) flush();
      if (el instanceof HTMLSelectElement) {
        if (style.visibility !== 'hidden' && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          const clip = clipBoxFor(el);
          const selected = el.selectedOptions[0]?.textContent?.trim();
          if (clip && selected && rectsVisibleIn([el.getBoundingClientRect()], clip)) {
            current += (current ? ' ' : '') + selected;
          }
        }
        if (block) flush();
        return;
      }
      let children: Node[];
      if (el instanceof HTMLSlotElement) {
        const assigned = el.assignedNodes({ flatten: true });
        children = assigned.length > 0 ? assigned : Array.from(el.childNodes);
      } else if (el.shadowRoot) {
        children = Array.from(el.shadowRoot.childNodes);
      } else {
        children = Array.from(el.childNodes);
      }
      for (const child of children) {
        visit(child);
        if (total >= MAX_CHARS) break;
      }
      if (block) flush();
    };

    if (document.body) visit(document.body);
    flush();
    return lines.join('\n').slice(0, MAX_CHARS);
  });
}

export type ResolvedTarget = {
  locator?: Locator;
  point?: { x: number; y: number };
  degraded: boolean;
  element?: UiElement;
};

/**
 * Prefer replayable locators; a stored point remains the last resort. With
 * `waitMs`, a target that has a name (a test id, or a role and a name) gets
 * that long to appear before a looser match is used: a replayed step can run
 * before its element renders, such as a field that shows only once the field
 * above it is filled, and the stored selector or point then lands on another
 * element, or on none.
 */
export async function resolveTarget(
  page: Page,
  target: string | StableLocator,
  lastObservation?: Observation,
  waitMs = 0,
): Promise<ResolvedTarget> {
  if (typeof target === 'string') {
    const element = lastObservation?.elements.find((item) => item.ref === target);
    if (!element?.selector) {
      throw new Error(`Unknown element ref: ${target}`);
    }
    return { locator: page.locator(element.selector), degraded: false, element };
  }
  const named: Locator[] = [];
  if (target.testId) {
    const escaped = target.testId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    named.push(page.locator(`[data-testid="${escaped}"]`));
  }
  if (target.role && target.name) {
    named.push(
      page.getByRole(target.role as Parameters<Page['getByRole']>[0], {
        name: target.name,
        exact: true,
      }),
    );
  }
  const looser: Locator[] = [];
  if (target.text) {
    looser.push(page.getByText(target.text, { exact: true }));
  }
  if (target.selector) {
    looser.push(page.locator(target.selector));
  }
  const deadline = Date.now() + waitMs;
  let found = await firstPresent(named);
  while (!found && named.length && Date.now() < deadline) {
    await page.waitForTimeout(250);
    found = await firstPresent(named);
  }
  found ??= await firstPresent(looser);
  if (found) {
    return { locator: found, degraded: false };
  }
  if (target.point) {
    return { point: target.point, degraded: true };
  }
  throw new Error('Target not found');
}

async function firstPresent(locators: Locator[]): Promise<Locator | undefined> {
  for (const locator of locators) {
    if (await locator.count().catch(() => 0)) {
      return locator.first();
    }
  }
  return undefined;
}

/** Store a stable replay handle before the observation ref expires. */
export function locatorFor(element: UiElement): StableLocator {
  return {
    testId: element.testId,
    role: element.role,
    name: element.name,
    text: element.text,
    selector: element.selector,
    point: {
      x: element.box.x + element.box.width / 2,
      y: element.box.y + element.box.height / 2,
    },
  };
}

/** Record a platform-independent step after a driver action succeeds. */
export function stepFor(action: DriverAction, element?: UiElement, fallback?: StableLocator): RoutineStep {
  const target = element ? locatorFor(element) : fallback;
  switch (action.kind) {
    case 'tap':
      if (!target) {
        throw new Error('Tap needs a target');
      }
      return { kind: 'tap', target, ...(action.dialog ? { dialog: action.dialog } : {}) };
    case 'type':
      return {
        kind: 'type',
        target,
        value: action.value,
        submit: action.submit,
        ...(action.append ? { append: true } : {}),
      };
    case 'scroll':
      return { kind: 'scroll', direction: action.direction, target };
    case 'press':
      return { kind: 'press', key: action.key };
    case 'back':
      return { kind: 'back' };
    case 'open':
      return { kind: 'open', url: action.url };
    case 'wait':
      return { kind: 'wait', ms: action.ms };
    case 'window':
      return { kind: 'window', match: action.match };
    case 'viewport':
      return { kind: 'viewport', width: action.width, height: action.height };
    case 'upload':
      if (!target) {
        throw new Error('Upload needs a target');
      }
      return { kind: 'upload', target, file: action.file };
    case 'request':
    case 'run':
    case 'session':
      return action;
  }
}
