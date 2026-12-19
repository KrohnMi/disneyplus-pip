# userscripts

Tampermonkey userscripts. Each one is a single self-contained file, published
to a self-hosted URL so Tampermonkey can update it on its own.

| Script | What it does | Install |
|---|---|---|
| [`disneyplus-pip.user.js`](disneyplus-pip.user.js) | Keeps Picture-in-Picture available on Disney+ | [install](https://tampermonkey.mkrohn.dev/userscript/disneyplus-pip.user.js) |

## Disney+: unlock Picture-in-Picture

Disney+ puts `disablepictureinpicture` on its `<video>` element, which removes
the Picture-in-Picture entry from Chrome's context menu and from the media
controls. The script takes it back off.

**Install:** with Tampermonkey active, open
<https://tampermonkey.mkrohn.dev/userscript/disneyplus-pip.user.js>. Updates are
picked up automatically from that URL — nothing to re-install later.

**Use:** start a video, then either right-click it twice and choose
Picture-in-Picture, use Chrome's media controls, or press **Alt+P**. Alt+P also
closes the floating window again.

### How it works, and why it is not just a MutationObserver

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
and do nothing — silently. That is checked by the test, because it is exactly
the kind of change that looks harmless.

There is no automatic Picture-in-Picture on tab switch: Chrome needs fresh user
activation for `requestPictureInPicture()` and throws `NotAllowedError`
otherwise. Pressing Alt+P *is* that activation.

Not covered, on purpose: closed shadow roots (layers 1 and 2 still reach inside,
only the sweep of layer 3 cannot) and `setAttributeNS` (the attribute has no
namespace).

## Checks

```sh
node check-disneyplus-pip.js
```

No browser needed. The checker cuts the real functions out of the userscript and
runs them against a stand-in DOM in which `disablePictureInPicture` reflects the
content attribute the way a browser does — so a patch that only fakes the getter
fails the test. It also checks the metadata header, including `@grant none` and
the `@downloadURL` that `deploy.sh` matches literally.

The checker is verified by mutation: breaking any one of the guards in the
userscript (removing the `setAttribute` guard, dropping the shadow-root
recursion, adding a grant, …) makes it fail.

## Publishing

```sh
./deploy.sh --dry-run        # check, upload nothing
./deploy.sh                  # publish every script
./deploy.sh disneyplus-pip   # publish one
```

`deploy.sh` ships the **committed** state (`git HEAD`), never the working copy,
writes `<name>.user.js` plus a short `<name>.meta.js` to the VPS, and then reads
the live `.meta.js` back to confirm the version that is actually being served.
It refuses to publish a version that is not higher than the live one, since
Tampermonkey would never fetch it.

GitHub is the source of truth; `tampermonkey.mkrohn.dev` is the update channel
the installed script talks to.

## Licence

MIT — see [LICENSE](LICENSE).
