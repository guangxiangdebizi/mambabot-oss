// The few DOM parts the page modules under test touch, so they run in Node without a browser.
// Layout is not simulated: what depends on it is checked in Chromium (scripts/e2e-*.mjs).

class FakeNode {
  constructor(tag, text = '') {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.data = text;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.scrollTop = 0;
    this.classList = {
      add: (...c) => { this.className = [...new Set([...this.classes(), ...c])].join(' '); },
      remove: (...c) => { this.className = this.classes().filter((x) => !c.includes(x)).join(' '); },
      contains: (c) => this.classes().includes(c),
      toggle: (c, on = !this.classes().includes(c)) => { this.classList[on ? 'add' : 'remove'](c); return on; },
    };
  }

  classes() { return this.className.split(/\s+/).filter(Boolean); }

  get children() { return this.childNodes.filter((n) => n.tagName !== '#TEXT'); }

  get firstChild() { return this.childNodes[0] || null; }

  get textContent() { return this.tagName === '#TEXT' ? this.data : this.childNodes.map((n) => n.textContent).join(''); }

  set textContent(v) { this.replaceChildren(...(v === '' || v === null ? [] : [String(v)])); }

  append(...nodes) {
    for (const x of nodes) {
      const n = x instanceof FakeNode ? x : new FakeNode('#text', String(x));
      n.remove();
      n.parentNode = this;
      this.childNodes.push(n);
    }
  }

  appendChild(n) { this.append(n); return n; }

  replaceChildren(...nodes) {
    for (const n of this.childNodes) n.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
    this.parentNode = null;
  }

  setAttribute(k, v) { this.attributes[k] = String(v); }

  getAttribute(k) { return this.attributes[k] ?? null; }

  /** One simple selector: `tag`, `.class` or `tag.class`. */
  querySelectorAll(sel) {
    const [, tag, cls] = /^([a-z]*)(?:\.([\w-]+))?$/.exec(sel);
    const hit = (n) => (!tag || n.tagName === tag.toUpperCase()) && (!cls || n.classes().includes(cls));
    return this.children.flatMap((n) => [...(hit(n) ? [n] : []), ...n.querySelectorAll(sel)]);
  }

  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }

  /** Runs the listeners; resolves when the asynchronous ones are done. */
  fire(type, props = {}) {
    const e = { type, target: this, preventDefault() { e.defaultPrevented = true; }, stopPropagation() {}, ...props };
    return Promise.all((this.listeners[type] || []).map((fn) => fn(e)));
  }

  click() { return this.disabled ? Promise.resolve([]) : this.fire('click'); }

  focus() { globalThis.document.activeElement = this; }
}

/** Installs a `document` holding one element per id; returns them by id. */
export function fakeDocument(ids = {}) {
  const byId = Object.fromEntries(Object.entries(ids).map(([id, tag]) => [id, new FakeNode(tag)]));
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => new FakeNode('#text', text),
    getElementById: (id) => byId[id] || null,
    addEventListener() {},
  };
  return byId;
}

/** A promise settled from outside: a request that is still under way. */
export function pending() {
  const p = {};
  p.promise = new Promise((resolve, reject) => { Object.assign(p, { resolve, reject }); });
  return p;
}

export const tick = () => new Promise((r) => { setImmediate(r); });
