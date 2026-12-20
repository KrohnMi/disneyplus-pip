#!/usr/bin/env node
/*
 * Checks `disneyplus-pip.user.js` without a browser.
 *
 * It runs the REAL functions from the source file: they are cut out of the
 * file and executed against a rebuilt DOM. A copy of the logic inside this
 * test would only ever confirm itself.
 *
 * The stand-in DOM reproduces the one detail that matters: the IDL property
 * `disablePictureInPicture` REFLECTS the content attribute, the way it does
 * in a browser. Only because of that can this test show that layer 1 does
 * not merely fake a getter but stops the reflection into the attribute —
 * and the attribute is what Chrome reads.
 *
 *     node check-disneyplus-pip.js
 */
const fs = require('fs');
const path = require('path');

const SOURCE_PATH = path.join(__dirname, 'disneyplus-pip.user.js');
const source = fs.readFileSync(SOURCE_PATH, 'utf8');

// Structural checks run against the source with COMMENTS STRIPPED. Matching
// the raw file would accept a guard that someone has commented out — the
// text is still there, and the check would happily find it.
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

/** Cuts one function out of the source, counting braces. */
function cut(name) {
  const start = source.indexOf('function ' + name + '(');
  if (start < 0) throw new Error(name + ' not found in source');
  let depth = 0;
  let i = source.indexOf('{', start);
  if (i < 0) throw new Error(name + ': no body found');
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(name + ': body never closed');
}

// ------------------------------------------------------------- stand-in DOM

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.nodeType = 1;
    this.childNodes = [];
    this.shadowRoot = null;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
    this.readyState = 0;
    this.isConnected = true;
    this.ended = false;
    this.paused = true;
    this._attributes = new Map();
  }

  append(child) {
    this.childNodes.push(child);
    return child;
  }

  hasAttribute(name) {
    return this._attributes.has(String(name).toLowerCase());
  }

  getAttribute(name) {
    const value = this._attributes.get(String(name).toLowerCase());
    return value === undefined ? null : value;
  }

  setAttribute(name, value) {
    this._attributes.set(String(name).toLowerCase(), String(value));
  }

  removeAttribute(name) {
    this._attributes.delete(String(name).toLowerCase());
  }

  toggleAttribute(name, force) {
    const key = String(name).toLowerCase();
    const next = arguments.length > 1 ? !!force : !this._attributes.has(key);
    if (next) this._attributes.set(key, '');
    else this._attributes.delete(key);
    return next;
  }

  /** Only what the script needs: a tag name or `*`. */
  querySelectorAll(selector) {
    const hits = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (selector === '*' || child.tagName === selector.toUpperCase()) hits.push(child);
        walk(child);
      }
    };
    walk(this);
    return hits;
  }
}

class FakeVideo extends FakeElement {
  constructor() {
    super('video');
  }
}

// Like the browser: the property reflects the attribute in BOTH directions.
Object.defineProperty(FakeVideo.prototype, 'disablePictureInPicture', {
  configurable: true,
  enumerable: true,
  get() { return this.hasAttribute('disablepictureinpicture'); },
  set(value) {
    if (value) this.setAttribute('disablepictureinpicture', '');
    else this.removeAttribute('disablepictureinpicture');
  },
});

/** A shadow root behaves here like an element without a tag name of its own. */
class FakeShadowRoot extends FakeElement {
  constructor() {
    super('#shadow-root');
    this.nodeType = 11;
  }
}

// --------------------------------------------------------- load the functions

// The attribute name comes from the source too. If the test spelled it out,
// the source could change it and the test would stay green.
const ATTRIBUTE_LINE = source.match(/^\s*const ATTRIBUTE = '[^']+';$/m);
if (!ATTRIBUTE_LINE) throw new Error('const ATTRIBUTE not found in source');
const ATTRIBUTE = ATTRIBUTE_LINE[0].match(/'([^']+)'/)[1];

const env = {
  isVideo: null,
  unlock: null,
  unlockTree: null,
  patchProperty: null,
  patchAttributeSetters: null,
  playableVideo: null,
  isStale: null,
  shouldHandOver: null,
  watchdogTarget: null,
};
// eslint-disable-next-line no-new-func
new Function('target', 'Object',
  ATTRIBUTE_LINE[0] + '\n'
  + Object.keys(env).map(cut).join('\n')
  + '\n' + Object.keys(env).map((n) => `target.${n} = ${n};`).join('\n'),
)(env, Object);

const {
  isVideo, unlock, unlockTree, patchProperty, patchAttributeSetters, playableVideo,
  isStale, shouldHandOver, watchdogTarget,
} = env;

