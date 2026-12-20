# Disney+: unlock Picture-in-Picture

A Tampermonkey userscript that keeps Picture-in-Picture available on Disney+ —
and keeps the floating window on the episode that is actually playing.

Disney+ puts `disablepictureinpicture` on its `<video>` element, which removes
the Picture-in-Picture entry from Chrome's context menu and from the media
controls. This script takes it back off — and keeps it off.

## Install

With Tampermonkey active, open
**[disneyplus-pip.user.js](https://raw.githubusercontent.com/KrohnMi/disneyplus-pip/main/disneyplus-pip.user.js)**.

Updates come from that same URL, so there is nothing to re-install later.

## Use

**Start playback first, then press Alt+P.** The same key closes the floating
window again.

Playback has to be running: Chrome refuses `requestPictureInPicture()` on a
video whose metadata is not loaded yet. On a series page, pressing Alt+P before
you start an episode writes a line to the console saying so.

Right-clicking the player does **not** get you there on Disney+. The player
covers its `<video>` with a `pointer-actions` overlay, so the click never
reaches the video and Chrome offers the page's context menu instead of the
video one. The overlay does not cancel the event — it simply sits on top.
That is why this script carries a hotkey at all.

## How it works, and why it is not just a MutationObserver

The player does not set the attribute once. It sets it again on every new
`<video>`, and a single-page player builds a new one for every episode, trailer
and ad break. An observer can only ever clean up *afterwards*: at least one
microtask sits between the attribute appearing and being removed, and that is
the window in which Chrome decides whether to offer Picture-in-Picture at all.

So the script stops the attribute from being set, in three layers:

1. **Property setter.** `HTMLVideoElement.prototype.disablePictureInPicture`
   gets a setter that swallows assignments, so `video.disablePictureInPicture =
   true` no longer reflects into the DOM.
2. **Attribute setters.** `setAttribute` and `toggleAttribute` ignore that one
   attribute name — but only on `<video>`; everything else passes through
   untouched.
3. **Observer.** Still there as a net for the one path the first two cannot
   cover: markup that already carries the attribute when the parser hands it
   over (`innerHTML`, server-rendered HTML).

What counts is the **content attribute in the DOM**, not the JS property.
Chrome reads its internal state from the attribute, so faking the getter alone
changes nothing. Layer 1 works because its *setter* blocks the reflection.

`@grant none` is deliberate: only without a grant does the script run in the
page's own context, where `HTMLVideoElement.prototype` is the same object the
Disney+ code uses. With a grant the patch would land in Tampermonkey's sandbox
and do nothing — silently. The test checks for it, because that is exactly the
kind of change that looks harmless.

There is no automatic Picture-in-Picture on tab switch: Chrome needs fresh user
activation for `requestPictureInPicture()` and throws `NotAllowedError`
otherwise. Pressing Alt+P *is* that activation.

Deliberately not covered: closed shadow roots (layers 1 and 2 still reach
inside, only the sweep of layer 3 cannot) and `setAttributeNS` (the attribute
has no namespace).

### Which video gets picked

Not the largest one — the largest one that actually has frames.

A Disney+ series page carries a full-size 1280×720 `<video>` with no source at
all for the hero trailer, and the player page keeps a 0×0 `<video>` next to the
real one. Picking by area alone hands the trailer placeholder to
`requestPictureInPicture()`, which fails with *"Metadata for the video element
are not loaded yet"*. So candidates need `readyState >= HAVE_METADATA`, and if
none qualifies the script says so instead of doing nothing.

### Following the next episode

When an episode ends, Disney+ autoplays the next one in a **new** `<video>`
element — the ids count up, `hivePlayer1`, `hivePlayer2`. The floating window
stays bolted to the old, finished element, so you watch a frozen frame while
the next episode plays in the tab behind it.

The script moves the window across. That needs no click, and Chrome states the
rule in the error it throws when the condition is missing:

> `NotAllowedError: Must be handling a user gesture if there isn't already an
> element in Picture-in-Picture.`

An open window is its own permission. Measured on a two-video test page:
with the window open and `navigator.userActivation.isActive === false`, the
handover was accepted — and the window survives the old element being removed
from the document, so the exemption still holds while the player tears the
finished episode down.

It only moves when the old one is **finished with** — removed from the
document, ended, or its source torn down. Without that gate the window would
be snatched away from whatever you are watching the moment any other video
starts, and a trailer playing on hover in a browse row is enough.

There are two paths to it. The fast one reacts to the `playing` event; on a
visible tab that handed over within two seconds in all six episode changes
measured. The slow one is a one-second check that runs **only while a floating
window is open** — started on `enterpictureinpicture`, stopped on
`leavepictureinpicture` — and gives up after three refusals. It exists because
a handover that was reported not to work on a backgrounded tab could not be
reproduced here, and it covers the cases that can be named without knowing
which one is real: the event arriving too early for the gate, a single
transient refusal, and the event never arriving at all.

Note that if the floating window **closes**, nothing can reopen it on its own
— Chrome wants a keypress again. The window closing by itself has been seen
once, without anything calling `exitPictureInPicture()`. The script says so in
the console when it happens; press Alt+P to bring it back.

### The trace

While a floating window is open, the script records its own events — the
window opening and closing, each handover attempt and its outcome, the
player swapping `<video>` elements, and whether the page was visible at the
time. The last 60 entries, readable from any Disney+ tab:

```js
JSON.parse(localStorage.disneyPipTrace)
// [{ t: 91233, v: "h", e: "playing-handover", pip: "hivePlayer1:rs0:detached", d: "hivePlayer2:rs4" }, …]
```

`t` is milliseconds since the page loaded, `v` is `v`isible or `h`idden, `e`
the event, `pip` the element the window was on, `d` whatever the event is
about.

It is in `localStorage` rather than only on `window` for a reason: automation
cannot put a tab in the background — a page driven that way reports `visible`
throughout and never fires `visibilitychange`, even with another tab of the
same window in front. A trace living only in that tab's page is therefore
unreachable from outside, while `localStorage` is shared across tabs of the
same origin and can be read afterwards.

Only this script's own events go in: timestamps, visibility, and the ids the
player gives its `<video>` elements. No titles, no addresses, nothing about
what is being watched. An ordinary visit without Picture-in-Picture writes
nothing at all.

### Checking which build is running

The script publishes its version on the page, so you never have to infer it
from behaviour. In the console on any Disney+ tab:

```js
window.__disneyPipUnlocked   // "1.1.1", or undefined if the script is not active
```

The constant in the body and `@version` in the header are two places that have
to agree; the checker fails if they drift apart, in either direction.

## Measured against the live site

On 19 December 2026, Disney+ web player bundle 3.2.1, Brave on macOS:

- The player calls `setAttribute('disablepictureinpicture', …)` from
  `definePlayerComponent-BuCdgIv1.js` — twice per episode. Both calls were
  swallowed, and the attribute never appeared in the DOM.
- `document.pictureInPictureElement` was the playing `<video>` after Alt+P, on
  a film and on a series episode.
- The attribute is also kept off a `<video>` that the page creates itself and
  sets the property on directly, which is layer 1 doing its job.

## Checks

```sh
node check-disneyplus-pip.js
```

No browser needed. The checker cuts the real functions out of the userscript
and runs them against a stand-in DOM in which `disablePictureInPicture`
reflects the content attribute the way a browser does — so a patch that only
fakes the getter fails the test. It also checks the metadata header, including
`@grant none` and the update URLs.

The checker is verified by mutation: breaking any one of the guards in the
userscript (removing the `setAttribute` guard, dropping the shadow-root
recursion, adding a grant, renaming the attribute, …) makes it fail.

It runs on every push through [`.github/workflows/check.yml`](.github/workflows/check.yml),
because a push to `main` is the release.

## Releasing

There is no deploy step. `main` **is** the update channel: the installed script
fetches `disneyplus-pip.user.js` straight from `raw.githubusercontent.com`, so
a push publishes it — within five minutes, which is how long that URL is
cached.

Two things follow from that:

- **Raise `@version`** in the header, or Tampermonkey will not fetch the new
  file at all. It only updates when the version goes up.
- **Do not push a half-finished `main`.** There is no staging copy between the
  branch and everyone's browser.

The repository has to stay public. Making it private would break every
installed copy's update check, and Tampermonkey would not report it — a failed
check looks the same as "nothing new".

## Licence

MIT — see [LICENSE](LICENSE).
