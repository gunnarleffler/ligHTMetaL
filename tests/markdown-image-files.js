const assert = require("node:assert/strict");
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

async function imageFileChecks(browser, base, name) {
  const page = await browser.newPage();
  try {
    await page.goto(base + "/tests/fixtures/markdown.html");
    await page.waitForFunction(() => window.__markdownEditor);
    await page.evaluate(pixel => {
      window.makeImage = name => new File([Uint8Array.from(atob(pixel), char => char.charCodeAt(0))], name + ".png", { type: "image/png" });
      window.pasteImage = (name, text) => {
        const source = __markdownEditor.content, data = new DataTransfer();
        source.focus(); getSelection().collapse(source.firstChild.firstChild, 4);
        data.items.add(makeImage(name));
        if (text) { data.setData("text/plain", text); data.setData("text/html", "<table><tr><td>cells</td></tr></table>"); }
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: data });
        source.dispatchEvent(event);
      };
      window.dropImages = files => {
        const source = __markdownEditor.content, text = source.firstChild.firstChild;
        const range = document.createRange(); range.setStart(text, 4); range.collapse(true);
        const rect = range.getBoundingClientRect();
        const dataTransfer = new DataTransfer();
        for (const file of files) dataTransfer.items.add(file);
        source.dispatchEvent(new DragEvent("drop", { clientX: rect.x, clientY: rect.y + rect.height / 2, dataTransfer, bubbles: true, cancelable: true }));
      };
      __markdownEditor.setMarkdown("here there");
      const source = __markdownEditor.content, text = source.firstChild.firstChild;
      source.focus(); getSelection().collapse(text, text.length);
      __markdownChanges.length = 0;
      dropImages([makeImage("first"), new File(["text"], "notes.txt", { type: "text/plain" }), makeImage("second")]);
    }, pixel);
    const markup = file => `![${file}](data:image/png;base64,${pixel})`;
    const get = () => page.evaluate(() => __markdownEditor.getMarkdown());
    await page.waitForFunction(() => __markdownChanges.length === 2);
    assert.deepEqual(await page.evaluate(() => __markdownChanges), ["here" + markup("first") + " there", "here" + markup("first") + markup("second") + " there"]);
    await page.keyboard.press("Control+z"); assert.equal(await get(), "here" + markup("first") + " there");
    await page.keyboard.press("Control+z"); assert.equal(await get(), "here there");
    await page.evaluate(() => pasteImage("pasted"));
    await page.waitForFunction(() => __markdownEditor.getMarkdown().includes("![pasted]"));
    assert.equal(await get(), "here" + markup("pasted") + " there");
    await page.evaluate(() => { __markdownEditor.setMarkdown("here there"); pasteImage("snapshot", " cells"); });
    assert.equal(await get(), "here cells there");

    await page.evaluate(() => {
      const element = __markdownEditor.element;
      __markdownEditor.destroy();
      window.calls = []; window.blob = URL.createObjectURL(makeImage("local"));
      __markdownEditor = __initMarkdown({ element, preview: { render: () => "" }, images: { allowBase64: false, onInsert(file) {
        calls.push(file.name);
        if (file.name === "held.png") return new Promise(resolve => { window.finishImage = resolve; });
        return file.name === "foreign.png" ? "blob:https://example.invalid/id" : blob;
      } } });
      __markdownEditor.setMarkdown("here there");
      dropImages([makeImage("held"), makeImage("never")]);
      __markdownEditor.setMarkdown("replacement");
      finishImage(blob);
    });
    await page.evaluate(async () => {
      // Await a new operation after the held hook releases; the old batch must never resume.
      window.foreignResult = await __markdownEditor.insertImage(makeImage("foreign"));
    });
    assert.equal(await get(), "replacement");
    assert.equal(await page.evaluate(() => foreignResult), false);
    assert.deepEqual(await page.evaluate(() => calls), ["held.png", "foreign.png"]);
    assert.equal(await page.evaluate(() => __markdownEditor.insertImage(makeImage("local"))), true);
    assert.equal(await get(), "replacement![local](" + await page.evaluate(() => blob) + ")");
    const begin = () => page.evaluate(() => { __markdownEditor.setMarkdown("here there"); pasteImage("held"); });
    const release = () => page.evaluate(() => finishImage(blob));
    const heldMarkup = "here![held](" + await page.evaluate(() => blob) + ") there";
    await begin();
    await page.evaluate(() => {
      __markdownEditor.content.setAttribute("data-test", "unrelated");
      pasteImage("ignored");
    });
    await page.getByText("An image insertion is already in progress.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
    await page.getByRole("button", { name: "Side-by-side", exact: true }).click();
    await page.getByRole("button", { name: "Help", exact: true }).click();
    await release();
    assert.equal(await get(), "here there");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.waitForFunction(expected => __markdownEditor.getMarkdown() === expected, heldMarkup);
    assert.equal(await page.evaluate(() => calls.includes("ignored.png")), false);
    await begin();
    await page.keyboard.type("!");
    await page.getByText("Pending image insertion canceled.", { exact: true }).waitFor();
    await release();
    await page.evaluate(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
    assert.equal(await get(), "here! there");
    await page.evaluate(() => URL.revokeObjectURL(blob));
    console.log(`${name}: image files, drop location/order/history, paste, stale queue, and blob hook policy: ok`);
  } finally { await page.close(); }
}

module.exports = { imageFileChecks };
