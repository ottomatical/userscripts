# userscripts

My Tampermonkey userscripts. Every computer installs them from this repo, and Tampermonkey keeps them up to date from here.

| Script | Site | What it does | Install |
|---|---|---|---|
| KTH Canvas – download files | canvas.kth.se | Downloads every file in a course (or just the current page) as one ZIP or as separate files. It also works when the Files tab is hidden. | [install](https://raw.githubusercontent.com/ottomatical/userscripts/main/kth-canvas-download.user.js) |
| Snabbgross Club – rabatt i procent | snabbgrossclub.se | Shows each product's discount in %, sorts by discount, and compares prices with Hemköp and ICA. | [install](https://raw.githubusercontent.com/ottomatical/userscripts/main/snabbgross-rabatt.user.js) |

## On a new computer

Install Tampermonkey, then click each **install** link above and confirm. That's all.

## Changing a script

Edit the file here, then commit and push. **Don't** edit in Tampermonkey's own editor, because the next update from GitHub overwrites that copy.

Tampermonkey only installs an update when `@version` goes up. The pre-commit hook in `.githooks/` bumps it for you (1.3 → 1.4, 1.0.0 → 1.0.1) whenever a script's code changed. Turn it on once per clone:

```sh
git config core.hooksPath .githooks
```

Tampermonkey checks for updates about once a day. To get a change right away, open the Tampermonkey menu and choose **Check for userscript updates**.

Only the code syncs. Anything a script saves in a site's own storage, such as Snabbgross price comparisons, stays in each browser.

## Testing the Canvas script

`test/mock_canvas.py` is a fake Canvas server. It drives the script in headless Chromium with a stand-in for `GM_xmlhttpRequest`. Usage is in its docstring.