// ------------------------------------------------------------------ harness

let failures = 0;
let checked = 0;

function check(name, condition, extra) {
  checked += 1;
  if (condition) return;
  failures += 1;
  console.error('✗ ' + name + (extra === undefined ? '' : '  (' + extra + ')'));
}

const locked = () => {
  const v = new FakeVideo();
  v.setAttribute(ATTRIBUTE, '');
  return v;
};

// ------------------------------------------------------- 1. metadata header

const header = source.slice(0, source.indexOf('==/UserScript=='));
const field = (name) => {
  const hit = header.match(new RegExp('^// @' + name + '\\s+(.+)$', 'm'));
  return hit ? hit[1].trim() : null;
};

check('header: @version present', /^\d+\.\d+\.\d+$/.test(field('version') || ''), field('version'));

// The version lives twice: in the header, where Tampermonkey reads it, and
// in the body, where the page reads it off `window.__disneyPipUnlocked`. If
// they drift apart the marker lies, and it lies in the one situation it
// exists for — checking whether an update arrived.
const versionLine = source.match(/^\s*const VERSION = '([^']+)';$/m);
check('body: const VERSION exists', !!versionLine);
check('body: VERSION matches @version in the header',
  !!versionLine && versionLine[1] === field('version'),
  versionLine ? versionLine[1] + ' vs ' + field('version') : 'missing');
check('body: the marker is set to VERSION, not to true',
  /window\.__disneyPipUnlocked = VERSION;/.test(code));
check('header: @run-at document-start', field('run-at') === 'document-start', field('run-at'));
check('header: @match covers disneyplus.com',
  /^\/\/ @match\s+https:\/\/\*\.disneyplus\.com\/\*$/m.test(header));

// Not a formality: WITH a grant the script runs in Tampermonkey's sandbox
// and patches prototypes the page never uses. The unlock would do nothing
// at all — without any warning.
check('header: @grant none (a grant would void the prototype patch)',
  (header.match(/^\/\/ @grant\s+(.+)$/gm) || []).length === 1 && field('grant') === 'none',
  field('grant'));

// Updates come straight from GitHub, so both URLs have to point at THIS file
// on the default branch — including its file name. Renaming the file without
// touching the header would leave every installed copy checking a 404, and it
// would never say so: Tampermonkey treats a failed update check as "nothing
// new". Hence the file name is read from disk, not spelled out.
const RAW_URL = 'https://raw.githubusercontent.com/KrohnMi/disneyplus-pip/main/'
  + path.basename(SOURCE_PATH);
check('header: @downloadURL is the raw URL of this very file',
  field('downloadURL') === RAW_URL, field('downloadURL'));
check('header: @updateURL is the raw URL of this very file',
  field('updateURL') === RAW_URL, field('updateURL'));
check('header: @homepageURL is the repository',
  field('homepageURL') === 'https://github.com/KrohnMi/disneyplus-pip', field('homepageURL'));

// ------------------------------------------------------------- 2. isVideo

check('isVideo: <video> yes', isVideo(new FakeVideo()) === true);
check('isVideo: <div> no', isVideo(new FakeElement('div')) === false);
check('isVideo: null no', isVideo(null) === false);
check('isVideo: text node no', isVideo({ nodeType: 3, tagName: 'VIDEO' }) === false);

// -------------------------------------------------------------- 3. unlock

{
  const v = locked();
  check('unlock: reports the change', unlock(v) === true);
  check('unlock: attribute is gone', v.hasAttribute(ATTRIBUTE) === false);
  check('unlock: second pass reports nothing', unlock(v) === false);
}
{
  const d = new FakeElement('div');
  d.setAttribute(ATTRIBUTE, '');
  check('unlock: leaves non-videos alone',
    unlock(d) === false && d.hasAttribute(ATTRIBUTE));
}

// ---------------------------------------------------------- 4. unlockTree

{
  const root = new FakeElement('div');
  const wrapper = root.append(new FakeElement('div'));
  const v1 = wrapper.append(locked());
  const v2 = root.append(locked());
  const free = root.append(new FakeVideo());

  const host = root.append(new FakeElement('div'));
  host.shadowRoot = new FakeShadowRoot();
  const v3 = host.shadowRoot.append(locked());

  check('unlockTree: counts only the actually locked ones', unlockTree(root) === 3);
  check('unlockTree: deeply nested video freed', !v1.hasAttribute(ATTRIBUTE));
  check('unlockTree: direct child freed', !v2.hasAttribute(ATTRIBUTE));
  check('unlockTree: video in an open shadow root freed', !v3.hasAttribute(ATTRIBUTE));
  check('unlockTree: already free video untouched', !free.hasAttribute(ATTRIBUTE));
}
{
  // The observer hands over addedNodes directly — that includes the <video>
  // itself, not only a container.
  const v = locked();
  check('unlockTree: root is the video itself', unlockTree(v) === 1);
  check('unlockTree: … and free afterwards', !v.hasAttribute(ATTRIBUTE));
}
check('unlockTree: text node without querySelectorAll does not throw',
  unlockTree({ nodeType: 3 }) === 0);
