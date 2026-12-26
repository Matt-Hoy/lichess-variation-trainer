# Lichess Variation Trainer (Firefox extension)

Train **all variations of a Lichess study chapter** in shuffled order, with
per-line and overall scoring — instead of only getting a score for the
chapter's mainline.

## Install (temporary, for development)

1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on…** and pick `manifest.json` in this folder.
3. Open an **interactive lesson (gamebook)** study chapter on lichess.org
   (the chapter type whose header says e.g. “Interactive lesson”).
4. The panel (top-right of the board) lets you start a session.

For a permanent install, zip this folder (`web-ext build` or manually) and
sign it at addons.mozilla.org, or keep re-loading it as temporary (it resets
on Firefox restart).

## How it works

- The panel lists every leaf line of the chapter in **shuffled order** with
  a live percentage per completed line. Lines are labelled only by the
  defining opponent move (e.g. `4...d5`), or `Initial Position` — move
  lists are never shown before you've played them.
- The panel docks beside the board when there is room; click the **✕** in
  its header to hide it entirely (a slim *Trainer* tab reopens it, and the
  hidden state persists across reloads).
- **Scoring:** only your *first attempt* at each move counts.
  - Correct first try → counts correct.
  - Wrong move first → that move is a miss; the position retries automatically.
  - **“View the solution”** → that move is a miss, but the line continues —
    subsequent moves are scored normally.
  - Hints (“Get a hint”) do not affect the score.
- **Overall score** shows both a move-weighted % (total correct ÷ total
  moves in started lines) and the mean of per-line percentages.
- **End session early** (or finish all lines) → report sorted worst-first:
  lines to review, partially-played line, and lines not attempted.
  The report can be copied or downloaded, and you can immediately start a
  new shuffled session containing only the lines below 100%.
- Sessions persist in `browser.storage.local` per chapter — reload the page
  and use **Resume saved** to continue.
- **Spaced repetition:** every completed line enters a persistent catalog
  and is never removed — SM-2-lite scheduling by score (≥90% grows fast,
  <50% lapses straight back into the pool), intervals capped at 90 days
  with fuzz and day-granular due dates (everything due today is due from
  midnight). Extra practice ahead of schedule never pushes a line's next
  review later than its already-scheduled date (nearest date wins; an
  on-time pass always schedules afresh into the future). A first-time
  100% starts gently at ~7 days. After a lapse, a
  line must pass cleanly twice before its intervals can grow long again
  (success-after-struggle is capped, not celebrated), and each lapse
  permanently lowers its ease. Lines with lifetime misses but no card are
  rebuilt into the pool automatically. When lines are due, the panel
  offers **⏰ Review N due**. The full catalog (all chapters, due dates,
  reps/lapses) is listed in the extension settings page.
- **Lifetime statistics:** every completed line (including perfect ones)
  accumulates lifetime accuracy, misses, perfects, and lapses. The settings
  page summarizes these per chapter and ranks weakest / strongest /
  most-missed lines across all your studies.
- **Export / Import:** the settings page can download all training data
  (catalog, statistics, saved sessions) as JSON and merge it into another
  browser/device (per-line, most-progress wins; safe to re-import).
- **Whole-study sessions:** the panel scope selector can train every
  chapter of a study in one shuffled session (switching chapters
  automatically), which suits FEN/puzzle chapters — one chapter per
  position — as well as ordinary studies. Lines are gathered from
  Lichess's whole-study PGN export in a single request; chapters are
  visited only when one of their lines comes up (non-lesson chapters
  are skipped).

### Settings

- **Start lines from move 1** vs **from branch point**: in branch mode each
  line starts at its deepest branch point (the last move where it departs
  from the continuation above it), skipping shared prefixes — those are
  still trained by the sibling line that takes the main continuation there.
  Toggle in the panel dropdown or extension settings; switching mid-session
  recomputes lines that haven't started yet.

### Notes / limitations (v0.1)

- Works on gamebook (interactive lesson) chapters. “Practice” (puzzle)
  chapters use a different Lichess mode and are not supported yet.
- Lines are the leaf paths of the chapter tree (permanent, non-computer
  nodes). A line with no moves for your side is skipped.
- Transpositions onto the target line are remapped automatically.

## Files

- `core.js` — pure session/scoring logic (unit-tested, no DOM).
- `page.js` — page-world driver: hooks `window.site.analysis.gamebookPlay()`,
  replaces its mainline-only state machine with a target-line one, renders
  the panel/report.
- `content.js` — isolated-world bridge: injects the page scripts and
  proxies storage.
- `test/core.test.js` — run with Node: `node test/core.test.js`
  (here it was run via JavaScriptCore/JXA).

## Privacy

Everything is stored locally in your browser. The extension only talks to
lichess.org pages you already have open; it sends no data anywhere.
