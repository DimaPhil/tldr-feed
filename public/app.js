// Small progressive enhancements on top of server-rendered HTML + htmx.

document.addEventListener(
  'load',
  (event) => {
    if (event.target instanceof HTMLImageElement && event.target.matches('.channel-avatar img')) {
      event.target.classList.add('loaded');
    }
  },
  true,
);
for (const image of document.querySelectorAll('.channel-avatar img')) {
  if (image.naturalWidth) image.classList.add('loaded');
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const UNITS = [
  ['year', 31536000],
  ['month', 2592000],
  ['week', 604800],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

function formatTimes(root) {
  for (const el of root.querySelectorAll('time[datetime]')) {
    const date = new Date(el.getAttribute('datetime'));
    const seconds = (date.getTime() - Date.now()) / 1000;
    const [unit, size] = UNITS.find(([, s]) => Math.abs(seconds) >= s) ?? ['second', 1];
    el.textContent =
      Math.abs(seconds) < 60 ? 'just now' : relative.format(Math.round(seconds / size), unit);
    el.title = absolute.format(date);
  }
}

let toastTimer;
function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), isError ? 6000 : 2500);
}

// Where the current press began: selecting text in a dialog and letting go outside it also ends in
// a click on the dialog, which must not close it.
let pressed = null;
document.addEventListener('pointerdown', (event) => {
  pressed = event.target;
});

