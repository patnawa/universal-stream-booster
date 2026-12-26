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
- **Stats HUD** in the corner: current quality, seconds buffered, and whether
  quality is network- or CPU-limited.

It is built to cost nothing on pages without video: no MutationObserver, no
always-on timers. One 1 Hz timer runs only while a video is playing.

## Supported players

Quality selection needs a player API. Adapters exist for:

| Player | Status |
|---|---|
| JW Player | tested |
| YouTube | tested |
| hls.js | tested |
| Video.js | tested |
| Plyr | tested |
| Shaka, ArtPlayer, DPlayer | written, untested |

On any other site the stall rebuffering and HUD still work, and the HUD shows
the real decoded resolution.

### Social feeds (X, Facebook, Instagram, TikTok, Reddit)

These sites use private players, so quality is left to the site; the booster
adds the HUD and, for videos of a minute or longer, the stall rebuffering.
Feed behaviour is handled explicitly:

- the badge sits on the video it describes and follows it while scrolling;
  it is hidden once that video leaves the screen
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
| `playerBufferSec` | `60` | Raise the player's own forward buffer goal to this (hls.js, Shaka, Video.js). `0` = leave it alone. |
| `minDurationSec` | `60` | Never hold videos shorter than this. |
| `showHud` | `true` | Show the stats badge. |
| `hudAutoHide` | `true` | Fade the badge in when the mouse moves and out when it rests. `false` = always visible. |
| `hudHideMs` | `2500` | How long after the last mouse movement the badge fades out. |
| `hudPosition` | `top-left` | Corner of the video the badge sits in: `top-left`, `top-right`, `bottom-left`, `bottom-right`. |

## Keeping the two copies in sync

`universal-stream-booster.user.js` = its 9-line header + `extension/content.js`.
After editing `content.js`:

```sh
{ head -n 9 universal-stream-booster.user.js; cat extension/content.js; } > /tmp/usb.js \
  && mv /tmp/usb.js universal-stream-booster.user.js
```
