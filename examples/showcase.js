// Accessible tabs. Hidden editors keep their source and native history intact.
const tabs = [...document.querySelectorAll('[role="tab"]')];
let loadReadme, loadEtch, loadCalloy;
function activate(index, focus = false) {
  tabs.forEach((tab, i) => {
    tab.setAttribute('aria-selected', String(i === index));
    tab.tabIndex = i === index ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = i !== index;
  });
  if (focus) tabs[index].focus();
  if (tabs[index].id === 'tab-readme') loadReadme?.();
  if (tabs[index].id === 'tab-etch') loadEtch?.();
  if (tabs[index].id === 'tab-calloy') loadCalloy?.();
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activate(index));
  tab.addEventListener('keydown', event => {
    let next;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    if (next !== undefined) { event.preventDefault(); activate(next, true); }
  });
});

const sketchHost = document.getElementById('sketch-editor');
if (sketchHost) {
  let editor;
  // Mount once, at its visible size. Tab changes retain artwork and drawing history.
  loadEtch = () => {
    if (!editor) editor = etch.createEtch(sketchHost);
  };
}

const calloyHost = document.getElementById('calloy-calendar');
if (calloyHost) {
  let calendar;
  // Mount once at its visible width so wide/narrow layout measures accurately.
  loadCalloy = () => {
    if (calendar) return;
    const now = new Date();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const pad = n => String(n).padStart(2, '0');
    const shiftDate = offset => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const dayStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const instant = (offset, hour, minute = 0) => {
      const d = shiftDate(offset);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0).toISOString().replace(/\.\d{3}Z$/, 'Z');
    };
    const localStamp = (offset, hour, minute = 0) => `${dayStr(shiftDate(offset))}T${pad(hour)}:${pad(minute)}`;
    const today = dayStr(now);
    const seriesStart = -14;
    const seriesUntil = dayStr(shiftDate(45));

    const sample = {
      format: 'CALloy',
      version: 3,
      uid: 'calloy-showcase-sample',
      settings: { timezone: zone, firstDayOfWeek: 0, defaultView: 'month' },
      categories: [
        { id: 'c_work', name: 'Work', color: 'teal', order: 0 },
        { id: 'c_product', name: 'Product', color: 'indigo', order: 1 },
        { id: 'c_personal', name: 'Personal', color: 'amber', order: 2 },
        { id: 'c_health', name: 'Health', color: 'pine', order: 3 }
      ],
      events: [
        {
          id: 'e_standup',
          title: 'Daily standup',
          description: 'Quick 20-minute team sync',
          categoryId: 'c_work',
          color: null,
          start: instant(seriesStart, 9, 30),
          end: instant(seriesStart, 9, 50),
          zone,
          allDay: false,
          recurrence: {
            freq: 'weekly',
            interval: 1,
            byDay: ['MO', 'TU', 'WE', 'TH', 'FR'],
            until: seriesUntil,
            localStart: localStamp(seriesStart, 9, 30),
            localEnd: localStamp(seriesStart, 9, 50)
          },
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_workout',
          title: 'Strength & mobility',
          description: '',
          categoryId: 'c_health',
          color: null,
          start: instant(seriesStart, 17, 30),
          end: instant(seriesStart, 18, 30),
          zone,
          allDay: false,
          recurrence: {
            freq: 'weekly',
            interval: 1,
            byDay: ['TU', 'TH'],
            until: seriesUntil,
            localStart: localStamp(seriesStart, 17, 30),
            localEnd: localStamp(seriesStart, 18, 30)
          },
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_review',
          title: 'Design review',
          description: 'Walk through calendar views and dark mode tokens',
          categoryId: 'c_product',
          color: null,
          start: instant(0, 10, 30),
          end: instant(0, 11, 30),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_lunch',
          title: 'Lunch with Sam',
          description: 'Corner noodle shop',
          categoryId: 'c_personal',
          color: null,
          start: instant(0, 12, 15),
          end: instant(0, 13, 0),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_focus',
          title: 'Deep work: CALloy',
          description: 'Heads-down block',
          categoryId: 'c_work',
          color: null,
          start: instant(0, 14, 0),
          end: instant(0, 16, 0),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_release',
          title: 'Release window',
          description: 'Smoke checks and package verification',
          categoryId: 'c_product',
          color: null,
          start: today,
          end: dayStr(shiftDate(2)),
          allDay: true,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_planning',
          title: 'Sprint planning',
          description: '',
          categoryId: 'c_work',
          color: null,
          start: instant(-1, 13, 30),
          end: instant(-1, 14, 30),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_arch',
          title: 'Architecture sync',
          description: '',
          categoryId: 'c_product',
          color: null,
          start: instant(1, 11, 0),
          end: instant(1, 12, 0),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_dentist',
          title: 'Dentist appointment',
          description: '',
          categoryId: 'c_health',
          color: null,
          start: instant(2, 15, 0),
          end: instant(2, 16, 0),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_coffee',
          title: 'Coffee chat',
          description: '',
          categoryId: 'c_personal',
          color: null,
          start: instant(5, 10, 0),
          end: instant(5, 10, 45),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_offsite',
          title: 'Team offsite',
          description: 'Workshops and roadmap',
          categoryId: 'c_work',
          color: null,
          start: dayStr(shiftDate(7)),
          end: dayStr(shiftDate(9)),
          allDay: true,
          recurrence: null,
          exdates: [],
          overrides: {}
        },
        {
          id: 'e_demo',
          title: 'Quarterly demo',
          description: '',
          categoryId: 'c_product',
          color: null,
          start: instant(-4, 14, 0),
          end: instant(-4, 15, 30),
          zone,
          allDay: false,
          recurrence: null,
          exdates: [],
          overrides: {}
        }
      ],
      tasks: [
        {
          id: 't_receipts',
          title: 'Submit expense receipts',
          description: 'Overdue sample task',
          categoryId: 'c_personal',
          color: null,
          due: dayStr(shiftDate(-2)),
          done: false,
          doneAt: null,
          recurrence: null,
          completions: {}
        },
        {
          id: 't_summary',
          title: 'Send weekly summary',
          description: '',
          categoryId: 'c_work',
          color: null,
          due: instant(0, 16, 30),
          zone,
          done: false,
          doneAt: null,
          recurrence: null,
          completions: {}
        },
        {
          id: 't_prs',
          title: 'Review pull requests',
          description: '',
          categoryId: 'c_product',
          color: null,
          due: today,
          done: true,
          doneAt: instant(0, 9, 0),
          recurrence: null,
          completions: {}
        },
        {
          id: 't_notes',
          title: 'Publish release notes',
          description: '',
          categoryId: 'c_work',
          color: null,
          due: dayStr(shiftDate(1)),
          done: false,
          doneAt: null,
          recurrence: null,
          completions: {}
        },
        {
          id: 't_books',
          title: 'Renew library books',
          description: '',
          categoryId: 'c_personal',
          color: null,
          due: dayStr(shiftDate(3)),
          done: false,
          doneAt: null,
          recurrence: null,
          completions: {}
        },
        {
          id: 't_inbox',
          title: 'Clean up inbox',
          description: 'Weekly Friday wrap-up',
          categoryId: 'c_work',
          color: null,
          due: dayStr(shiftDate(seriesStart)),
          done: false,
          doneAt: null,
          recurrence: {
            freq: 'weekly',
            interval: 1,
            byDay: ['FR'],
            until: seriesUntil
          },
          completions: {}
        }
      ]
    };
    calendar = calloy.createCalendar(calloyHost, { data: sample, date: today });
  };
}