document.addEventListener('click', (event) => {
  const opener = event.target.closest('[data-open]');
  if (opener) {
    const dialog = document.getElementById(opener.dataset.open);
    const section = dialog?.querySelector('select[name=sectionId]');
    if (section && opener.dataset.sectionId !== undefined) section.value = opener.dataset.sectionId;
    const scope = dialog?.querySelector('#prompt-scope');
    const topics = document.getElementById('topics');
    if (scope && topics) {
      // Sync and pagination replace the feed's topic picker without reloading the dialog.
      const previous = scope.value;
      const options = [...topics.options].filter((option) => option.value);
      scope.hidden = !options.length;
      scope
        .querySelector('optgroup')
        .replaceChildren(...options.map((option) => new Option(option.textContent, option.value)));
      scope.value = topics.value;
      if (previous !== scope.value || !dialog.querySelector('#prompt-rows details')) {
        scope.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    dialog?.showModal();
    dialog?.querySelector('input:not([type=radio]), textarea')?.focus();
    return;
  }
  if (event.target.closest('[data-close]')) {
    event.target.closest('dialog')?.close();
    return;
  }
  if (event.target instanceof HTMLDialogElement) {
    if (pressed === event.target) event.target.close(); // click on the backdrop
    return;
  }
  const articleToggle = event.target.closest('[data-article-toggle]');
  if (articleToggle) {
    // htmx fetches the sections on the first click; every click shows or hides them.
    const body = document.getElementById(articleToggle.getAttribute('aria-controls'));
    if (body) body.hidden = !body.hidden;
    articleToggle.setAttribute('aria-expanded', String(Boolean(body && !body.hidden)));
    return;
  }
  const clamp = event.target.closest('.clamp');
  if (clamp && !window.getSelection()?.toString()) clamp.classList.toggle('open');
});

document.addEventListener('change', (event) => {
  // A previous model filters out the new provider's suggestions, even after the list loads.
  if (event.target.matches('.prompt-fields select[name=provider]')) {
    const fields = event.target.closest('.prompt-fields');
    fields.querySelector('input[name=model]').value = '';
    fields.querySelector('datalist').replaceChildren();
  }
  // Never offer the previous scope's forms while loading a topic or after a failed request.
  if (event.target.id === 'prompt-scope') document.getElementById('prompt-rows').replaceChildren();
  const radio = event.target.closest('input[data-hint]');
  const input = radio?.closest('form')?.querySelector('input[name=input]');
  if (input) input.placeholder = radio.dataset.hint;
});

// Slack-style sections: drag channels between sections, drag section headers to reorder.
// The server re-renders #channel-groups after every change.
let drag = null; // { kind: 'channel' | 'section', el }
function dropZone(event) {
  const group = event.target.closest?.('.channel-group');
  if (!drag || !group) return null;
  if (drag.kind === 'section' && group === drag.el) return null;
  return group;
}
function markDropTarget(zone) {
  for (const el of document.querySelectorAll('.drop-target, .drop-before')) {
    if (el !== zone) el.classList.remove('drop-target', 'drop-before');
  }
  zone?.classList.add(drag?.kind === 'section' ? 'drop-before' : 'drop-target');
}
document.addEventListener('dragstart', (event) => {
  const row = event.target.closest?.('[data-channel-id]');
  const head = row ? null : event.target.closest?.('.group-head[draggable=true]');
  const el = row ?? head?.closest('.channel-group');
  if (!el) return;
  drag = { kind: row ? 'channel' : 'section', el };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', el.dataset.channelId ?? el.dataset.section);
  event.dataTransfer.setDragImage(row ?? head, 16, 16);
  el.classList.add('dragging');
});
document.addEventListener('dragover', (event) => {
  const zone = dropZone(event);
  markDropTarget(zone);
  if (zone) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }
});
document.addEventListener('dragend', () => {
  drag?.el.classList.remove('dragging');
  drag = null;
  markDropTarget(null);
});
document.addEventListener('drop', (event) => {
  const zone = dropZone(event);
  if (!zone) return;
  event.preventDefault();
  const { kind, el } = drag;
  const target = { target: '#channel-groups', swap: 'outerHTML' };
  if (kind === 'channel') {
    if (zone === el.closest('.channel-group')) return;
    zone.querySelector('.channel-list').append(el); // optimistic until the swap
    zone.classList.remove('collapsed');
    htmx.ajax('POST', `/channels/${el.dataset.channelId}/section`, {
      ...target,
      values: { sectionId: zone.dataset.section },
    });
  } else {
    zone.before(el);
    htmx.ajax('POST', `/sections/${el.dataset.section}/move`, {
      ...target,
      values: { before: zone.dataset.section },
    });
  }
});

// Collapsed sections are remembered per browser.
const COLLAPSED_KEY = 'collapsed-sections';
function collapsedSections() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}
function applyCollapsed(root) {
  const collapsed = collapsedSections();
  for (const group of root.querySelectorAll?.('.channel-group') ?? []) {
    setCollapsed(group, collapsed.has(group.dataset.section));
  }
}
function setCollapsed(group, collapsed) {
  group.classList.toggle('collapsed', collapsed);
  group.querySelector('[data-collapse]')?.setAttribute('aria-expanded', String(!collapsed));
}
document.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-collapse]');
  if (!toggle) return;
  const group = toggle.closest('.channel-group');
  const collapsed = !group.classList.contains('collapsed');
  setCollapsed(group, collapsed);
  const stored = collapsedSections();
  stored[collapsed ? 'add' : 'delete'](group.dataset.section);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...stored]));
  } catch {
    // Private mode: collapse just isn't remembered.
  }
});

// Inline section rename: the pencil swaps the header label for an input.
function setRenaming(head, renaming) {
  head.classList.toggle('renaming', renaming);
  const form = head.querySelector('form.rename');
  form.hidden = !renaming;
  if (renaming) form.querySelector('input').select();
}
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-rename]');
  if (button) setRenaming(button.closest('.group-head'), true);
});
document.addEventListener('keydown', (event) => {
  const form = event.target.closest?.('form.rename');
  if (form && event.key === 'Escape') {
    form.reset();
    setRenaming(form.closest('.group-head'), false);
  }
});
document.addEventListener('focusout', (event) => {
  const form = event.target.closest?.('form.rename');
  if (!form || form.classList.contains('htmx-request')) return;
  const input = form.querySelector('input');
  if (input.value.trim() && input.value !== input.defaultValue) htmx.trigger(form, 'submit');
  else setRenaming(form.closest('.group-head'), false);
});

// Dropdown menus (<details class="menu">) close on outside click.
document.addEventListener('click', (event) => {
  for (const menu of document.querySelectorAll('details.menu[open]')) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});

