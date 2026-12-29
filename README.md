# Universal Stream Booster

A small browser extension (and equivalent userscript) that makes HTML5 video
behave better on any site:

- **Autodetects the main video** on the page and ignores thumbnails, hover
  previews, muted background loops and webcam streams. Works inside iframes
  and shadow DOM.
- **Picks the best sustainable quality**: the lowest level that fills your
  screen, stepped down when the network cannot keep up or the PC drops frames,
  and stepped back up when things recover.
- **Rebuffers cleanly**: playback starts immediately; on a real stall it
  refills the buffer in one pause instead of stuttering.
- **Stats HUD** in the corner: version, current quality, seconds buffered, and whether
  quality is network- or CPU-limited.

It is built to cost nothing on pages without video: no MutationObserver, no
always-on timers. One 1 Hz timer runs only while a video is playing.

The badge ends with the kind of video: `HLS`, `DASH`, `YouTube`, or `stream` when
it cannot be told. `MP4 (browser buffer)` (or the like) means the site plays a
plain file. The browser then decides how far ahead to download, often only 2-20
seconds, and neither the page nor this extension can change it.

## Supported players

Quality selection needs a player API. Adapters exist for:

| Player | Status |
|---|---|
| JW Player | tested |
| YouTube | tested |
| hls.js | tested, including private copies inside React and Vue players, `<hls-video>` and Mux Player |
| dash.js 4 and 5 | tested, also inside React and Vidstack |
| Video.js | tested |
| Plyr | tested |
| Vidstack | tested with hls.js and dash.js |
| Shaka, ArtPlayer | tested |
| DPlayer | tested with a custom hls.js type; its built-in `hls` type uses the browser's own HLS in recent Chrome, which offers no quality control |

On any other site the stall rebuffering and HUD still work, and the HUD shows
the real decoded resolution.

Not reachable: a player object kept only in a closure (for example a local
variable in Vue's `<script setup>`), and HLS played by the browser itself.
`extension/early.js` notes dash.js players as they are created; the userscript
does not have it, so there dash.js is only found through a framework or global.

On hls.js, Vidstack and dash.js the player's own automatic quality stays on (or
is switched on when the site pinned a level); the booster only limits it to what
the screen and PC can handle, and deepens the buffer. A quality you pick in the
player's menu is never overridden, so on a connection too slow for it the video
will pause to load. Pick *Auto* to hand control back.

### Social feeds (X, Facebook, Instagram, TikTok, Reddit)

These sites use private players, so quality is left to the site; the booster
only adds the stall rebuffering, for videos of a minute or longer.
Feed behaviour is handled explicitly:

- the stats badge is off, because it would cover the small videos; only a short
  "rebuffering…" note shows during a hold (`noHudHosts` lists the sites)
- muted autoplay loops are ignored until you unmute one
- a rebuffer hold is dropped when the site pauses the video (scrolled away)
  or recycles the element for the next clip, so nothing resumes off-screen
- short clips and reels are never paused to rebuffer

## Install

**Extension (Brave / Chrome / Edge)**

1. Open `brave://extensions` (or `chrome://extensions`) and turn on
   *Developer mode*.
2. Click *Load unpacked* and choose the `extension/` folder.

Or start the browser with `--load-extension=/path/to/extension`.

**Userscript**

Install `universal-stream-booster.user.js` in Tampermonkey or Violentmonkey.
It is the same code as `extension/content.js` with a userscript header.

## Settings

Edit the `CFG` block at the top of `extension/content.js`, then reload the
extension.

| Setting | Default | Meaning |
|---|---|---|
| `maxHeight` | `0` | Hard cap on quality, e.g. `1080`. `0` = no cap. |
| `capToScreen` | `true` | Never force more pixels than the screen can show. |
| `adaptQuality` | `true` | Step down on stalls / dropped frames, back up when healthy. |
| `startupHold` | `false` | Also pause at startup to fill a deep buffer first. |
| `resumeBufferSec` | `15` | Most buffer to refill before resuming after a stall. |
| `fastResumeSec` | `5` | Resume this early instead when the buffer refills faster than it plays. |
| `playerBufferSec` | `60` | Raise the player's own forward buffer goal to this (hls.js, dash.js, Vidstack, Shaka, Video.js). `0` = leave it alone. |
| `playerBufferMB` | `110` | Size limit for that buffer on hls.js, Vidstack and dash.js, so 4K stays within the browser's memory quota. |
| `noHoldHosts` | `['fli.cx']` | Sites that refill after a stall themselves; the booster never pauses there. |
| `minDurationSec` | `60` | Never hold videos shorter than this. |
| `showHud` | `true` | Show the stats badge. |
| `noHudHosts` | X, Facebook, Instagram, Threads, TikTok, Reddit | Sites without the stats badge. |
| `hudAutoHide` | `true` | Fade the badge in when the mouse moves and out when it rests. `false` = always visible. |
| `hudHideMs` | `2500` | How long after the last mouse movement the badge fades out. |
| `hudTopOffset` | `84` | Distance in pixels between the top edge of the video and the badge. |
| `hudPosition` | `top-left` | Corner of the video the badge sits in: `top-left`, `top-right`, `bottom-left`, `bottom-right`. |

## Keeping the two copies in sync

`universal-stream-booster.user.js` = its 9-line header + `extension/content.js`.
After editing `content.js`:

```sh
{ head -n 9 universal-stream-booster.user.js; cat extension/content.js; } > /tmp/usb.js \
  && mv /tmp/usb.js universal-stream-booster.user.js
```

## Tests

```sh
node tests/run.mjs            # everything, about 80 seconds
node tests/run.mjs dash5 pick # only these
```

Needs Node 22+, Chrome, Edge or Brave, and internet access: the pages in
`tests/pages/` load the real player libraries and public test streams. Set
`CHROME` to use a specific browser.
