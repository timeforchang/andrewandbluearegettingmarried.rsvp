#!/usr/bin/env node
/*
 * Checks that the site's forms still match the live Google Forms they post to.
 *
 * The pages submit with fetch(..., {mode: 'no-cors'}), so they can never see Google's
 * reply: if a field id is wrong, or a multiple-choice answer doesn't match an option
 * character for character, Google silently drops the whole response while the guest
 * still sees "Thank you". This script catches that before deploy.
 *
 * Run: node scripts/check-forms.js   (exits 1 on any mismatch)
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

// Values the site actually sends for each field, read from the page HTML.
// Radios send their value attribute; RSVP selects send the option's visible text
// (scripts.html maps attending/plus_one "yes"/"no" to that same text).
function radioValues(html, name) {
  const re = new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`, 'g');
  return [...html.matchAll(re)].map(m => m[1]);
}
function selectValues(html, name) {
  const m = html.match(new RegExp(`<select[^>]*name="${name}"[^>]*>([\\s\\S]*?)</select>`));
  if (!m) return null;
  return [...m[1].matchAll(/<option([^>]*)>([^<]*)<\/option>/g)]
    .filter(o => !/value=""/.test(o[1]))
    .map(o => o[2].trim());
}

function loadForms() {
  const std = read('src/save-the-date/index.html');
  const stdAction = std.match(/^std_form_action:\s*(\S+)/m)[1];
  const stdEntryBlock = std.match(/var ENTRY = \{([\s\S]*?)\};/)[1];
  const stdEntries = Object.fromEntries(
    [...stdEntryBlock.matchAll(/(\w+):\s*"(\d+)"/g)].map(m => [m[1], m[2]]));

  const settings = yaml.load(read('src/_data/settings.yml'));
  const rsvpCfg = settings.wedding.rsvp_form;
  const rsvp = read('src/_includes/wedding/rsvp.html');

  return [
    {
      label: 'Save the Date',
      action: stdAction,
      entries: stdEntries,
      // fields the page may send blank
      optional: ['name2'],
      values: k => (k === 'attendance' ? radioValues(std, 'attendance') : null),
    },
    {
      label: 'RSVP',
      action: rsvpCfg.form_action,
      entries: rsvpCfg.entries,
      // declines blank meal/brunch/plus_one; no guest blanks guest fields; message is optional
      optional: ['meal', 'brunch', 'plus_one', 'guest_name', 'guest_meal', 'message'],
      values: k => selectValues(rsvp, k),
    },
  ];
}

async function fetchForm(action) {
  const url = action.replace(/\/formResponse$/, '/viewform');
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const html = await res.text();
  const m = html.match(/FB_PUBLIC_LOAD_DATA_ = (.*?);<\/script>/s);
  if (!m) throw new Error('form data not found: the form may be closed ("not accepting responses") or require sign-in');
  const items = JSON.parse(m[1])[1][1] || [];
  const byEntry = {};
  for (const item of items) {
    const title = item[1];
    for (const field of item[4] || []) {
      const [entryId, opts, required] = field;
      const options = Array.isArray(opts) ? opts.map(o => o[0]).filter(o => o !== '') : null;
      const hasOther = Array.isArray(opts) && opts.some(o => o[4] === 1);
      byEntry[String(entryId)] = { title, options, hasOther, required: required === 1 };
    }
  }
  return byEntry;
}

(async () => {
  let failed = false;
  for (const form of loadForms()) {
    const errors = [], warnings = [];
    let live;
    try {
      live = await fetchForm(form.action);
    } catch (e) {
      console.error(`✗ ${form.label}: ${e.message}`);
      failed = true;
      continue;
    }

    const used = new Set();
    for (const [key, id] of Object.entries(form.entries)) {
      const q = live[String(id)];
      if (!q) { errors.push(`"${key}" sends entry.${id}, which isn't a question on the form`); continue; }
      used.add(String(id));
      if (q.required && form.optional.includes(key))
        errors.push(`"${q.title}" is required on the form, but the site can send it blank`);
      if (q.options && !q.hasOther) {
        const sent = form.values(key);
        if (!sent) errors.push(`"${q.title}" is multiple choice on the form, but the site sends free text`);
        else for (const v of sent)
          if (!q.options.includes(v))
            errors.push(`"${q.title}": site sends "${v}", form options are ${q.options.map(o => `"${o}"`).join(', ')}`);
      }
    }
    for (const [id, q] of Object.entries(live))
      if (!used.has(id)) warnings.push(`form question "${q.title}" (entry.${id}) isn't filled by the site`);

    warnings.forEach(w => console.warn(`! ${form.label}: ${w}`));
    if (errors.length) {
      failed = true;
      errors.forEach(e => console.error(`✗ ${form.label}: ${e}`));
    } else {
      console.log(`✓ ${form.label}: ${Object.keys(form.entries).length} fields match the live form`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
