// Runs on LeetCode. When you open the result of a fresh accepted submission it asks how it
// went, then hands the rated submission to the background worker, which saves it to BloomCode.
// It only reads: it never submits, edits or sends anything to LeetCode beyond these lookups.
const SUBMISSION_PAGE = /^\/problems\/([a-z0-9-]+)\/submissions\/(\d+)\/?$/;
const ACCEPTED = 10;
/** Older submissions are history you are browsing, not something you just solved. */
const RECENT_MS = 15 * 60 * 1000;
/** Each choice: the rating, whether an easy solve should come back, and the card's wording. */
const RATINGS = [
  ['struggled', undefined, 'Struggled', 'Needed the solution or a lot of help. Back tomorrow.'],
  ['ok', undefined, 'OK', 'Needed a hint. Back in 3 days.'],
  ['easy', false, 'Easy, no review', 'Solved it alone. It won’t come back.'],
  ['easy', true, 'Easy, review again', 'Solved it alone. Back in up to 14 days.'],
];
// LeetCode's own page API. These are the two lookups this script depends on.
const SUBMISSION_QUERY = `query submissionDetails($submissionId: Int!) {
  submissionDetails(submissionId: $submissionId) { code timestamp statusCode lang { name } }
}`;
const QUESTION_QUERY = `query questionTitle($titleSlug: String!) {
  question(titleSlug: $titleSlug) { title difficulty topicTags { name } }
}`;

