# Privacy Policy — Lichess Variation Trainer

_Last updated: 2026-12-24_

## What the extension stores

Lichess Variation Trainer stores the following **only in your browser's
local extension storage (`browser.storage.local`)** on your device:

- Training session progress for Lichess studies you train (lines completed,
  per-move results, scores)
- A spaced-repetition review catalog and lifetime statistics derived from
  your training results (scores, repetition counts, due dates)
- Your extension settings (start-mode preference, scheduling preference,
  panel visibility)

## What the extension does not do

- It does **not** collect, transmit, sell, or share any personal data.
- It makes **no network requests** of its own: the only network activity is
  the normal page loads between your browser and lichess.org (and, if you
  use it, the export file you explicitly download yourself).
- It contains **no analytics, tracking, advertising, or third-party services**.
- It does not access your Lichess account credentials. It runs only on
  lichess.org study pages you open, using the page session you already have.

## Permissions explained

- **Storage (`storage`)** — to save the local training data described above.
- **Access to lichess.org pages** — to display the training panel on study
  chapters and interact with Lichess's own lesson/training interface.
  Page content is processed locally in your browser to enumerate study
  variations and score your moves; it is not sent anywhere.

## Export / Import

Export produces a JSON file **downloaded by your browser at your explicit
request**. Import reads such a file locally and merges it into local storage.
Nothing is uploaded anywhere by the extension.

## Deletion

You can delete your data at any time:

- Per chapter: “Delete chapter data” buttons on the settings page (catalog,
  statistics, and saved session for that chapter).
- Everything: “Delete all training data” on the settings page, or simply
  remove/uninstall the extension, which clears its local storage.

## Contact

Questions: open an issue or discussion on the project's GitHub repository.