// Admin saves each setting separately. Only a saved primary changes the available fallbacks.
function syncFallbackChoices() {
  const writer = document.getElementById('writer_fallback');
  if (!writer) return;
  const provider = document.querySelector('#media_provider option[selected]')?.value;
  const agent = provider === 'codex' || provider === 'claude-code';
  writer.form.style.display = agent ? '' : 'none';
  for (const option of writer.options) {
    option.disabled = option.value === provider;
    option.hidden = option.disabled && !option.selected;
    option.label = option.disabled ? `${option.text} (inactive)` : option.text;
  }
  const speech = document.querySelector('#transcription option[selected]')?.value;
  document.getElementById('transcription_fallback').form.style.display =
    agent && speech === 'codex' ? '' : 'none';
}

// The Channels page filter narrows the rows in place; a section with no match hides.
function filterChannels() {
  const form = document.getElementById('channel-filter');
  if (!form) return;
  const q = form.elements.q.value.trim().toLowerCase();
  const provider = form.elements.provider.value;
  const state = form.elements.state.value;
  const active = Boolean(q || provider || state);
  for (const row of document.querySelectorAll('.channel-row')) {
    const followed = ['update', 'analyze'].includes(row.querySelector('.follow')?.dataset.mode);
    const show =
      (!q || row.dataset.name.includes(q)) &&
      (!provider || row.dataset.provider === provider) &&
      (!state ||
        (state === 'followed' && followed) ||
        (state === 'unfollowed' && !followed && row.dataset.provider !== 'collection') ||
        (state === 'failed' && row.dataset.failed === 'true') ||
        (state === 'error' && Boolean(row.querySelector('.dot.error'))));
    row.hidden = !show;
  }
  for (const group of document.querySelectorAll('.channel-group')) {
    group.classList.toggle('filtered', active);
    group.hidden = active && !group.querySelector('.channel-row:not([hidden])');
  }
}
document.addEventListener('input', (event) => {
  if (event.target.closest('#channel-filter')) filterChannels();
});

// The feed's cards under a heading per local day.
const dayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
});
function dayLabel(date) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  const label = dayFormat.format(date);
  return date.getFullYear() === today.getFullYear() ? label : `${label}, ${date.getFullYear()}`;
}
function markDays() {
  for (const list of document.querySelectorAll('.posts.dated')) {
    for (const heading of list.querySelectorAll(':scope > .day')) heading.remove();
    let last = null;
    for (const card of list.querySelectorAll(':scope > article.post')) {
      const time = card.querySelector('.post-permalink time[datetime]');
      if (!time) continue;
      const date = new Date(time.getAttribute('datetime'));
      if (date.toDateString() === last) continue;
      last = date.toDateString();
      const heading = document.createElement('h2');
      heading.className = 'day';
      heading.textContent = dayLabel(date);
      card.before(heading);
    }
  }
}

