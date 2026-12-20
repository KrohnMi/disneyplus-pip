// ==UserScript==
// @name         Disney+: unlock Picture-in-Picture
// @namespace    https://github.com/KrohnMi/disneyplus-pip
// @updateURL    https://raw.githubusercontent.com/KrohnMi/disneyplus-pip/main/disneyplus-pip.user.js
// @downloadURL  https://raw.githubusercontent.com/KrohnMi/disneyplus-pip/main/disneyplus-pip.user.js
// @version      1.4.0
// @description  Strips disablepictureinpicture from the Disney+ player so Picture-in-Picture stays available with Alt+P, and moves the floating window to the next episode when one ends.
// @author       Michael Krohn
// @license      MIT
// @homepageURL  https://github.com/KrohnMi/disneyplus-pip
// @supportURL   https://github.com/KrohnMi/disneyplus-pip/issues
// @match        https://disneyplus.com/*
// @match        https://*.disneyplus.com/*
// @grant        none
// @run-at       document-start
// @all-frames   true
// ==/UserScript==

/*
 * WHY THREE LAYERS AND NOT JUST THE OBSERVER.
 *
 * Disney+ does not set `disablepictureinpicture` once, it sets it again on
 * every new <video> — and a single-page player rebuilds that element for
 * every episode, trailer and ad break. A MutationObserver on its own can
 * therefore only ever clean up AFTERWARDS: at least one microtask sits
 * between the attribute being set and being removed, and that is exactly
 * the window in which Chrome decides whether the Picture-in-Picture entry
 * shows up in the context menu at all. So setting it is never allowed to
 * happen in the first place:
 *
 *   1. `HTMLVideoElement.prototype.disablePictureInPicture` gets a setter
 *      that swallows assignments
 *   2. `setAttribute`/`toggleAttribute` ignore the attribute name, but only
 *      on <video> — everything else passes through untouched
 *   3. the observer stays as a net for the one path 1 and 2 do not cover:
 *      markup that already carries the attribute when the parser hands it
 *      over (innerHTML, server-rendered HTML)
 *
 * WHAT COUNTS IS THE ATTRIBUTE IN THE DOM, NOT THE JS PROPERTY. Chrome reads
 * its internal state from the content attribute; forcing a getter to `false`
 * changes NOTHING about the menu by itself. Layer 1 works not through its
 * getter but because its setter stops the reflection into the attribute. The
 * getter is cosmetics for page code that reads its own flag back.
 *
 * `@grant none` IS DELIBERATE. Only without a grant does the script run in
 * the page's own context — and only there are `HTMLVideoElement.prototype`
 * and `Element.prototype` the same objects the Disney+ code uses. With a
 * grant the patch would land in Tampermonkey's sandbox and the page would
 * never notice. That also rules out a menu command
 * (`GM_registerMenuCommand`), which would pull in a grant.
 *
 * NO AUTOMATIC PICTURE-IN-PICTURE on tab switch: Chrome requires fresh user
 * activation for `requestPictureInPicture()` and throws NotAllowedError
 * without it. Pressing Alt+P is that activation.
 *
 * Deliberately not covered:
 *   · CLOSED shadow roots. Layers 1 and 2 still apply there (they hang off
 *     the prototype, not off a place in the tree); only layer 3's sweep
 *     cannot reach inside. Forcing `attachShadow` to `open` would change
 *     third-party behaviour for a gap nobody has run into yet.
 *   · `setAttributeNS`. The attribute has no namespace; setting it that way
 *     would be a detour the player does not take.
 */

