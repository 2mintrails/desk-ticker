# Archived themes (22 Dec 2026)

E-ink (the `swiss` key), Calm dark and Anime 90s were removed from the app to keep `index.html` smaller and quicker to test.
The app now has two themes: Ambient and Retro. A phone set to a removed theme opens in Ambient.

## Everything, exactly as it was
The branch `archive-themes` (commit 376ee74, v25.54) holds the full app with all themes: `git show archive-themes:index.html > old.html` to look at it, or `git checkout archive-themes -- index.html` to restore it.
It stays on GitHub as long as the branch is not deleted; the commit is also in the history of `main`.

## What is in this folder
| File | What it holds |
|---|---|
| `eink.css` | every CSS rule that only E-ink used (selectors with `body.swiss`) |
| `anime90s.css` | every CSS rule that only Anime 90s used, including its `@keyframes` |
| `anime90s.js` | the painted weather scene script (skyline, clouds, petals, rain, picking the scene) |
| `calm-dark.css` | the few rules only Calm dark used (most of Calm was shared with Ambient and stayed) |
| `menu-buttons.html` | the three theme swatch buttons from the theme menu |

## To bring a theme back
1. Add its key back to `LOOKS` in `index.html` (E-ink: `swiss`, Anime: `anime`, Calm: `calm`) and its swatch button from `menu-buttons.html`.
2. Paste its CSS file into a `<style>` block and, for Anime, its script plus the markup noted at the top of `anime90s.js`.
3. Add back the lines that switch the body class on: `document.body.classList.toggle('swiss', THEME === 'swiss')`, same for `anime` and `calmlook`.
4. These themes were built before the Compact/Range layouts, the weather scenes (v25.53) and the event flag (v25.54), so test them: they will not have these features until someone builds them in. Start from that branch, then bring the newer parts across.

Note: the `calm` body class itself is the shared base style of every theme and was NOT removed. Only `calmlook` (the Calm theme itself) was.
