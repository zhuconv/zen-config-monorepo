# Tab Autofill for Zen

When the URL bar completes a site inline, press **Tab** to accept it and keep typing, the way Arc does. While you type, the search glass on the left turns into the favicon of the site Enter would open.

| You do | URL bar shows |
|---|---|
| type `doc` | `doc[s.python.org/]`, with the site's favicon on the left (`[ ]` is the selected completion) |
| press Tab | `docs.python.org/▏`: the completion is accepted and the caret is at the end |
| type `3/l` | `docs.python.org/3/l[ibrary/]`: paths complete one segment at a time |
| press Tab again | `docs.python.org/3/library/▏` |
| type `red panda` | the search glass comes back: Enter will search |

Everything else stays as Zen does it:

- With no pending completion, including just after you accepted one, Tab normally moves through the results.
- Where Zen offers site search, Tab is Zen's. When the URL bar shows `Search Reddit` `Press Tab`, as it does for `red[dit.com/]` in Zen 1.27.1b, Tab starts the Reddit search, the same as without this mod. Zen offers it on the bare domain of a site it can search (GitHub, Hacker News, Reddit, Spotify, Twitch, X, Wikipedia, YouTube and your search engines) and on keywords such as `yt`. To accept the completion there, press Right or End. Paths such as `reddit.com/r/zen[_browser/]` still complete with Tab.
- Shift+Tab, the arrow keys and Enter are unchanged, and Tab in an empty URL bar still opens Zen's commands.
- When you pick a result with the arrow keys, the icon shows that result's favicon. Searches keep the glass.

Which sites get completed is still up to Zen, which uses your history. The favicon comes from the history database, so nothing is fetched while you type. Sites without a stored icon show the default globe.

## Install

From the repository root, `./install.sh` installs this mod together with multi-cc-switcher. For this mod alone (macOS):

```sh
./install.sh     # loader into Zen.app, script into your default Zen profile, self-check
./uninstall.sh   # undo all of it
```

Then restart Zen: open `about:support` and click **Clear startup cache…**.

`install.sh` copies the [fx-autoconfig](https://github.com/MrOtherGuy/fx-autoconfig) loader (pinned under `vendor/`, MPL-2.0) into `Zen.app`, and copies the loader's profile part and `tab-autofill.uc.js` into your profile. It also sets up the [self-check](#self-check). Run `install.sh` again after changing the script.

With your own fx-autoconfig setup, you can instead copy `tab-autofill.uc.js` into your profile's `chrome/JS/` folder and restart Zen.

`theme.json` and `preferences.json` describe the mod in Sine's format, but Sine cannot install it from this repository yet.

## Settings

These live in `about:config`.

| Preference | Default | Effect |
|---|---|---|
| `uc.tab-autofill.tab-accepts` | `true` | Tab accepts the inline completion |
| `uc.tab-autofill.favicon` | `true` | Show the favicon instead of the search glass |
| `uc.tab-autofill.favicon-after-accept` | `false` | Keep the glass until the completion is accepted |

## Testing

`test/run_test.py` starts your installed Zen headless with a throwaway profile, seeds some fake history, loads the script and checks the behaviors above. Your own profile is not touched. It needs only Python 3:

```sh
python3 test/run_test.py            # headless
python3 test/run_test.py --headful  # watch it in a window
```

Run it after a Zen update to check that the mod still works. The test uses `example.test` for Tab acceptance and ordinary result navigation. On Reddit it checks that the first Tab does what the same browser does after unloading the mod.

## Self-check

`install.sh` copies `tools/healthcheck.py` to `~/Library/Application Support/arc-like-cmdT/`, and a LaunchAgent starts it at login, every hour and when Zen.app changes. A start does nothing unless the installed Zen build differs from the last one checked, so while the build stays the same, the hourly start runs no test. For a new build, the self-check makes sure the loader is still in Zen.app, then runs the end-to-end test of this mod, and of each mod registered with it, through the real loader in a throwaway profile. It shows a notification only if something broke. The log is `~/Library/Logs/arc-like-cmdT.log`; `healthcheck.py --force` checks again now.

The tests run on a copy of Zen.app, never on Zen.app itself: while a Zen started from Zen.app runs, even a headless one, opening Zen from the Dock only brings that one forward. The copy, `Zen Healthcheck.app`, sits in a folder per Zen build under `~/Library/Application Support/arc-like-cmdT/app.noindex/`. It has a bundle id of its own (`local.arc-like-cmdT.zen-test`) and claims no web links or files, so macOS never takes it for your Zen or offers it as a browser. It keeps Zen.app's loader, has app updates turned off, and is signed ad hoc. As an APFS clone of Zen.app it takes a few MB, though `du` counts all 0.6 GB. A later build's check removes it once no process runs from it.

Another mod joins the self-check with a file in `~/Library/Application Support/arc-like-cmdT/checks.d/`: `{"name": ..., "script": ..., "test": ...}`, with its script's file name in the profile's `chrome/JS/` and the path of its `run_test.py`. That test takes `--zen <binary>`, the Zen to start (the copy's), and `--via-loader <the profile's chrome folder>`, from which it copies the loader's profile part and the mod into its throwaway profile.

## How it works

Pressing Right or End already accepts a completion in Zen: collapsing the selection makes the URL bar confirm the completed text as typed. On Tab, the script collapses the selection the same way, but only while an untouched completion is on screen and Zen's own check (`maybeEnterSiteSearch`, asked without acting) does not want the key for site search. For the icon, it watches which result the URL bar would open (`setResultForCurrentValue`) and overrides `#identity-icon` with a `page-icon:` URL. Disabling the mod in Sine undoes both.

## License

MIT. Written with an AI assistant (Claude).
