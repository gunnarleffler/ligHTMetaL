/**
 * harness.js — standalone CALloy example.
 * Uses the built dist/calloy.js IIFE so the page works over HTTP and file://.
 */
(() => {
  const { createCalendar } = window.calloy;

  const host = document.getElementById('calendar');
  const jsonPanel = document.getElementById('json-panel');
  const issuesPanel = document.getElementById('issues-panel');
  const statusPanel = document.getElementById('status-panel');
  const fixtureSelect = document.getElementById('fixture');
  const widthSelect = document.getElementById('host-width');
  const readOnlyToggle = document.getElementById('readonly-toggle');
  const anchorDateInput = document.getElementById('anchor-date');
  const appearanceSelect = document.getElementById('appearance');

  let planner = null;
  let fixtureText = null;

  function showJson(text) {
    jsonPanel.textContent = text;
  }

  function showIssues(issues) {
    if (!issues.length) {
      issuesPanel.textContent = 'No repairs or notices.';
      return;
    }
    issuesPanel.textContent = issues.map((i) => `[${i.level}] ${i.code}: ${i.message}`).join('\n');
  }

  function applyDate() {
    if (planner && anchorDateInput.value) planner.setView(planner.getView().view, anchorDateInput.value);
  }

  function mount(text) {
    if (planner) planner.destroy();
    planner = createCalendar(host, {
      data: text,
      readOnly: readOnlyToggle.checked,
      onCommit: ({ doc, issues }) => {
        showJson(doc);
        showIssues(issues);
        statusPanel.textContent = `onCommit fired — ${doc.length} bytes`;
        window.__lastCommit = doc;
      },
      onStatus: (state) => {
        if (state.state && state.state !== 'idle') {
          statusPanel.textContent = `status: ${state.state}${state.code ? ` (${state.code})` : ''}`;
        }
      },
    });
    showJson(planner.getData());
    showIssues(planner.getIssues());
    applyDate();
  }

  async function loadFixture(name) {
    if (name === 'empty') return null;
    const res = await fetch(`./fixtures/${name}.json`);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.text();
  }

  anchorDateInput.addEventListener('change', applyDate);

  fixtureSelect.addEventListener('change', async () => {
    try {
      fixtureText = await loadFixture(fixtureSelect.value);
      mount(fixtureText);
    } catch (e) {
      statusPanel.textContent = `Could not load fixture (${e.message}). Serve over HTTP with npm run dev.`;
    }
  });

  widthSelect.addEventListener('change', () => {
    host.style.maxWidth = widthSelect.value;
  });

  readOnlyToggle.addEventListener('change', () => {
    mount(fixtureText);
  });

  appearanceSelect.addEventListener('change', () => {
    document.documentElement.dataset.lightmetalTheme = appearanceSelect.value;
  });

  document.getElementById('reload').addEventListener('click', () => {
    mount(fixtureText);
  });

  document.getElementById('show-view').addEventListener('click', () => {
    statusPanel.textContent = planner ? JSON.stringify(planner.getView()) : 'not mounted';
  });

  (async () => {
    try {
      fixtureText = await loadFixture(fixtureSelect.value);
      mount(fixtureText);
    } catch (e) {
      fixtureText = null;
      mount(null);
      statusPanel.textContent = `Started empty (fixtures need HTTP: npm run dev — ${e.message})`;
    }
  })();

  window.__planner = () => planner;
})();