(() => {
  'use strict';

  // Published on the page as `window.__disneyPipUnlocked`, so "did the
  // update arrive?" is one lookup instead of an experiment on the player.
  //
  // Spelled out rather than read from `GM_info`: that object only exists by
  // Tampermonkey's grace under `@grant none`, and reaching for it would make
  // the version depend on the very sandboxing this script avoids. The
  // checker asserts it matches `@version` in the header — two places that
  // must agree, so something has to hold them together.
  const VERSION = '1.4.0';

  // With @all-frames the script also runs in sub-frames. Patching the same
  // document twice would stack the second patch on the first — harmless,
  // but pointless. A non-empty version string is truthy, so it doubles as
  // the marker.
  if (window.__disneyPipUnlocked) return;
  window.__disneyPipUnlocked = VERSION;

  // Content attributes are lowercase, even though the IDL property is
  // spelled `disablePictureInPicture`.
  const ATTRIBUTE = 'disablepictureinpicture';

  // How often the slow path looks, and how many refusals in a row end it.
  // One second is well inside the gap a player needs to swap episodes
  // (measured: 1.0 to 1.9 s from tearing the old element down to the new one
  // playing), and three refusals are enough to tell "not yet" from "never".
  const WATCHDOG_MS = 1000;
  const MAX_FAILURES = 3;

  /*
   * A SHORT TRACE, KEPT IN localStorage. Why it is worth the lines.
   *
   * The handover works on a visible tab and was reported not to work on a
   * backgrounded one, and that cannot be checked from outside: automation
   * cannot put a tab in the background — a page driven that way reports
   * `visible` throughout and never fires `visibilitychange`, even with
   * another tab of the same window in front (measured 20 Dec 2026). A trace
   * that only lives in `window` is just as unreachable, because it belongs
   * to that tab's page.
   *
   * localStorage is shared across tabs of the same origin, so whatever this
   * records during real viewing can be read later from any Disney+ tab:
   *
   *     JSON.parse(localStorage.disneyPipTrace)
   *
   * Only this script's own events go in — a timestamp, whether the page was
   * visible, the event, and the ids the player gives its <video> elements.
   * No titles, no addresses, nothing about what is being watched. It records
   * only while a floating window is open, so an ordinary visit writes
   * nothing at all, and it keeps the last TRACE_MAX entries.
   */
  const TRACE_KEY = 'disneyPipTrace';
  const TRACE_MAX = 60;

  /** How a <video> looked at that moment, short enough to read in a row. */
  function sketch(el) {
    if (!el) return null;
    return (el.id || '?')
      + ':rs' + (el.readyState || 0)
      + (el.ended ? ':ended' : '')
      + (el.paused ? ':paused' : '')
      + (el.isConnected === false ? ':detached' : '');
  }

  let trace = [];

  /**
   * Records one line, but only while a floating window is open — before that
   * there is nothing to explain, and an ordinary visit should not write.
   * `force` is for the two events that frame a session: the window opening,
   * and the window going away (by then `pictureInPictureElement` is null).
   */
  function note(what, detail, force) {
    const pip = document.pictureInPictureElement;
    if (!pip && !force) return;
    trace.push({
      t: Math.round(performance.now()),
      v: document.visibilityState.charAt(0),
      e: what,
      pip: sketch(pip),
      d: detail === undefined ? null : detail,
    });
    if (trace.length > TRACE_MAX) trace = trace.slice(-TRACE_MAX);
    window.__disneyPipTrace = trace;
    // Private mode and a full quota both throw here. A diagnostic that can
    // take the script down with it would be worse than no diagnostic.
    try { localStorage.setItem(TRACE_KEY, JSON.stringify(trace)); } catch (error) { /* egal */ }
  }

  /** True for a <video> — including one inside a shadow root or another document. */
  function isVideo(node) {
    return !!node
      && node.nodeType === 1
      && String(node.tagName || '').toUpperCase() === 'VIDEO';
  }

  /**
   * Unlocks a SINGLE element. Returns whether there was anything to do, so
   * the observer does not claim to have changed something on every pass.
   */
  function unlock(node) {
    if (!isVideo(node) || !node.hasAttribute(ATTRIBUTE)) return false;
    node.removeAttribute(ATTRIBUTE);
    return true;
  }

  /**
   * Unlocks a whole subtree, open shadow roots included. Runs on startup and
   * for freshly inserted nodes only, never across the whole document on
   * every mutation — the player reshuffles its markup constantly, and a full
   * sweep per mutation would be noticeable on a page this size.
   */
  function unlockTree(root) {
    let count = 0;
    if (!root) return count;
    if (unlock(root)) count += 1;
    if (typeof root.querySelectorAll !== 'function') return count;
    for (const video of root.querySelectorAll('video')) {
      if (unlock(video)) count += 1;
    }
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) count += unlockTree(element.shadowRoot);
    }
    return count;
  }

  /** Layer 1: assignments to the property go nowhere. */
  function patchProperty(proto) {
    if (!proto) return false;
    const original = Object.getOwnPropertyDescriptor(proto, 'disablePictureInPicture');
    // No descriptor means the browser does not know the lock at all — then
    // there is nothing to unlock either. Not configurable: hands off,
    // `defineProperty` would throw and take the rest of the script with it.
    if (!original || !original.configurable) return false;
    Object.defineProperty(proto, 'disablePictureInPicture', {
      configurable: true,
      enumerable: original.enumerable,
      get() { return false; },
      set() { /* swallowed */ },
    });
    return true;
  }

  /** Layer 2: `setAttribute`/`toggleAttribute` ignore the name on <video>. */
  function patchAttributeSetters(proto) {
    if (!proto) return false;
    let patched = false;

    const originalSet = proto.setAttribute;
    if (typeof originalSet === 'function' && !originalSet.__pipPatched) {
      const setAttribute = function (name, value) {
        if (isVideo(this) && String(name).toLowerCase() === ATTRIBUTE) return undefined;
        return originalSet.call(this, name, value);
      };
      setAttribute.__pipPatched = true;
      proto.setAttribute = setAttribute;
      patched = true;
    }

    const originalToggle = proto.toggleAttribute;
    if (typeof originalToggle === 'function' && !originalToggle.__pipPatched) {
      const toggleAttribute = function (name, force) {
        // Do not just return `false`: the return value promises whether the
        // attribute is set AFTERWARDS — and it never is.
        if (isVideo(this) && String(name).toLowerCase() === ATTRIBUTE) return false;
        return arguments.length > 1
          ? originalToggle.call(this, name, force)
          : originalToggle.call(this, name);
      };
      toggleAttribute.__pipPatched = true;
      proto.toggleAttribute = toggleAttribute;
      patched = true;
    }

    return patched;
  }

  /**
   * The video to hand to Picture-in-Picture: the largest one that actually
   * has frames.
   *
   * SIZE ALONE PICKS THE WRONG ONE. A Disney+ series page carries a
   * full-size 1280x720 <video> with no source at all for the hero trailer.
   * It is the biggest video in the document and wins every area comparison,
   * but `requestPictureInPicture()` on it fails with
   *
   *     InvalidStateError: Metadata for the video element are not loaded yet
   *
   * — measured on /de-de/browse/entity-… on 19 Dec 2026. The player page has
   * a second decoy of its own: a 0x0 <video> that sits next to the real one.
   * `HAVE_METADATA` (1) is the lowest state at which Chrome accepts the call,
   * so anything below it is not a candidate, however large it looks.
   */
  function playableVideo(root) {
    const found = [];
    const collect = (node) => {
      if (!node || typeof node.querySelectorAll !== 'function') return;
      found.push(...node.querySelectorAll('video'));
      for (const element of node.querySelectorAll('*')) {
        if (element.shadowRoot) collect(element.shadowRoot);
      }
    };
    collect(root);
    const area = (v) => (v.offsetWidth || 0) * (v.offsetHeight || 0);
    return found
      .filter((v) => (v.readyState || 0) >= 1)
      .sort((a, b) => area(b) - area(a))[0] || null;
  }

  /**
   * Is the element currently in the Picture-in-Picture window finished with?
   *
   * Three ways an episode can be done, and Disney+ uses them in combination:
   * the element is taken out of the document, it reaches its end, or its
   * source is torn down and `readyState` drops back to 0. A window showing
   * any of those is a frozen last frame, not a video.
   */
  function isStale(el) {
    if (!el) return true;
    return el.isConnected === false || el.ended === true || (el.readyState || 0) === 0;
  }

  /**
   * Should the floating window move from `current` to `next`?
   *
   * Only when the old one is finished with. Without that gate the script
   * would snatch the window away from whatever you are watching the moment
   * any other video starts — a hover trailer on a browse row is enough.
   */
  function shouldHandOver(current, next) {
    if (!current || !isVideo(next) || next === current) return false;
    if ((next.readyState || 0) < 1) return false;
    return isStale(current);
  }

  // ------------------------------------------------------------------ setup

  patchProperty(window.HTMLVideoElement && window.HTMLVideoElement.prototype);
  patchAttributeSetters(window.Element && window.Element.prototype);

  // Observe `document`, not `document.documentElement`: at @run-at
  // document-start the <html> element may not exist yet, the Document object
  // always does.
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        unlock(record.target);
        continue;
      }
      for (const node of record.addedNodes) {
        if (isVideo(node)) note('video-added', sketch(node));
        unlockTree(node);
      }
      for (const node of record.removedNodes) {
        if (isVideo(node)) note('video-removed', sketch(node));
      }
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [ATTRIBUTE],
  });

  document.addEventListener('visibilitychange',
    () => note('visibility', document.visibilityState), true);

  unlockTree(document);
  document.addEventListener('DOMContentLoaded', () => unlockTree(document), { once: true });

  /*
   * KEEP THE FLOATING WINDOW ON THE EPISODE THAT IS ACTUALLY PLAYING.
   *
   * When an episode ends, Disney+ autoplays the next one in a NEW <video>
   * element — the ids count up, hivePlayer1, hivePlayer2 — and the window
   * stays bolted to the old, finished element. You end up watching a frozen
   * frame while the next episode plays in the tab behind it.
   *
   * Moving it needs no click, and that is not an assumption. Chrome says so
   * itself in the error it throws when the condition is missing:
   *
   *     NotAllowedError: Must be handling a user gesture if there isn't
   *     already an element in Picture-in-Picture.
   *
   * Measured on a two-video test page on 19 Dec 2026: with the window open
   * and `navigator.userActivation.isActive === false`, the handover was
   * accepted. The window also survives the old element being removed from
   * the document, so the exemption is still in force when the player tears
   * the finished episode down.
   *
   * `playing` does not bubble, so the listener captures. That also means it
   * does not reach a video inside a shadow root (media events are not
   * composed) — Disney+ keeps its player in the light DOM, and layers 1 and
   * 2 above do not depend on this path at all.
   */
  let handingOver = false;
  let failures = 0;
  let watchdog = null;
  let closingOurselves = false;

  async function handOverTo(next) {
    // The guard matters: requestPictureInPicture() fires `playing` on the
    // new element again, and without it the handler would call itself.
    if (handingOver) return;
    handingOver = true;
    unlock(next);
    note('request', sketch(next));
    try {
      await next.requestPictureInPicture();
      failures = 0;
      note('accepted', sketch(next));
    } catch (error) {
      failures += 1;
      note('refused', (error && error.name) + ': ' + (error && error.message));
      console.warn('[Disney+ PiP] Could not move the window to the new video ('
        + failures + '/' + MAX_FAILURES + '):', error && error.name, error);
      if (failures >= MAX_FAILURES) { note('gave-up'); stopWatchdog(); }
    } finally {
      handingOver = false;
    }
  }

  // Fast path: the moment the next episode starts, move the window.
  document.addEventListener('playing', (e) => {
    if (handingOver) return;
    const current = document.pictureInPictureElement;
    if (!shouldHandOver(current, e.target)) {
      // The interesting line when nothing happens: it says WHICH condition
      // said no, instead of leaving a silent gap in the trace.
      note('playing-ignored', sketch(e.target));
      return;
    }
    note('playing-handover', sketch(e.target));
    handOverTo(e.target);
  }, true);

  /*
   * SLOW PATH, and why there is one.
   *
   * The fast path assumes the `playing` event reaches this listener at a
   * moment when the old element already counts as finished. On a tab that is
   * visible that holds — six episode changes measured on 19 Dec 2026, every
   * one handed over within 2 seconds. In the background it was reported not
   * to work, and that could not be reproduced here: Claude in Chrome keeps
   * the page visible, so the one condition that differs could not be set.
   *
   * This is therefore written against named possibilities, not against a
   * diagnosis:
   *
   *   · the event arrives before the player has torn the old one down, so
   *     `shouldHandOver` says no and nothing tries again
   *   · the request is refused once, transiently
   *   · the event never reaches this listener at all
   *
   * A one-second check covers all three without depending on any of them
   * being the real cause. It runs ONLY while a floating window is open —
   * started on `enterpictureinpicture`, stopped on `leavepictureinpicture`
   * — so a Disney+ tab without Picture-in-Picture pays nothing for it, and
   * it gives up after MAX_FAILURES rather than asking forever.
   */
  function watchdogTarget(root, current) {
    if (!current) return null;
    const next = playableVideo(root);
    // Paused is the fast path's job: an element that has not started yet
    // will fire `playing` in a moment. Only take over what is already
    // running, so the window is never parked on a still frame.
    if (!next || next.paused) return null;
    return shouldHandOver(current, next) ? next : null;
  }

  function stopWatchdog() {
    if (watchdog === null) return;
    clearInterval(watchdog);
    watchdog = null;
  }

  document.addEventListener('enterpictureinpicture', (e) => {
    note('enter', sketch(e.target), true);
    failures = 0;
    if (watchdog !== null) return;
    watchdog = setInterval(() => {
      if (handingOver) return;
      const next = watchdogTarget(document, document.pictureInPictureElement);
      if (next) handOverTo(next);
    }, WATCHDOG_MS);
  }, true);

  document.addEventListener('leavepictureinpicture', (e) => {
    note('leave', sketch(e.target) + (closingOurselves ? ' (alt+p)' : ' (von aussen)'), true);
    stopWatchdog();
    if (closingOurselves) return;
    // Measured on 19 Dec 2026: the window can close without anyone calling
    // exitPictureInPicture() — the patched method logged no caller. After
    // that nothing can bring it back on its own, because Chrome wants a
    // keypress again. Saying so beats leaving you to wonder.
    const running = playableVideo(document);
    if (running && !running.paused) {
      console.warn('[Disney+ PiP] The window closed while a video was still playing. '
        + 'Nothing can reopen it without a keypress — press Alt+P.');
    }
  }, true);

  // Alt+P toggles. `capture: true` so the player cannot grab the key first.
  document.addEventListener('keydown', async (e) => {
    if (!e.altKey || e.code !== 'KeyP' || e.ctrlKey || e.metaKey) return;
    const video = playableVideo(document);
    if (!video) {
      // Say it instead of doing nothing: pressing the key on a page whose
      // video has not started is the most likely way to meet this script,
      // and a silent no-op looks exactly like a broken script.
      console.warn('[Disney+ PiP] No video with loaded metadata here — start playback first.');
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    unlock(video);
    try {
      if (document.pictureInPictureElement) {
        // Mark it, so the leave handler does not report your own keypress
        // as the window closing on its own.
        closingOurselves = true;
        try { await document.exitPictureInPicture(); } finally { closingOurselves = false; }
      } else {
        await video.requestPictureInPicture();
      }
    } catch (error) {
      // Most common case: NotAllowedError, because the page sees no user
      // activation right now. Swallowing it silently would be wrong — you
      // would go looking for the bug in the patch instead of the keypress.
      console.warn('[Disney+ PiP] Picture-in-Picture refused:', error && error.name, error);
    }
  }, true);
})();