async function leetcode(query, variables) {
  const csrf = /(?:^|; )csrftoken=([^;]+)/.exec(document.cookie)?.[1];
  const response = await fetch('/graphql/', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(csrf ? { 'x-csrftoken': csrf } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`LeetCode answered ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  return body.data;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The finished submission, waiting while LeetCode is still judging it. */
async function finishedSubmission(id) {
  for (let tries = 0; tries < 15; tries++) {
    const details = (await leetcode(SUBMISSION_QUERY, { submissionId: Number(id) }))
      .submissionDetails;
    if (details?.statusCode) return details;
    await wait(2000);
  }
  return null;
}
const titleFromSlug = (slug) =>
  slug
    .split('-')
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');

/**
 * The time on LeetCode's own stopwatch in the top bar, in seconds, or null when it is not
 * running. LeetCode gives it no stable name, so it is found by its look: a clock reading at
 * the top of the page.
 */
function leetcodeTimer() {
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (!/\d/.test(node.nodeValue)) continue;
    // The digits may sit in separate elements, so read a few levels up as well.
    for (let el = node.parentElement, up = 0; el && up < 3; el = el.parentElement, up++) {
      const match = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(el.textContent.replace(/\s/g, ''));
      if (!match) continue;
      const box = el.getBoundingClientRect();
      if (!box.width || box.top < 0 || box.top > 100) break;
      const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      if (seconds) return seconds;
      break;
    }
  }
  return null;
}
const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

async function consider(slug, id) {
  // Read the timer first: it keeps running while the submission is looked up.
  const timed = leetcodeTimer();
  const { rated = [] } = await chrome.storage.local.get('rated');
  if (rated.includes(id)) return;
  const details = await finishedSubmission(id);
  if (!details || details.statusCode !== ACCEPTED) return;
  const submittedAt = new Date(Number(details.timestamp) * 1000);
  if (Date.now() - submittedAt.getTime() > RECENT_MS) return;
  // Title, difficulty and topics are a bonus: the capture still saves without them.
  const question = await leetcode(QUESTION_QUERY, { titleSlug: slug })
    .then((data) => data.question)
    .catch(() => null);
  const difficulty = ['Easy', 'Medium', 'Hard'].includes(question?.difficulty)
    ? question.difficulty
    : null;
  ask({
    submissionId: id,
    slug,
    title: question?.title ?? titleFromSlug(slug),
    difficulty,
    topics: (question?.topicTags ?? []).map((tag) => tag.name).slice(0, 30),
    language: details.lang?.name ?? 'other',
    code: details.code ?? '',
    submittedAt: submittedAt.toISOString(),
    timed,
  });
}
async function remember(id) {
  const { rated = [] } = await chrome.storage.local.get('rated');
  await chrome.storage.local.set({ rated: [...rated, id].slice(-200) });
}

const STYLE = `
  :host { all: initial; }
  .card { position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; width: 328px;
    box-sizing: border-box; max-height: calc(100vh - 40px); overflow-y: auto;
    padding: 14px; border-radius: 14px; background: #fff; color: #1a1a1a;
    font: 13px/1.45 system-ui, sans-serif; box-shadow: 0 0 0 1px #0000001f, 0 12px 32px #00000033; }
  .brand { font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: #6b6b6b; }
  .title { margin: 2px 0 10px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
  .label { margin-bottom: 4px; font-size: 12px; color: #6b6b6b; }
  .scale { display: flex; gap: 6px; margin-bottom: 10px; }
  .scale button { flex: 1; width: auto; padding: 6px 0; text-align: center; }
  .scale button[aria-pressed='true'] { background: #1a1a1a; color: #fff; box-shadow: none; }
  textarea, input { box-sizing: border-box; display: block; width: 100%; margin: 0 0 10px;
    padding: 8px 10px; border: 0; border-radius: 10px; outline: 0; background: transparent;
    color: inherit; font: inherit; box-shadow: inset 0 0 0 1px #0000001f; }
  textarea { min-height: 56px; max-height: 160px; resize: vertical; }
  textarea:focus-visible, input:focus-visible { box-shadow: inset 0 0 0 2px #1a1a1a; }
  textarea::placeholder, input::placeholder { color: #6b6b6b; }
  .choices { display: flex; flex-direction: column; gap: 6px; }
  button { all: unset; box-sizing: border-box; width: 100%; padding: 8px 10px; border-radius: 10px;
    cursor: pointer; box-shadow: inset 0 0 0 1px #0000001f; }
  button:hover, button:focus-visible { background: #f2f2f2; }
  button:disabled { opacity: 0.5; cursor: default; }
  button b { display: block; font-weight: 600; }
  button span { color: #6b6b6b; font-size: 12px; }
  .quiet { margin-top: 8px; text-align: center; box-shadow: none; color: #6b6b6b; }
  .note { margin-top: 10px; }
  .error { color: #b3261e; }
  @media (prefers-color-scheme: dark) {
    .card { background: #242424; color: #f2f2f2; box-shadow: 0 0 0 1px #ffffff26, 0 12px 32px #00000080; }
    .brand, .label, button span, .quiet, textarea::placeholder, input::placeholder { color: #a8a8a8; }
    button, textarea, input { box-shadow: inset 0 0 0 1px #ffffff26; }
    button:hover, button:focus-visible { background: #333; }
    .scale button[aria-pressed='true'] { background: #f2f2f2; color: #1a1a1a; box-shadow: none; }
    textarea:focus-visible, input:focus-visible { box-shadow: inset 0 0 0 2px #f2f2f2; }
    .quiet { box-shadow: none; }
    .error { color: #ff8a80; }
  }`;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
const reviewDay = (date) =>
  new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });

/**
 * The prompt: one click on a rating saves the submission, with the time, confidence and notes
 * if they are filled in first. Nothing is saved without that click.
 */
function ask({ timed, ...capture }) {
  document.getElementById('bloomcode-capture')?.remove();
  const host = element('div');
  host.id = 'bloomcode-capture';
  const root = host.attachShadow({ mode: 'open' });
  root.append(element('style', '', STYLE));
  const card = element('div', 'card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Save this submission to BloomCode');
  card.append(
    element('div', 'brand', 'BloomCode · Accepted'),
    element('div', 'title', capture.title),
  );
  // Typing notes must not reach LeetCode's keyboard shortcuts.
  for (const type of ['keydown', 'keypress', 'keyup'])
    card.addEventListener(type, (event) => event.stopPropagation());
  const form = element('div');
  let confidence = null;
  const scale = element('div', 'scale');
  scale.setAttribute('role', 'group');
  scale.setAttribute('aria-label', 'Confidence, 1 low to 5 high');
  const levels = [1, 2, 3, 4, 5].map((value) => {
    const button = element('button', '', String(value));
    button.type = 'button';
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      // Clicking the chosen level again clears it.
      confidence = confidence === value ? null : value;
      levels.forEach((other, i) =>
        other.setAttribute('aria-pressed', String(i + 1 === confidence)),
      );
    });
    return button;
  });
  scale.append(...levels);
  const time = element('input');
  time.type = 'text';
  time.inputMode = 'numeric';
  time.placeholder = 'mm:ss';
  time.maxLength = 7;
  time.setAttribute('aria-label', 'LeetCode time, minutes and seconds');
  if (timed) time.value = clock(timed);
  const notes = element('textarea');
  notes.rows = 2;
  notes.maxLength = 100000;
  notes.placeholder = 'Notes (optional)';
  notes.setAttribute('aria-label', 'Notes');
  const choices = element('div', 'choices');
  const note = element('div', 'note');
  note.setAttribute('role', 'status');
  const close = () => host.remove();
  const buttons = RATINGS.map(([rating, review, label, detail]) => {
    const button = element('button');
    button.type = 'button';
    button.append(element('b', '', label), element('span', '', detail));
    button.addEventListener('click', async () => {
      const spent = /^(\d{1,4}):([0-5]\d)$/.exec(time.value.trim());
      if (time.value.trim() && !spent) {
        note.className = 'note error';
        note.textContent = 'Enter the time as minutes:seconds, such as 9:53, or leave it empty.';
        time.focus();
        return;
      }
      const fields = [...buttons, ...levels, time, notes];
      for (const field of fields) field.disabled = true;
      note.className = 'note';
      note.textContent = 'Saving…';
      const written = notes.value.trim();
      const rated = {
        ...capture,
        rating,
        ...(review === undefined ? {} : { review }),
        ...(spent ? { activeSeconds: Number(spent[1]) * 60 + Number(spent[2]) } : {}),
        ...(confidence ? { confidence } : {}),
        ...(written ? { notes: written } : {}),
      };
      const result = await chrome.runtime
        .sendMessage({ type: 'capture', capture: rated })
        .catch(() => ({ ok: false, error: 'The extension was reloaded. Refresh this page.' }));
      if (!result?.ok) {
        for (const field of fields) field.disabled = false;
        note.className = 'note error';
        note.textContent = result?.error ?? 'Could not save.';
        if (result?.setup) chrome.runtime.sendMessage({ type: 'options' }).catch(() => {});
        return;
      }
      await remember(capture.submissionId);
      form.remove();
      const next = result.data.nextReviewDate;
      note.textContent = result.data.duplicate
        ? 'Already saved.'
        : next
          ? `Saved. Back for review on ${reviewDay(next)}.`
          : 'Saved. It won’t come back for review.';
      setTimeout(close, 5000);
    });
    return button;
  });
  choices.append(...buttons);
  const skip = element('button', 'quiet', 'Skip, don’t save');
  skip.type = 'button';
  skip.addEventListener('click', async () => {
    await remember(capture.submissionId);
    close();
  });
  form.append(
    element(
      'div',
      'label',
      timed ? 'LeetCode time · read from its timer' : 'LeetCode time (optional)',
    ),
    time,
    element('div', 'label', 'Confidence (optional) · 1 low, 5 high'),
    scale,
    notes,
    element('div', 'label', 'How did it go? A click saves.'),
    choices,
    skip,
  );
  card.append(form, note);
  root.append(card);
  document.documentElement.append(host);
}

// LeetCode changes pages without reloading, so watch the address for a submission result.
const considered = new Set();
let path = '';
setInterval(() => {
  if (location.pathname === path) return;
  path = location.pathname;
  const match = SUBMISSION_PAGE.exec(path);
  if (!match || considered.has(match[2])) return;
  considered.add(match[2]);
  consider(match[1], match[2]).catch((error) => console.warn('BloomCode capture:', error));
}, 1000);
