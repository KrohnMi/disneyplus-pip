# Disney+: unlock Picture-in-Picture

A Tampermonkey userscript that keeps Picture-in-Picture available on Disney+.

Disney+ puts `disablepictureinpicture` on its `<video>` element, which removes
the Picture-in-Picture entry from Chrome's context menu and from the media
controls. This script takes it back off — and keeps it off.

## Install

With Tampermonkey active, open
**[disneyplus-pip.user.js](https://raw.githubusercontent.com/KrohnMi/disneyplus-pip/main/disneyplus-pip.user.js)**.

Updates come from that same URL, so there is nothing to re-install later.

## Use

Start a video, then either right-click it twice and choose Picture-in-Picture,
use Chrome's media controls, or press **Alt+P**. Alt+P closes the floating
window again too.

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