check('unlockTree: null does not throw', unlockTree(null) === 0);

// ------------------------------------------------------- 5. patchProperty

{
  class Proto extends FakeElement {}
  Object.defineProperty(Proto.prototype, 'disablePictureInPicture',
    Object.getOwnPropertyDescriptor(FakeVideo.prototype, 'disablePictureInPicture'));

  const before = new Proto('video');
  before.disablePictureInPicture = true;
  check('patchProperty: UNPATCHED the assignment reflects into the attribute',
    before.hasAttribute(ATTRIBUTE) === true);

  check('patchProperty: reports success', patchProperty(Proto.prototype) === true);

  const v = new Proto('video');
  v.disablePictureInPicture = true;
  check('patchProperty: assignment NO LONGER sets the attribute',
    v.hasAttribute(ATTRIBUTE) === false);
  check('patchProperty: getter reports false', v.disablePictureInPicture === false);
}
{
  // If the browser does not know the lock, there is nothing to patch — and
  // certainly no crash that takes the rest of the script down with it.
  class Without extends FakeElement {}
  check('patchProperty: no descriptor → plain false', patchProperty(Without.prototype) === false);
  check('patchProperty: null → plain false', patchProperty(null) === false);
}
{
  class Fixed extends FakeElement {}
  Object.defineProperty(Fixed.prototype, 'disablePictureInPicture', {
    configurable: false, get() { return true; },
  });
  let threw = false;
  let result = null;
  try { result = patchProperty(Fixed.prototype); } catch (e) { threw = true; }
  check('patchProperty: non-configurable → false instead of an exception',
    threw === false && result === false);
}

// ----------------------------------------------- 6. patchAttributeSetters

{
  class Proto extends FakeElement {}
  check('patchAttributeSetters: reports success', patchAttributeSetters(Proto.prototype) === true);
  check('patchAttributeSetters: second pass does not patch again',
    patchAttributeSetters(Proto.prototype) === false);

  const v = new Proto('video');
  v.setAttribute(ATTRIBUTE, '');
  check('setAttribute: the lock is ignored on <video>', v.hasAttribute(ATTRIBUTE) === false);

  // Casing: this is how the real Disney+ code spells it.
  v.setAttribute('disablePictureInPicture', 'true');
  check('setAttribute: ignored in camelCase too', v.hasAttribute(ATTRIBUTE) === false);

  v.setAttribute('controls', '');
  check('setAttribute: other attributes pass through', v.hasAttribute('controls') === true);

  const d = new Proto('div');
  d.setAttribute(ATTRIBUTE, '');
  check('setAttribute: unchanged on non-videos', d.hasAttribute(ATTRIBUTE) === true);

  check('toggleAttribute: reports false …', v.toggleAttribute(ATTRIBUTE) === false);
  check('toggleAttribute: … and sets nothing', v.hasAttribute(ATTRIBUTE) === false);
  check('toggleAttribute: force=true does not set it either',
    v.toggleAttribute(ATTRIBUTE, true) === false && v.hasAttribute(ATTRIBUTE) === false);
  check('toggleAttribute: other attributes toggle normally',
    v.toggleAttribute('muted') === true && v.hasAttribute('muted') === true);
  check('toggleAttribute: force=false clears another attribute',
    v.toggleAttribute('muted', false) === false && v.hasAttribute('muted') === false);
}
check('patchAttributeSetters: null → plain false', patchAttributeSetters(null) === false);

// -------------------------------------------------------- 7. playableVideo

/** A video with frames: size, plus a readyState Chrome would accept. */
const video = (w, h, readyState = 4) => {
  const v = new FakeVideo();
  v.offsetWidth = w; v.offsetHeight = h; v.readyState = readyState;
  return v;
};

{
  const root = new FakeElement('div');
  const small = root.append(video(320, 180));
  const big = root.append(video(1920, 1080));
  const invisible = root.append(video(0, 0));

  check('playableVideo: picks the largest area', playableVideo(root) === big);
  check('playableVideo: an invisible one loses', playableVideo(root) !== invisible);
  check('playableVideo: a smaller one is not picked', playableVideo(root) !== small);

  const host = root.append(new FakeElement('div'));
  host.shadowRoot = new FakeShadowRoot();
  const huge = host.shadowRoot.append(video(3840, 2160));
  check('playableVideo: finds one inside a shadow root too', playableVideo(root) === huge);
}

