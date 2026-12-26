# AMO Listing Draft (not shipped in the add-on zip)

Copy-paste material for the submission form at
<https://addons.mozilla.org/developers/addon/submit/>, plus a checklist.
Distribution choice: **Listed on AMO** (public listing, automatic updates).

## Form fields

- **Name:** Lichess Variation Trainer
- **URL slug:** lichess-variation-trainer
- **Summary (short):** Train every variation of a Lichess study chapter in
  shuffled order, with per-line scoring, spaced repetition, and lifetime
  statistics. (188 chars)
- **Description:**
  Lichess's built-in study trainer only plays a chapter's mainline. This
  extension trains *all* variations of a chapter (interactive-lesson /
  gamebook chapters) in shuffled order, inside Lichess's own trainer:

  • Every variation line scored per move — first attempt only. A wrong
    move or “View the solution” counts as a miss for that move; the line
    then continues.
  • Start lines from move 1, or from their (deepest) branch point to skip
    shared prefixes.
  • A progress panel lists all lines in shuffled order with your
    percentage on each; overall score shown move-weighted and as a
    per-line mean.
  • End a session any time (or finish it) and get a review screen of the
    lines below 100% — retrain one or all with a click.
  • Spaced repetition: every completed line enters a review catalog
    scheduled SM-2-style by score (intervals capped at 90 days; lines
    that lapse must pass cleanly twice before intervals grow long
    again). Due lines surface as a “Review N due” session on the chapter
    page and in the toolbar popup.
  • Lifetime statistics per line and per chapter (accuracy, misses,
    perfects, lapses) with weakest/strongest/most-missed rankings in the
    settings page.
  • Replay any line unscored, jump back to previous lines, restart a
    session, resume after reload — training progress, catalog, and stats
    live in local browser storage only. Nothing is transmitted anywhere;
    optional JSON export/import moves your data between devices.

  Requires chapters set to Lichess's interactive-lesson (gamebook) mode.
- **Category:** Education (fallback: Sports)
- **Tags:** chess, lichess, study, training, spaced repetition, openings
- **License:** MIT (see LICENSE in the submission zip)
- **Homepage URL:** https://github.com/Matt-Hoy/lichess-variation-trainer
- **Support URL:** https://github.com/Matt-Hoy/lichess-variation-trainer/issues
- **Privacy policy URL:** https://github.com/Matt-Hoy/lichess-variation-trainer/blob/main/PRIVACY.md
  (push the repo first so the link resolves; no data leaves the device)
- **Default locale:** English (en-US)

## Screenshots to capture (from real use, dark panel visible)

1. Panel mid-session on a study chapter board (lines list + scores).
2. Settings page (dark themed) showing statistics rankings.
3. Review screen (below-100% lines) or due-review button state.

## Source code note for reviewers

The submitted zip *is* the complete, unminified source (manifest at root;
`core.js` pure logic + unit tests under `test/` in the repo). The extension
injects `core.js`/`page.js` into lichess.org study pages to drive Lichess's
own gamebook trainer (`window.site.analysis.gamebookPlay()`), and bridges
all storage through its content script. No remote code, no network calls,
no tracking. `test/mock-lichess.html` is an offline mock used by the
integration test in the repo.

## Submission checklist

1. Push repo (so LICENSE/PRIVACY/repo links resolve).
2. Upload `lichess-variation-trainer.zip` (root of this repo folder).
3. Choose **listed on AMO**; fill the fields above; upload screenshots.
4. If asked for source: same zip (already readable) or link the repo.
5. Submit; automated review first, manual review may follow.
6. On approval: install from the listing page; future versions are
   submitted as new uploads and update automatically.
   Keep the `browser_specific_settings.gecko.id` in manifest.json
   unchanged forever — AMO requires the same ID for updates.
