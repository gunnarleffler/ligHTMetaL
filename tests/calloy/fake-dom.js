/**
 * fake-dom.js — the smallest DOM that the component's render layer actually touches.
 *
 * Not a general DOM: no CSS, no layout, no selectors. It exists so the DOM modules
 * (dom.js / render.js / view-month.js / index.js) can be exercised under `node --test`
 * without adding a jsdom dependency. Layout geometry itself is tested in plan.test.js.
 */

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    // A real CSSStyleDeclaration needs setProperty() for custom properties (--*); a plain
    // assignment is silently dropped in a browser. Record the calls so a test can prove dom.js
    // routes them that way instead of by assignment (spec §11.6#30, scenario A-80).
    this.style = {
      __setProps: [],
      setProperty(k, v) {
        this.__setProps.push(k);
        this[k] = String(v);
      },
    };
    this._classes = new Set();
    this._text = '';
    this.listeners = new Map();
    const classes = this._classes;
    this.classList = {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const want = force === undefined ? !classes.has(c) : Boolean(force);
        if (want) classes.add(c); else classes.delete(c);
        return want;
      },
    };
  }

  get className() { return [...this._classes].join(' '); }
  set className(v) {
    // Mutate in place: `classList` holds a reference to this Set.
    this._classes.clear();
    for (const c of String(v).split(/\s+/)) if (c) this._classes.add(c);
  }

  get textContent() {
    if (this._text !== '') return this._text;
    return this.children.map((c) => c.textContent ?? '').join('');
  }
  set textContent(v) { this._text = String(v); this.children = []; }

  get firstChild() { return this.children[0] ?? null; }

  setAttribute(key, value) {
    this.attributes[key] = String(value);
    if (key === 'class') this.className = value;
  }

  getAttribute(key) { return key in this.attributes ? this.attributes[key] : null; }

  removeAttribute(key) { delete this.attributes[key]; }

  appendChild(node) {
    // Real DOM: a textContent set earlier is a text *node* child, so appending another child
    // leaves both in place. Convert the flat copy into a text node first, then append.
    if (this._text !== '') {
      const text = new FakeText(this._text);
      text.parentNode = this;
      this.children.push(text);
      this._text = '';
    }
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }

  removeChild(node) {
    const i = this.children.indexOf(node);
    if (i >= 0) this.children.splice(i, 1);
    node.parentNode = null;
    return node;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (list) {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
  }

  /** Simulate a user click (only 'click' is wired by the component). */
  click() {
    for (const fn of [...(this.listeners.get('click') || [])]) fn({ type: 'click', target: this });
  }

  /**
   * Dispatch an event that bubbles to ancestors, like a real DOM event. The component attaches
   * its keydown listener to the view root, so a key pressed on a chip must reach the root.
   */
  dispatchEvent(event) {
    const ev = { preventDefault() { ev.defaultPrevented = true; }, ...event, type: event.type };
    ev.target = event.target ?? this;
    let node = this;
    while (node) {
      for (const fn of [...(node.listeners?.get(ev.type) || [])]) fn(ev);
      node = node.parentNode;
    }
    return !ev.defaultPrevented;
  }

  /** Simulate a key press on this element; it bubbles to the view root. */
  keydown(key, init = {}) {
    return this.dispatchEvent({ type: 'keydown', key, target: this, ...init });
  }

  focus() {
    activeElement = this;
    for (const fn of [...(this.listeners.get('focus') || [])]) fn({ type: 'focus', target: this });
  }
}

/** The element most recently focused; read it through `getActiveElement()`. */
let activeElement = null;
export function resetFocus() { activeElement = null; }
export function getActiveElement() { return activeElement; }

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.tagName = '#text';
    this.textContent = String(text);
    this.parentNode = null;
  }
}

export const fakeDocument = {
  get activeElement() { return activeElement; },
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

/** Depth-first search for every element carrying `className`. */
export function findAll(node, className, out = []) {
  if (node.nodeType === 1 && node.classList.contains(className)) out.push(node);
  for (const child of node.children || []) findAll(child, className, out);
  return out;
}

export function findOne(node, className) {
  return findAll(node, className)[0] ?? null;
}