// THE 19 DEC 2026 REGRESSION. On a Disney+ series page the hero trailer is a
// full-size <video> with no source: 1280x720, readyState 0. Sorting by area
// alone handed exactly that one to requestPictureInPicture(), which failed
// with "Metadata for the video element are not loaded yet" — and to the user
// the script simply looked broken.
{
  const root = new FakeElement('div');
  const decoy = root.append(video(1280, 720, 0));
  const playing = root.append(video(640, 360, 4));
  check('playableVideo: a BIGGER video without metadata loses to a smaller playing one',
    playableVideo(root) === playing);
  check('playableVideo: … and the decoy is never returned', playableVideo(root) !== decoy);
}
{
  // The series page before playback: the decoy is all there is. Returning it
  // would throw; returning null lets the handler say what to do instead.
  const root = new FakeElement('div');
  root.append(video(1280, 720, 0));
  check('playableVideo: only a decoy on the page → null', playableVideo(root) === null);
}
{
  // HAVE_METADATA (1) is the boundary Chrome accepts, so it must pass.
  const root = new FakeElement('div');
  const metadataOnly = root.append(video(800, 450, 1));
  check('playableVideo: readyState 1 (HAVE_METADATA) is enough',
    playableVideo(root) === metadataOnly);
}
check('playableVideo: no video → null', playableVideo(new FakeElement('div')) === null);
check('playableVideo: null does not throw', playableVideo(null) === null);

// ------------------------------------- 8. isStale / shouldHandOver

/** A video the way it looks while it is genuinely playing in the window. */
const live = () => {
  const v = video(1280, 720, 4);
  v.isConnected = true;
  v.ended = false;
  return v;
};

{
  check('isStale: playing and in the document → no', isStale(live()) === false);

  const ended = live(); ended.ended = true;
  check('isStale: reached its end → yes', isStale(ended) === true);

  const detached = live(); detached.isConnected = false;
  check('isStale: taken out of the document → yes', isStale(detached) === true);

  const torn = live(); torn.readyState = 0;
  check('isStale: source torn down (readyState 0) → yes', isStale(torn) === true);

  check('isStale: null → yes', isStale(null) === true);
}

{
  // The case this exists for: episode over, Disney+ starts the next one in
  // a brand-new element, and the window is still bolted to the old one.
  const finished = live(); finished.ended = true;
  const nextEpisode = live();
  check('shouldHandOver: finished episode → new one takes the window',
    shouldHandOver(finished, nextEpisode) === true);

  const removed = live(); removed.isConnected = false;
  check('shouldHandOver: old element removed from the document → hand over',
    shouldHandOver(removed, nextEpisode) === true);
}

{
  // The damage this gate prevents. A browse row plays a trailer on hover;
  // without the staleness check the window would be snatched away from
  // whatever you are actually watching.
  const watching = live();
  const hoverTrailer = live();
  check('shouldHandOver: window still playing → do NOT snatch it away',
    shouldHandOver(watching, hoverTrailer) === false);
}

{
  const finished = live(); finished.ended = true;

  const decoy = video(1280, 720, 0); decoy.isConnected = true;
  check('shouldHandOver: a candidate without metadata is no candidate',
    shouldHandOver(finished, decoy) === false);

  check('shouldHandOver: the same element is not handed to itself',
    shouldHandOver(finished, finished) === false);

  const notAVideo = new FakeElement('div'); notAVideo.isConnected = true;
  check('shouldHandOver: a non-video target is ignored',
    shouldHandOver(finished, notAVideo) === false);

  check('shouldHandOver: nothing in the window → nothing to hand over',
    shouldHandOver(null, live()) === false);
}

// ------------------------------------------- 9. watchdogTarget (slow path)

/** A document-like root holding the given videos. */
const page = (...videos) => {
  const root = new FakeElement('div');
  for (const v of videos) root.append(v);
  return root;
};
const playing = (w = 1280, h = 720) => {
  const v = video(w, h, 4);
  v.paused = false;
  return v;
};