// Admin → Digest: times of day, and the browser's zone and zone list.
document.addEventListener('click', (event) => {
  const add = event.target.closest('[data-add-time]');
  if (add) {
    const field = add.parentNode.querySelector('template[data-time]').content.cloneNode(true);
    add.before(field);
    add.previousElementSibling.querySelector('input').focus();
  }
  event.target.closest('[data-remove-time]')?.closest('.time').remove();
});
function fillTimeZones() {
  const list = document.getElementById('time-zones');
  if (!list) return;
  if (!list.options.length)
    list.append(...Intl.supportedValuesOf('timeZone').map((zone) => new Option(zone, zone)));
  for (const input of document.querySelectorAll('input[list=time-zones]'))
    input.value ||= Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// A link to a settings row (`/admin#digest-3`) opens it.
function openTarget() {
  const target = location.hash && document.getElementById(location.hash.slice(1));
  if (!(target instanceof HTMLDetailsElement) || target.open) return;
  target.open = true;
  target.scrollIntoView();
}

// On a phone the digests are a strip that scrolls sideways: start at the one being read.
function showCurrentDigest() {
  const current = document.querySelector('.digest-list [aria-current=page]');
  const strip = current?.closest('ol');
  if (!strip) return;
  strip.scrollLeft = current.offsetLeft - strip.offsetLeft - 16;
  strip.scrollTop = current.offsetTop - strip.offsetTop - strip.clientHeight / 3;
}

// List editors (showcase sources, home blocks, tracks, mappings): rows are added from the list's
// template, removed and moved here; the server reads them in the order they stand in.
let listRows = 0;
document.addEventListener('click', (event) => {
  const add = event.target.closest('[data-list-add]');
  if (add) {
    const template = add.closest('[data-list]').querySelector(':scope > template');
    template.insertAdjacentHTML(
      'beforebegin',
      template.innerHTML.replaceAll('__row__', `new${Date.now()}-${listRows++}`),
    );
    const row = template.previousElementSibling;
    htmx.process(row);
    row.querySelector('input, select')?.focus();
    return;
  }
  const row = event.target.closest('[data-row]');
  if (!row) return;
  if (event.target.closest('[data-list-remove]')) row.remove();
  const move = event.target.closest('[data-list-move]');
  const other =
    move?.dataset.listMove === 'up' ? row.previousElementSibling : row.nextElementSibling;
  if (!move || !other?.matches('[data-row]')) return;
  if (move.dataset.listMove === 'up') other.before(row);
  else other.after(row);
});

// A showcase's theme preset fills in its colors; they can be changed one by one afterwards.
document.addEventListener('change', (event) => {
  const select = event.target.closest('select[data-theme-presets]');
  const preset = select && JSON.parse(select.dataset.themePresets)[select.value];
  if (!preset) return;
  const { elements } = select.form;
  for (const [prefix, colors] of [
    ['color', preset.color],
    ['dark', preset.dark ?? {}],
  ])
    for (const [key, value] of Object.entries(colors)) elements[`${prefix}.${key}`].value = value;
  elements.dark.checked = Boolean(preset.dark);
});

// On a phone the sections are a strip that scrolls sideways: keep the current one in view.
function showCurrentSection() {
  const current = document.querySelector('.topbar nav [aria-current=page]');
  const strip = current?.parentElement;
  if (strip && strip.scrollWidth > strip.clientWidth)
    strip.scrollLeft = current.offsetLeft - strip.offsetLeft - strip.clientWidth / 3;
}

// A dropdown that submits its form when changed (Jobs → Finished: the channel).
document.addEventListener('change', (event) => {
  if (event.target.matches('select[data-autosubmit]')) event.target.form.requestSubmit();
});

document.addEventListener('DOMContentLoaded', () => {
  syncFallbackChoices();
  fillTimeZones();
  formatTimes(document);
  applyCollapsed(document);
  filterChannels();
  markDays();
  openTarget();
  showCurrentDigest();
  showCurrentSection();
});
document.addEventListener('htmx:afterSettle', (event) => {
  filterChannels();
  markDays();
  // Navigation swaps the body; a refreshing fragment must not move anything.
  if (event.detail.elt !== document.body) return;
  openTarget();
  showCurrentDigest();
  showCurrentSection();
});
document.addEventListener('htmx:load', (event) => {
  syncFallbackChoices();
  fillTimeZones();
  formatTimes(event.detail.elt);
  applyCollapsed(event.detail.elt.parentNode ?? event.detail.elt);
  // A dialog fetched on demand (Edit link) opens once added and is dropped when closed.
  const dialog = event.detail.elt;
  if (dialog instanceof HTMLDialogElement && dialog.matches('[data-modal]')) {
    dialog.addEventListener('close', () => dialog.remove());
    dialog.showModal();
    dialog.querySelector('input')?.focus();
  }
});
document.addEventListener('toast', (event) => showToast(event.detail.value));
document.addEventListener('toastError', (event) => showToast(event.detail.value, true));
document.addEventListener('htmx:responseError', (event) => {
  const text = event.detail.xhr.responseText || event.detail.xhr.statusText;
  showToast(text.slice(0, 300) || 'Request failed', true);
});
// Never snapshot an open modal into htmx history.
document.addEventListener('htmx:beforeHistorySave', () => {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
});
document.addEventListener('htmx:sendError', () => showToast('Network error', true));
setInterval(() => formatTimes(document), 60000);
