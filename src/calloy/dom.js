/**
 * dom.js — tiny DOM helpers (spec §1.3). No framework, no globals beyond `document`.
 */

/** Create an element. attrs: class, text, dataset{}, style{}, aria{}, on* handlers, or attributes. */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  applyAttrs(node, attrs);
  append(node, children);
  return node;
}

function applyAttrs(node, attrs) {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') {
      // A CSS custom property needs style.setProperty: plain assignment is silently dropped by a
      // real CSSStyleDeclaration, collapsing the time grid in a browser (§11.6#30, A-80).
      for (const [k, v] of Object.entries(value)) {
        if (k.startsWith('--')) node.style.setProperty(k, String(v));
        else node.style[k] = v;
      }
    }
    else if (key === 'aria' && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) if (v !== null && v !== undefined && v !== false) node.setAttribute(`aria-${k}`, String(v));
    }
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
}

function append(node, children) {
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}