{
  const finished = live(); finished.ended = true;
  const next = playing();
  check('watchdogTarget: finished window, a video running → that one',
    watchdogTarget(page(next), finished) === next);
}
{
  // The fast path's job, not the watchdog's: an element that has not started
  // will fire `playing` in a moment. Grabbing it now would park the window
  // on a still frame.
  const finished = live(); finished.ended = true;
  const notStarted = video(1280, 720, 4);   // paused by default
  check('watchdogTarget: the new video is still paused → leave it alone',
    watchdogTarget(page(notStarted), finished) === null);
}
{
  const watching = live(); watching.paused = false;
  check('watchdogTarget: window still playing → do not touch it',
    watchdogTarget(page(playing()), watching) === null);
}
{
  const finished = live(); finished.ended = true;
  check('watchdogTarget: nothing playable on the page → null',
    watchdogTarget(page(video(1280, 720, 0)), finished) === null);
  check('watchdogTarget: empty page → null', watchdogTarget(page(), finished) === null);
}
check('watchdogTarget: no window open → null', watchdogTarget(page(playing()), null) === null);

// ------------------------------------------------- 10. the trace

// `note` is wired to events, so it is checked where it must appear and what
// it must not do.
const noteSrc = cut('note').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('trace: writes nothing unless a window is open (or forced)',
  /if \(!pip && !force\) return;/.test(noteSrc));
check('trace: keeps only the last TRACE_MAX entries',
  /trace\.length > TRACE_MAX/.test(noteSrc) && /slice\(-TRACE_MAX\)/.test(noteSrc));
check('trace: a failing localStorage cannot take the script down',
  /try \{ localStorage\.setItem/.test(noteSrc) && /catch/.test(noteSrc));
check('trace: also reachable on the page as __disneyPipTrace',
  /window\.__disneyPipTrace = trace;/.test(noteSrc));

// What it records: our own events and the player's element ids. Nothing
// about what is being watched — no title, no address, no id from the URL.
check('trace: does not record the address',
  !/note\([^)]*location/.test(code) && !/note\([^)]*document\.title/.test(code));
check('trace: sketch() reports only technical state',
  !/location|title|src|currentSrc/.test(cut('sketch')));

for (const ereignis of ['request', 'accepted', 'refused', 'enter', 'leave',
  'playing-handover', 'playing-ignored', 'gave-up', 'video-added', 'video-removed',
  'visibility']) {
  check("trace: records '" + ereignis + "'", code.includes("note('" + ereignis + "'"));
}
// The decisive one: when the fast path declines, the trace has to say so,
// otherwise a failure looks exactly like nothing having happened.
check('trace: a declined handover is recorded, not silently dropped',
  /note\('playing-ignored'[\s\S]{0,40}?return;/.test(code));

// --------------------------------------------- structural guarantees

check('the comment stripper works', !/Content attributes are lowercase/.test(code));


// The listener must guard against its own event: requestPictureInPicture()
// makes the new element fire `playing` again.
// Not a search across the whole file: the same guard also sits in the
// interval, so a loose regex stays green when the one that matters is gone.
// It has to be inside handOverTo, and BEFORE the flag is set.
const handOverSrc = cut('handOverTo')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('body: handOverTo refuses re-entry before it raises the flag',
  handOverSrc.includes('if (handingOver) return;')
  && handOverSrc.indexOf('if (handingOver) return;') < handOverSrc.indexOf('handingOver = true;'));

// The interval must be tied to the window being open, or a Disney+ tab that
// never uses Picture-in-Picture pays for a timer it will never need.
check('body: the watchdog starts on enterpictureinpicture',
  /addEventListener\('enterpictureinpicture',[\s\S]{0,400}?setInterval\(/.test(code));
check('body: the watchdog stops on leavepictureinpicture',
  /addEventListener\('leavepictureinpicture',[\s\S]{0,200}?stopWatchdog\(\)/.test(code));
check('body: stopWatchdog actually clears the interval',
  /function stopWatchdog\(\)[\s\S]{0,200}?clearInterval\(watchdog\)/.test(code));
check('body: it gives up after MAX_FAILURES',
  /failures >= MAX_FAILURES\)[\s\S]{0,60}?stopWatchdog\(\)/.test(code));
check('body: a successful handover resets the failure count',
  /requestPictureInPicture\(\);\s*\n\s*failures = 0;/.test(code));
check('body: Alt+P marks its own close, so it is not reported as a surprise',
  /closingOurselves = true;/.test(code) && /if \(closingOurselves\) return;/.test(code));
check('body: the handover listens in the capture phase (playing does not bubble)',
  /addEventListener\('playing',[\s\S]{0,600}?\}, true\);/.test(code));

// ------------------------------------------------------------------ result

if (failures) {
  console.error('\n' + failures + ' of ' + checked + ' checks failed.');
  process.exit(1);
}
console.log('✓ ' + checked + ' checks passed.');
