let nextImagePopoverId = 0;

// The editor owns the saved range and any focus restoration after dismissal.
export function openImagePopover({
  element, trigger = null, options = {}, fileEnabled = false,
  initialURL = "", initialAlt = "", onFile, onFiles, onURL, onClose,
}) {
  const document = element.ownerDocument, view = document.defaultView;
  const popup = document.createElement("form");
  popup.className = "lightmetal-table-dropdown lightmetal-insertion-popup lightmarkdown-image-popover";
  do { popup.id = `lightmarkdown-image-${++nextImagePopoverId}`; } while (document.getElementById(popup.id));
  popup.setAttribute("role", "dialog");
  popup.setAttribute("aria-label", "Insert Image");
  if (typeof popup.showPopover === "function") popup.setAttribute("popover", "manual");

  let closed = false, busy = false, composing = false;
  const listeners = new view.AbortController();
  const listen = (target, type, handler, capture = false) =>
    target.addEventListener(type, handler, { capture, signal: listeners.signal });
  const oldControls = trigger?.getAttribute("aria-controls");
  function close(restoreFocus = false) {
    if (closed) return;
    closed = true;
    listeners.abort();
    // Removing the open node avoids hidePopover's implicit focus restoration.
    popup.remove();
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
      if (oldControls === null) trigger.removeAttribute("aria-controls");
      else trigger.setAttribute("aria-controls", oldControls);
    }
    onClose?.(Boolean(restoreFocus));
  }
  const api = { close, contains: node => !closed && popup.contains(node) };

  function position() {
    const anchor = (trigger || element).getBoundingClientRect();
    popup.style.maxWidth = `${Math.max(0, view.innerWidth - 16)}px`;
    popup.style.maxHeight = `${Math.max(0, view.innerHeight - 16)}px`;
    const { width, height } = popup.getBoundingClientRect();
    popup.style.left = `${Math.max(8, Math.min(anchor.left, view.innerWidth - width - 8))}px`;
    popup.style.top = `${Math.max(8, Math.min(anchor.bottom + 4, view.innerHeight - height - 8))}px`;
  }
  const heading = document.createElement("h3");
  heading.textContent = "Insert Image";
  const tabs = document.createElement("div");
  tabs.className = "lightmetal-insertion-tabs";
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Image source");
  const error = document.createElement("p");
  error.className = "lightmetal-insertion-error";
  error.setAttribute("role", "alert");
  error.hidden = true;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.hidden = true;
  const footer = document.createElement("div");
  footer.className = "lightmetal-insertion-footer";
  popup.append(heading, tabs);

  function button(label, handler) {
    const node = document.createElement("button");
    node.type = "button";
    node.textContent = label;
    if (handler) listen(node, "click", handler);
    return node;
  }
  function field(panel, label, value, placeholder) {
    const wrapper = document.createElement("label");
    wrapper.textContent = label;
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.placeholder = placeholder;
    wrapper.append(input);
    panel.append(wrapper);
    return input;
  }
  const focus = node => node.focus({ preventScroll: true });
  const cancel = button("Cancel", () => close(true));
  const submit = button("Insert");
  submit.type = "submit";
  const entries = [];
  let active, browse, url, alt;
  function addTab(name, label) {
    const panel = document.createElement("div");
    const tab = button(label, () => {
      if (!busy && active !== entry) {
        activate(entry);
        position();
      }
    });
    const entry = { name, tab, panel };
    tab.id = `${popup.id}-${name}`;
    panel.id = `${tab.id}-panel`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panel.id);
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tab.id);
    tabs.append(tab);
    popup.append(panel);
    entries.push(entry);
    return entry;
  }
  function updateSubmit() {
    submit.hidden = active?.name !== "url";
    submit.disabled = submit.hidden || busy || !url?.value.trim();
  }
  function activate(entry) {
    active = entry;
    for (const item of entries) {
      const selected = item === entry;
      item.tab.setAttribute("aria-selected", String(selected));
      item.tab.tabIndex = selected ? 0 : -1;
      item.panel.hidden = !selected;
    }
    if (entry && alt) entry.panel.append(alt.parentNode);
    error.hidden = true;
    updateSubmit();
  }
  listen(tabs, "keydown", event => {
    if (busy || composing || event.isComposing || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = entries.indexOf(active);
    const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1 :
      (index + (event.key === "ArrowLeft" ? -1 : 1) + entries.length) % entries.length;
    entries[next].tab.click();
    focus(entries[next].tab);
  });
  function fail(cause) {
    if (closed) return;
    const isError = Object.prototype.toString.call(cause) === "[object Error]";
    error.textContent = isError && cause.message ? cause.message : "Image insertion failed";
    error.hidden = false;
    position();
  }

  if (fileEnabled) {
    const upload = addTab("upload", "Upload");
    const { panel } = upload;
    const file = document.createElement("input");
    file.type = "file";
    file.accept = "image/jpeg,image/png,image/gif,image/webp";
    file.hidden = true;
    const canDrop = options.dragDrop !== false;
    browse = button(canDrop ? "Drag an image here or click to browse" : "Browse for an image", () => file.click());
    browse.className = "lightmetal-image-dropzone";
    panel.append(browse, file);
    function setBusy(value) {
      busy = value;
      file.disabled = browse.disabled = alt.disabled = value;
      for (const { tab } of entries) tab.disabled = value;
      status.hidden = !value;
      updateSubmit();
      position();
    }
    async function processUpload(apply, count) {
      if (closed || busy || composing || active !== upload) return;
      const altText = alt.value;
      error.hidden = true;
      status.textContent = count > 1 ? "Processing images…" : "Processing image…";
      // Move focus before disabling controls so Escape and Cancel keep working.
      focus(cancel);
      setBusy(true);
      let ok, cause;
      try { ok = await apply(altText); }
      catch (error) { cause = error; }
      if (closed) return;
      if (ok === true) { close(); return; }
      setBusy(false);
      fail(cause);
      if (document.activeElement === cancel) focus(browse);
    }
    listen(file, "change", () => {
      const selected = file.files?.[0];
      file.value = "";
      if (selected) processUpload(altText => onFile(selected, altText), 1);
    });
    listen(panel, "dragover", event => { event.preventDefault(); event.stopPropagation(); });
    listen(panel, "drop", event => {
      event.preventDefault();
      event.stopPropagation();
      if (!canDrop) return;
      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length) processUpload(altText => onFiles?.(files, altText), files.length);
    });
  }
  if (options.allowURL !== false) {
    const entry = addTab("url", "URL");
    url = field(entry.panel, "Image URL", initialURL, "https://example.com/image.png");
    url.autocomplete = "url";
    listen(url, "input", updateSubmit);
  }
  if (entries.length) {
    alt = field(entries[0].panel, "Alt Text", initialAlt, "Optional");
  } else {
    tabs.hidden = true;
    const unavailable = document.createElement("p");
    unavailable.textContent = "No image sources are available.";
    popup.append(unavailable);
  }
  footer.append(cancel, submit);
  popup.append(status, error, footer);
  activate(entries[0]);

  listen(popup, "submit", event => {
    event.preventDefault();
    event.stopPropagation();
    if (busy || composing || submit.disabled) return;
    let ok, cause;
    try { ok = onURL(url.value.trim(), alt.value); }
    catch (error) { cause = error; }
    if (closed) return;
    if (ok === true) { close(); return; }
    fail(cause);
    if (!popup.contains(document.activeElement)) focus(url);
  });
  // A file dropped outside the Upload panel would open in the browser and lose the
  // document. Catch it here; the panel stops its own drags before they reach us.
  const blockFile = event => {
    if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "dragover") event.dataTransfer.dropEffect = "none";
  };
  listen(popup, "dragover", blockFile);
  listen(popup, "drop", blockFile);
  listen(popup, "compositionstart", () => { composing = true; });
  listen(popup, "compositionend", () => { composing = false; });
  listen(popup, "keydown", event => {
    if (event.key !== "Escape" || event.isComposing || composing) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  });
  const outside = event => {
    const path = event.composedPath();
    if (!path.includes(popup) && !path.includes(trigger)) close();
  };
  listen(document, "pointerdown", outside, true);
  // Also handle keyboard-generated clicks, which have no pointerdown.
  listen(document, "click", outside, true);
  listen(view, "resize", position);
  listen(view, "scroll", position, true);

  element.append(popup);
  if (trigger) {
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-controls", popup.id);
    trigger.setAttribute("aria-expanded", "true");
  }
  if (popup.hasAttribute("popover")) popup.showPopover();
  position();
  focus(browse || url || cancel);
  return api;
}