const htmlHost = document.getElementById('html-editor');
if (htmlHost) {
  const output = document.getElementById('html-output');
  const editor = lightmetal.init({ element: htmlHost, onChange: html => { exampleCode.write(output, html, 'html'); } });
  editor.setHTML('<h2>A place for your ideas</h2><p>Write, revise, and keep your content your own. <strong>No cloud required.</strong></p>');
}
const markdownHost = document.getElementById('made-editor');
if (markdownHost) {
  const output = document.getElementById('markdown-output');
  const editor = maiden.init({ element: markdownHost, sourceHighlight: polishDemo.highlighter.highlightTokens, preview: { render: polishDemo.render },
    onChange: text => { exampleCode.write(output, text, 'markdown'); } });
  editor.setMarkdown(markdownSamples.full);
  markdownDemo.startSplit(editor);
}
let renderParserPreview, renderReadmePreview;
const themeButton = document.getElementById('theme-toggle');
if (themeButton) {
  const themes = ['auto', 'dark', 'light'];
  let themeIndex = 0;
  themeButton.addEventListener('click', () => {
    const theme = themes[themeIndex = (themeIndex + 1) % themes.length];
    document.documentElement.classList.toggle('page-dark', theme === 'dark');
    document.documentElement.classList.toggle('page-light', theme === 'light');
    document.documentElement.dataset.lightmetalTheme = theme;
    renderParserPreview?.();
    renderReadmePreview?.();
    themeButton.textContent = 'Theme: ' + theme;
  });
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  renderParserPreview?.();
  renderReadmePreview?.();
});
const input = document.getElementById('parser-input');
if (input) {
  const output = document.getElementById('parser-output');
  const frame = document.getElementById('parser-preview');
  function render() {
    const html = polishDemo.render(input.value);
    exampleCode.write(output, html, 'html');
    polishDemo.preview(frame, html);
  }
  renderParserPreview = render;
  input.addEventListener('input', render);
  render();
}

const readmeFrame = document.getElementById('readme-preview');
if (readmeFrame) {
  const reload = document.getElementById('readme-reload');
  const statusText = document.getElementById('readme-status').firstChild;
  const localPage = location.protocol === 'file:';
  let source = null, loading = false;
  function renderReadme(text) {
    // Only this repository-owned document opts into raw HTML, not editor previews.
    const html = meltDown.parse(text, { html: 'allow', highlight: polishDemo.highlighter.highlight });
    polishDemo.preview(readmeFrame, html, {
      baseURL: document.getElementById('readme-source').href,
      imageURL: document.querySelector('img.logo').src,
      headingLinks: true
    });
  }
  renderReadmePreview = () => {
    if (source !== null) renderReadme(source);
  };
  loadReadme = async (force = false) => {
    if (loading || (!force && source !== null)) return;
    if (localPage) {
      reload.disabled = true;
      statusText.data = 'Use the local demo server to load README.md; browsers block AJAX between local files.';
      return;
    }
    loading = true;
    reload.disabled = true;
    readmeFrame.setAttribute('aria-busy', 'true');
    statusText.data = 'Loading README…';
    try {
      const response = await fetch(document.getElementById('readme-source').href, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      renderReadme(text);
      source = text;
      readmeFrame.hidden = false;
      statusText.data = 'Loaded README.md.';
    } catch (error) {
      statusText.data = 'Could not load README (' + error.message + '). Try Reload README.';
    } finally {
      loading = false;
      reload.disabled = false;
      readmeFrame.setAttribute('aria-busy', 'false');
    }
  };
  reload.addEventListener('click', () => loadReadme(true));
}
