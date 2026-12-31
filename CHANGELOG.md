# Changelog

> **Legacy notice (2026-06-10):** entries below predate the rename to
> **MultiAgentsBrowser (`ma-browser`)** and intentionally keep their original
> `bb-browser` wording and upstream links (github.com/epiral/bb-browser) for
> historical accuracy. New entries use the new names.

## [0.14.6](https://github.com/zzhan111/multi-agents-browser/compare/v0.14.5...v0.14.6) (2026-12-31)


### Bug Fixes

* **launcher:** start the orange browser on fixed port 19901, never port 0 ([57d2714](https://github.com/zzhan111/multi-agents-browser/commit/57d271461b8dda14dac01e2d3158baad3582f933))

## [0.14.5](https://github.com/zzhan111/multi-agents-browser/compare/v0.14.4...v0.14.5) (2026-12-30)


### Features

* **cdp:** list saved browsers that are offline, with their next retry ([#65](https://github.com/zzhan111/multi-agents-browser/issues/65)) ([c345463](https://github.com/zzhan111/multi-agents-browser/commit/c3454638e5b249bc6ee16b291e4d38429735f53b))
* **cli,mcp:** one way to write a command, and one error for every mistake in it ([6466548](https://github.com/zzhan111/multi-agents-browser/commit/6466548e5ed8c8e3453cabcf24861dbbf2770a84))
* **discovery:** drive only browsers ma launched or was given unless BB_CDP_DISCOVERY=1 ([fc9adbc](https://github.com/zzhan111/multi-agents-browser/commit/fc9adbc3fc963b82f3ba55ee646a1eb3cf257aa3))
* **launcher:** log the browser's command line, how it ended and who ended it ([707b5e9](https://github.com/zzhan111/multi-agents-browser/commit/707b5e9f6fcc53fada0257d5b327917541524095))
* **windows:** stop the tray cleanly for a deploy, and deploy from omega over ssh ([35db797](https://github.com/zzhan111/multi-agents-browser/commit/35db797dc9aae5b3869aeba6fc8c3c1c9fe8c2f9))


### Bug Fixes

* **client:** fail at once with outcome_unknown when a response is cut off ([66c440f](https://github.com/zzhan111/multi-agents-browser/commit/66c440f935ce659b31892e29cc43034466e2a9d8))
* **errors:** quote every value in an action and refuse what bash would expand ([f55750d](https://github.com/zzhan111/multi-agents-browser/commit/f55750d16f77b4736141d0d47b1cc88f3994edb6))
* **install:** magpie runs the wrapper, agents read a read-only skill, deploys refuse local changes ([5e3a6fa](https://github.com/zzhan111/multi-agents-browser/commit/5e3a6fa6f7eb09143b4a656d8a4ea26e2ab93a6f))

## [0.14.4](https://github.com/zzhan111/multi-agents-browser/compare/v0.14.3...v0.14.4) (2026-12-30)


### Features

* **daemon,cli,mcp:** inherit phone viewport, add --allow-opener/--body-file, annotate cross-origin iframes and isolate hung tabs ([d03909d](https://github.com/zzhan111/multi-agents-browser/commit/d03909d283e1fa06fc80972266bfc71f48919b37))


### Bug Fixes

* **cli:** run all CLI tests, clean fetch file errors, and document snapshot cross-origin iframes ([9d0ae06](https://github.com/zzhan111/multi-agents-browser/commit/9d0ae062f33ac26649e952e29a0728d53c27309a))
* **shared,ci:** close stdin for PowerShell process discovery and Windows CI smoke ([4ad5e7f](https://github.com/zzhan111/multi-agents-browser/commit/4ad5e7fecda28b267791ab7148db8dc89668b903))
* **shared:** query Win32_Process via [wmisearcher] without cmdlet module scan ([d4dc3ec](https://github.com/zzhan111/multi-agents-browser/commit/d4dc3ec28ade9a8ffa87a6cd57b2e7992dfef3de))
* **windows,bin:** add ma-browser.ps1, follow bin/ma-browser symlinks and use MonitorFromWindow rcWork ([f49ce9f](https://github.com/zzhan111/multi-agents-browser/commit/f49ce9fd4a97458837fed82eb6397d2c894ef442))
* **windows,ci:** warm PS 5.1 module cache and raise cold-start helper timeout ([a40c7b6](https://github.com/zzhan111/multi-agents-browser/commit/a40c7b63f37947667dbec336366e89e758b01477))
* **windows:** bypass PowerShell 5.1 native arg quoting via ProcessStartInfo in ma-browser.ps1 ([8e87d21](https://github.com/zzhan111/multi-agents-browser/commit/8e87d21d5e7cb76886968efe113de6d84a78b654))
* **windows:** isolate PowerShell 5.1 PSModulePath from inherited pwsh env ([5b0b8e3](https://github.com/zzhan111/multi-agents-browser/commit/5b0b8e35c3ca2a335b79b951b447d817f465b363))
* **windows:** pass -InputFormat None to powershell.exe stealth worker to avoid stdin deadlock ([fa0d64e](https://github.com/zzhan111/multi-agents-browser/commit/fa0d64ea46c9e8ce11fcabe9c0c9515acff6550d))
* **windows:** wrap spaced args in ma-browser.ps1 and handle CRLF in stealth test ([110ea36](https://github.com/zzhan111/multi-agents-browser/commit/110ea36e1e5243f56e75a0b8a6e6e52704ce009c))

## [0.14.3](https://github.com/zzhan111/multi-agents-browser/compare/v0.14.2...v0.14.3) (2026-12-28)


### Features

* **cli:** viewport command, and --group, --front and --viewport for new tabs ([db6c8ec](https://github.com/zzhan111/multi-agents-browser/commit/db6c8ecc4c61a73cd3ef299bcffb65bf82798c43))
* **daemon:** phone viewports, background work and tab groups ([ad8037b](https://github.com/zzhan111/multi-agents-browser/commit/ad8037b278f52411c670c101de06382d88e5631e))
* **mcp:** browser_viewport, and group, front and viewport for new tabs ([e50b9d8](https://github.com/zzhan111/multi-agents-browser/commit/e50b9d893a928285b945103660d8809d5228be2f))
* **windows:** add a ma-browser launcher for Git Bash ([8a9b43f](https://github.com/zzhan111/multi-agents-browser/commit/8a9b43ff784f3b61969e70a948b4f60dd48a374d))


### Bug Fixes

* **cli:** exit non-zero when a command fails with --json ([f8f3284](https://github.com/zzhan111/multi-agents-browser/commit/f8f328493c293439cd093e5d10c95ce86c6b8e24))
* **cli:** print short tab IDs in open, tab new and trace ([45021ed](https://github.com/zzhan111/multi-agents-browser/commit/45021ed4c62ec69dbbf204943b991edc4f1f2a81))
* **daemon:** name the selector of a covered click target ([d818a48](https://github.com/zzhan111/multi-agents-browser/commit/d818a48f8afb94aafbd5398c29e34e8ba514bd50))
* **daemon:** never load the tab-group extension into an attached browser ([09b97e1](https://github.com/zzhan111/multi-agents-browser/commit/09b97e1f55c838caf165d8f47b04f9e293de4ad9))
* **daemon:** report the default browser as managed only when it is ma-browser's own ([4426d8d](https://github.com/zzhan111/multi-agents-browser/commit/4426d8dfe47110f0d6a4f824785c966ed0c0720d))
* **daemon:** start the browser once the graphical session is up ([a11dccb](https://github.com/zzhan111/multi-agents-browser/commit/a11dccb07eb08de68d0e425b905e98bf15d7999e))
* **shared:** strip a trailing backslash from profile paths ([08961a0](https://github.com/zzhan111/multi-agents-browser/commit/08961a0347a5fda0a04f538ba780f42ea39fa96e))
* **windows:** show the managed window without activating it ([78a6b7b](https://github.com/zzhan111/multi-agents-browser/commit/78a6b7b1704fe44976c2893dcff96727d076d6e1))

## [0.14.2](https://github.com/zzhan111/multi-agents-browser/compare/v0.14.1...v0.14.2) (2026-12-23)


### Features

* **daemon:** orange login browser and disposable isolated instances; off-screen screenshot hint ([d6a2076](https://github.com/zzhan111/multi-agents-browser/commit/d6a2076af2adfad30dd7d7088d1ae3a7db8773b8))
* **daemon:** report degraded health to the tray and reconnect without restarting the browser ([fbc1320](https://github.com/zzhan111/multi-agents-browser/commit/fbc1320cb17791f7c1a6fc40bf5bf74ba9fdc7f8))
* **remote:** drive another machine's daemon over an on-demand SSH channel; move files both ways ([559367c](https://github.com/zzhan111/multi-agents-browser/commit/559367cf0e547e11dd6aeb19f543f416224ed54d))
* **tray:** back off and stop on crash loops, show degraded state, log to tray.log ([532bc64](https://github.com/zzhan111/multi-agents-browser/commit/532bc64a5aeb33351eab1c4c05f78bd423f51bcb))


### Bug Fixes

* **daemon:** a hung renderer stops holding up its tab, without failing busy pages ([179e7f5](https://github.com/zzhan111/multi-agents-browser/commit/179e7f52f0f7e57c25dfcf1b4e6f00d244a8210c))
* **daemon:** after re-attach, a ref resolves to its own node, never by XPath (items 7, 20) ([28e8c06](https://github.com/zzhan111/multi-agents-browser/commit/28e8c0686337b991c29b6d5ad63fcd96ce5fe7ae))
* **daemon:** batch 3 startup and logs: own node, systemd unit, deploy lag, crash and timeout logs, one-language hints ([096efbe](https://github.com/zzhan111/multi-agents-browser/commit/096efbe91eb1bb6910371ca283384e40a62231ee))
* **daemon:** batch-2 error codes for tab_crashed and lease release; CI runs every e2e check ([ac5c9df](https://github.com/zzhan111/multi-agents-browser/commit/ac5c9df21c3d9476fe9e6497ed4ac1b466fae4fd))
* **daemon:** cancel timed-out commands, never resend side effects, real wait and open (batch 2) ([6765320](https://github.com/zzhan111/multi-agents-browser/commit/67653206b53d9ead2a88d1ed9e8e33eca3d1d7de))
* **daemon:** closeTarget returns once the browser stops listing the tab ([1ca7a15](https://github.com/zzhan111/multi-agents-browser/commit/1ca7a151c5468e2ceed371b3c337962986cbd2a0))
* **daemon:** every error keeps its hint out of the error text; site and fetch messages in Chinese ([4a7ec1e](https://github.com/zzhan111/multi-agents-browser/commit/4a7ec1e9ecfeb525ca4ef9a8af704fab1d41cf77))
* **daemon:** isolated-browser errors follow main's wording rule (no advice in error) ([7e623d3](https://github.com/zzhan111/multi-agents-browser/commit/7e623d3c01fd24fae22a89b886b778c89879b65b))
* **daemon:** isolated-instance sweep touches only its own home's dead leftovers ([1e0b6fe](https://github.com/zzhan111/multi-agents-browser/commit/1e0b6fe4dcab16eb61e6de4e09ce2d507c8a790c))
* **daemon:** leases, sessions, detach/crash and CI gates (batch 2, items 17-20, 22) ([5b0f4d5](https://github.com/zzhan111/multi-agents-browser/commit/5b0f4d59ec7ae759e4dda0eac366947e8429c552))
* **daemon:** mode status reports a stalled browser, reconnect hands back attached browsers ([4074431](https://github.com/zzhan111/multi-agents-browser/commit/40744312475e093e891f411136d23b5e1932f627))
* **daemon:** only suggest closing a tab the caller's session opened or claimed ([3dc8619](https://github.com/zzhan111/multi-agents-browser/commit/3dc8619458093d16e77da1bf59f22e80e2121981))
* **daemon:** open and refresh do not report success when the new page stopped answering ([1eb56f9](https://github.com/zzhan111/multi-agents-browser/commit/1eb56f95cd99c4fc5f6e41079f9d05005a9c1e76))
* **daemon:** open and refresh recover a crashed or hung tab within seconds ([42c5f79](https://github.com/zzhan111/multi-agents-browser/commit/42c5f798e43261782f6374b355b15f3a017a1c62))
* **daemon:** orange tier attaches only named endpoints; isolated commands refuse read-only sessions and carry hints ([9cadf0c](https://github.com/zzhan111/multi-agents-browser/commit/9cadf0c6af424d74f997250cf38cd251cb4a5be4))
* **daemon:** refresh recovers an unmarked hung tab; open marks a tab it could not reach; screenshot_timeout says how to recover by tab owner ([9df0288](https://github.com/zzhan111/multi-agents-browser/commit/9df02883df4b3c60797de940981dc82f0ff3b646))
* **daemon:** target the right element and tab, leave the user's dialogs alone (batch 2, items 7-11) ([4d8e937](https://github.com/zzhan111/multi-agents-browser/commit/4d8e9375cf720c2ec08d151eeccebad3716f1e43))
* **install:** omega-tiers uses magpie's own commands and adds ma-browser-win ([fa212d7](https://github.com/zzhan111/multi-agents-browser/commit/fa212d7b3b81d1aa97accad0e41646e83ea9f0ee))
* one wording rule for every error, checked by a source scan; unit file mode fixed ([820372b](https://github.com/zzhan111/multi-agents-browser/commit/820372b4d75dc9d009f94c887b6cee345d577306))
* **output:** address batch 2 review of items 13, 14, 16, 21 ([33e17bc](https://github.com/zzhan111/multi-agents-browser/commit/33e17bc2da763f7ac45a8920502aa9dd858fff26))
* **output:** compact MCP snapshots, error/hint/action on every error, honest MCP tools (batch 2) ([8e15ba7](https://github.com/zzhan111/multi-agents-browser/commit/8e15ba7072fe2b3ac6e7129385a44c554294bf0a))
* **press:** each key-name correction said once; control characters are no key names ([a14913e](https://github.com/zzhan111/multi-agents-browser/commit/a14913e37e9ba1653bdd5396d5faa1a309d18642))
* **press:** modifier keys carry their own state; key-name errors give one full correction ([7c94849](https://github.com/zzhan111/multi-agents-browser/commit/7c94849b4ecf259483e73571310a06738452f925))
* **press:** press keys like a real keyboard ([307093f](https://github.com/zzhan111/multi-agents-browser/commit/307093f4ae5bb8409ccae2d2530bb600fa9bb103))
* **press:** say each key-name correction once; actions paste into a shell as is ([921ac52](https://github.com/zzhan111/multi-agents-browser/commit/921ac52d9516d1999b2d05636b00736dd55ed607))
* **remote:** check --remote and MA_BROWSER_REMOTE exactly as given; escape MCP option errors ([cee975a](https://github.com/zzhan111/multi-agents-browser/commit/cee975aa631857cf26c73bf863d5bac7ea2d2402))
* **remote:** clear a frozen SSH master before the CLI exits; validate remote add; scan RemoteError hints ([ba8d7ff](https://github.com/zzhan111/multi-agents-browser/commit/ba8d7ff3ed5bfdb801462bef06223454ab9842a7))
* **remote:** never rewrite a malformed remotes.json; keep user values out of hints; check --remote names while parsing ([606afd4](https://github.com/zzhan111/multi-agents-browser/commit/606afd4ae8693afb800b0c38d138cafbccfdd55b))
* **remote:** one rule set for writing and reading remotes; strict remote add arguments ([eabd8d4](https://github.com/zzhan111/multi-agents-browser/commit/eabd8d4adb34a161309f9a10c366f0f278df3c5f))
* **remote:** one SSH channel per command; reject bad --remote; keep the --mcp wrapper alive ([44d46c5](https://github.com/zzhan111/multi-agents-browser/commit/44d46c51af201c2c0b5b75963807c51057ee196f))
* **remote:** recover from a hung or dead SSH connection; report a closed WIN port as no daemon ([72854db](https://github.com/zzhan111/multi-agents-browser/commit/72854dbdcbb2cb578e943a7f1cba5e9776780560))
* **remote:** validate every remote add input; read remotes by own, valid names only ([63ed2d3](https://github.com/zzhan111/multi-agents-browser/commit/63ed2d33a427b0c9ed26fd8219e6cb53eaf1f9bb))
* **remote:** word remote and download usage errors to main's error rule; build on d036d70 ([410329c](https://github.com/zzhan111/multi-agents-browser/commit/410329c99f521d26d35af61f1d1c4fb7afdfb7f9))
* review round 3: advice out of every error, scan follows indirect text, installer PATH and dir modes ([d036d70](https://github.com/zzhan111/multi-agents-browser/commit/d036d702e9ba8a6c4253a6d56c5223f324672ddf))
* **security:** stop web pages from taking over the daemon (batch 1) ([99c3f98](https://github.com/zzhan111/multi-agents-browser/commit/99c3f989a933d05b3cd488ce7f04d7fd5901c4e2))
* **shared:** a quote or escape never makes a variable name or a known program ([36379bc](https://github.com/zzhan111/multi-agents-browser/commit/36379bc9d219bdd88f83bda41839accbaf3ba08a))
* **shared:** an action is one command that pastes into a shell as is ([b956351](https://github.com/zzhan111/multi-agents-browser/commit/b9563512645d8ad43d1d646fdc3020c4c3c2cb8a))
* **shared:** declare readyState and waitedMs on ResponseData, not TabInfo ([8c2bd6d](https://github.com/zzhan111/multi-agents-browser/commit/8c2bd6dee7fcdbc328916f0463b0b9db8d4131c2))
* **shared:** seed Local State on new Chrome profiles so Chrome 153+ never tries a blank-password logon on Windows ([f7e97d9](https://github.com/zzhan111/multi-agents-browser/commit/f7e97d9561c1e3bf72fc2b1ac1ba862ffc1b3f60))
* **shared:** the action check follows shell escapes and counts non-ASCII per command ([16795d8](https://github.com/zzhan111/multi-agents-browser/commit/16795d8e59ef3d043a998b015df2a0232817746c))
* **skill:** item 14 review: snapshot -s is a keyword filter, upload honours --jq, no interception claim ([25f7255](https://github.com/zzhan111/multi-agents-browser/commit/25f725508f7eea7e246eabd42ce0371bf7e5b7a5))
* **tabs:** refuse unknown MCP arguments and tab select/close without a tab on others' tabs ([995173f](https://github.com/zzhan111/multi-agents-browser/commit/995173fa699e4f13045a70c81328f04e5cc634d2))
* **test:** run the error-text scan and the log mode check correctly on Windows ([db06356](https://github.com/zzhan111/multi-agents-browser/commit/db063564283ebe0a943646492ef7cb4463ab9fd0))
* **test:** the quote() source test also reads a CRLF checkout ([f511570](https://github.com/zzhan111/multi-agents-browser/commit/f5115706c4f45e9785041f97690dce9472cf14cc))
* **tray:** PS 5.1-safe quotes, JSON-proof log masking, cross-session tray check ([e673aa9](https://github.com/zzhan111/multi-agents-browser/commit/e673aa9b5581fbbe94c8fc45b5d543fcf0fd954b))
* **windows:** cleanup removes TOML subtables and checks scripts; e2e is stricter ([b02f676](https://github.com/zzhan111/multi-agents-browser/commit/b02f6764cd6444f01b382ccb260b8a679940250a))
* **windows:** keep .ps1 LF on Windows checkouts and ship bin/ma-browser.cmd ([485dd46](https://github.com/zzhan111/multi-agents-browser/commit/485dd46a4f7ad119c200dbc7a0194c2b79745d22))

## [0.14.1](https://github.com/zzhan111/multi-agents-browser/compare/v0.14.0...v0.14.1) (2026-12-11)

Tray, multi-browser and news-generator line on top of the v0.14.0 slim core.

### ⚠ BREAKING CHANGES

* **site:** `site list --json` / `site search --json`, the MCP `site_list` / `site_search` tools and the daemon `site_list` / `site_search` commands now return an object instead of a bare array: `{adapters, total, cacheAge, status, sources, diagnostics, truncated, hint, action}`. Migrate `jq '.[]'` to `jq '.adapters[]'`. `GET /api/sites` keeps its fields and only adds the new ones. ([#44](https://github.com/zzhan111/multi-agents-browser/issues/44), [#45](https://github.com/zzhan111/multi-agents-browser/issues/45))

### Features

* **cdp:** discover and attach existing Chrome CDP endpoints (`cdp list` / `cdp attach` / `cdp detach`, MCP `browser_cdp_*`), and drive several browsers in parallel via `BrowserPool` and `--browser` ([#42](https://github.com/zzhan111/multi-agents-browser/issues/42)) ([#43](https://github.com/zzhan111/multi-agents-browser/issues/43)) ([c0ea16b](https://github.com/zzhan111/multi-agents-browser/commit/c0ea16b2e74a347bc810ef37e0ef91574bb284f0))
* **cli:** `upload <ref|selector> <file...>` and MCP `browser_upload`: set local files on `<input type=file>` via CDP `DOM.setFileInputFiles`, with input/change events, accept/multiple/path validation, and `[file ...]` markers in snapshots ([#32](https://github.com/zzhan111/multi-agents-browser/issues/32), [#40](https://github.com/zzhan111/multi-agents-browser/issues/40)) ([eb9c3d8](https://github.com/zzhan111/multi-agents-browser/commit/eb9c3d8e27c3000df768d1085ae2ce28493200e1))
* **cli:** wire news generator into `site generate` / `site heal` ([#23](https://github.com/zzhan111/multi-agents-browser/issues/23)) ([c256dcb](https://github.com/zzhan111/multi-agents-browser/commit/c256dcb66b0162dc30c6ce441f565f67cc3d63f4))
* **daemon:** per-action command timeout budgets, timeout stage classification (`cdp_connect` / `queue` / `cdp` / `dispatch`), and half-dead health reporting in `/status` ([#30](https://github.com/zzhan111/multi-agents-browser/issues/30), [#40](https://github.com/zzhan111/multi-agents-browser/issues/40)) ([eb9c3d8](https://github.com/zzhan111/multi-agents-browser/commit/eb9c3d8e27c3000df768d1085ae2ce28493200e1))
* **daemon:** auto-heal generated news packages on site_run failure ([#26](https://github.com/zzhan111/multi-agents-browser/issues/26)) ([2f89718](https://github.com/zzhan111/multi-agents-browser/commit/2f89718b0c38b0dd2762f2729daa4ff612dbb28f))
* **news:** browser login state for generate/heal and daemon auto-heal ([#28](https://github.com/zzhan111/multi-agents-browser/issues/28)) ([6b74fef](https://github.com/zzhan111/multi-agents-browser/commit/6b74fef5071ba8426c0bdca41bf1d717a87c66bf))
* **shared:** zero-token news-site package generator (generate → run → heal on domain move) ([#20](https://github.com/zzhan111/multi-agents-browser/issues/20)) ([8a7b2c0](https://github.com/zzhan111/multi-agents-browser/commit/8a7b2c0d7feabaaf90d1f7c8d39b482ca129978d))
* **tray:** add hidden tray mode, Ctrl+Alt+Shift+M restore hotkey, and autostart toggle ([#50](https://github.com/zzhan111/multi-agents-browser/issues/50)) ([600e8de](https://github.com/zzhan111/multi-agents-browser/commit/600e8dee2ec973bbd9107fa881713a752db3bd21))
* **tray:** support multi-browser window control and per-instance mode ([#48](https://github.com/zzhan111/multi-agents-browser/issues/48)) ([5db5376](https://github.com/zzhan111/multi-agents-browser/commit/5db5376f5bc1a26aa2e523c92b803339bed27917))
* **tray:** switch headless mode without restarting Chrome or daemon ([#47](https://github.com/zzhan111/multi-agents-browser/issues/47)) ([c0b1472](https://github.com/zzhan111/multi-agents-browser/commit/c0b1472d4086f40b1dd128d6b94b5a2635996a2e))
* **windows:** tray left-click confirmation to bring the managed browser to the foreground or switch headless → headed ([#31](https://github.com/zzhan111/multi-agents-browser/issues/31), [#40](https://github.com/zzhan111/multi-agents-browser/issues/40)) ([eb9c3d8](https://github.com/zzhan111/multi-agents-browser/commit/eb9c3d8e27c3000df768d1085ae2ce28493200e1))
* **windows:** add tray and agent browser mode controls ([#25](https://github.com/zzhan111/multi-agents-browser/issues/25)) ([4fa2f1a](https://github.com/zzhan111/multi-agents-browser/commit/4fa2f1a1d20aa8f28c34f3b6eed609b6b964fafe))


### Bug Fixes

* **daemon:** an offline browser saved in `attached-browsers.json` no longer crashes the daemon at startup; it is retried in the background until it returns or is detached, `cdp detach` can forget it while offline, and fatal errors are written to `daemon.log` ([#51](https://github.com/zzhan111/multi-agents-browser/issues/51), [#52](https://github.com/zzhan111/multi-agents-browser/issues/52)) ([5db5376](https://github.com/zzhan111/multi-agents-browser/commit/5db5376f5bc1a26aa2e523c92b803339bed27917))
* **daemon:** log startup failures and stop daemon tests flaking on ports ([#46](https://github.com/zzhan111/multi-agents-browser/issues/46)) ([000aa09](https://github.com/zzhan111/multi-agents-browser/commit/000aa09af9fca2158e4b2336ffcf62f3b538ccf0))
* **mcp:** errors keep `hint` / `action`; the no-daemon fallback honours `domain` and never reads local directories for a remote or connect-only daemon; a pre-#44 daemon is reported as a version mismatch; instructions no longer list community platforms as "Available" ([#45](https://github.com/zzhan111/multi-agents-browser/issues/45))
* **site:** discovery reports why it is empty — `not_installed`, `empty`, `degraded` (with errno diagnostics) or `no_match` — instead of a silent `[]`; `site info` / `site run` misses point to `ma-browser site update` when nothing is installed, and explicit discovery rescans so a library installed from another terminal shows up immediately ([#45](https://github.com/zzhan111/multi-agents-browser/issues/45)) ([b3a8826](https://github.com/zzhan111/multi-agents-browser/commit/b3a8826463c94d2c0bc5f9530a3255b9f6b8ccfb)), closes [#44](https://github.com/zzhan111/multi-agents-browser/issues/44)
* **tray:** keep the managed browser as the default ([#49](https://github.com/zzhan111/multi-agents-browser/issues/49)) ([d39bf63](https://github.com/zzhan111/multi-agents-browser/commit/d39bf631bb843b711fd1c64f9afbfc8400692bfe))

## [0.14.0](https://github.com/zzhan111/multi-agents-browser/compare/v0.13.0...v0.14.0) (2026-10-27)

Slim core line, rebuilt from v0.12.0. The v0.13.0 features (site_freeze,
adapter cache/health, dynamic MCP tools, vault, remote access) are not
included; they remain in the v0.13.0 tag.

### Removed

- web control panel, Windows tray app, Pinix Hub provider, OpenClaw backend
- background `git pull` after every `site` command and the npm version check

### Features

- **cli:** `tab claim [--id] [--shared] [--intent]` / `tab release` for exclusive tabs
- **cli:** `snapshot --highlight` draws the numbered ref boxes on request (MCP: `highlight: true`)
- **daemon:** idle sessions expire after `BB_SESSION_IDLE_HOURS` (default 24) and release their leases
- **scripts:** `e2e.mjs` (core agent contract in an isolated browser) and `bench.mjs`

### Performance

- **snapshot:** no overlay by default; a 400-row page went from 15.6s to 2.0s, same output
- **click:** focus emulation on attach; background-tab clicks went from ~10s to <1s
- **daemon:** cap Chrome's per-tab network body buffer (10MB/tab, 5MB/response): -155MB Chromium PSS with six API-heavy tabs
- **daemon:** stop enabling the unused Accessibility domain on every tab

### Bug Fixes

- **cli:** send `BB_SESSION_ID`/`BB_SESSION_LABEL`/`BB_SESSION_SCOPE`, so CLI agents get their own current tab
- **click:** one click fires the handler once (was mouse click plus `element.click()`)
- **tabs:** hex short IDs are no longer parseInt-ed, and unknown IDs error instead of falling back to a list index
- **site:** one adapter catalog/runner shared by CLI, MCP and daemon; `site run` goes through the daemon's sessions and leases

## [0.13.0](https://github.com/zzhan111/multi-agents-browser/compare/v0.12.1...v0.13.0) (2026-09-10)

### Features

- **daemon/adapter-freeze (M0):** pure `NetworkRequestInfo` → draft adapter JS generator with F2 ranking + F4 strip checklist (no Cookie literals)
- **daemon/site_freeze (M1):** `site_freeze` protocol + dispatch + CLI/MCP; private drafts only; `isEvalLike` gate
- **daemon/adapter-cache (M2):** local TTL cache for readOnly `site_run` (atomic writes, `--fresh`, invalidate; no tokens in cache files)
- **daemon/adapter-health (M3):** health states unknown/healthy/degraded/broken on `site_run`; visible in `site_info`/`site_list`/API; invalidate on broken
- **mcp/dynamic-tools (M4 spike A):** optional `BB_MCP_DYNAMIC_TOOLS` (default off), ≤8 dynamic tools forwarding to `site_run`, reaper + `list_changed`; docs in `docs/spike-dynamic-tools-v0.13.md`

### Features

- **web/ExportDialog**: 选择器模式可选 Auto / CSS / XPath，默认 Auto 保留 bb-browser ref 优先级；CSS 模式生成可脱离 bb-browser 运行的脚本，XPath 模式跨 DOM 变化更稳定
- **web/ExportDialog**: 智能等待开关 — 在每个 click/fill/select/check 前插入 `page.waitForSelector` / `locator.waitFor()` / Selenium `WebDriverWait`，默认开启
- **daemon/trace-inject**: 监听 `popstate` / `hashchange`，捕获 SPA 内导航
- **daemon/cdp-connection**: `Page.frameNavigated` 主框架事件转为 `navigation` 类型 trace 事件，并按 URL 去重
- **daemon/tab-state**: trace 缓冲区容量可通过 `BB_TRACE_CAPACITY` 环境变量配置（默认 1000，最小 100）；缓冲首次写满时打印一次性 warning

### Bug Fixes

- **web/ExportDialog**: 字符串转义改用 `JSON.stringify`，正确处理换行、制表符、Unicode、双引号
- **web/ExportDialog**: 首条 `navigation` 事件若与 `activeTab.url` 一致则跳过，避免双重 `page.goto`

- **web/ExportDialog**: 导出使用 cssSelector 回退选择器（ref 不存在时），添加 page.goto() 导航步骤，支持 select/check/scroll 事件类型，转义字符串中的单引号 (361b9c9)
- **daemon/trace-inject**: frameset 页面事件捕获 — 设置 recording 标志先于脚本注入，添加 frame load 监听器，脚本支持重入 (03c0cbf)
- **web/TraceStudio**: 使用 Web Worker 定时器轮询（Chrome 对隐藏标签 setInterval 限流 ≥60s），仅在 recording false→true 时重置 cursor 防止事件重复 (c5651de)
- **web/store**: ADD_TRACE_EVENT 按 seq 去重，SET_TRACE_EVENTS 同步 realTimeStats (c5651de)
- **web/TraceTimeline**: 使用 event.seq 作为 React key 替代 index，稳定 DOM diff (c5651de)
- **daemon/click**: element.click() 回退，修复 React 合成事件下 browser_click 不可靠 ([#3](https://github.com/epiral/bb-browser/pull/3))
- **daemon/trace-inject**: scroll 阈值 50→200px，减少滚动事件过度采集 ([#3](https://github.com/epiral/bb-browser/pull/3))
- **web/TraceStudio**: 轮询新增 tabId 参数并重置 cursor，修复录制中事件不展示 ([#3](https://github.com/epiral/bb-browser/pull/3))
- **web/TabPanel**: 过滤 chrome://errorpage 等无效 tab ([#3](https://github.com/epiral/bb-browser/pull/3))
- **web/vite**: 端口 3000→3004 + strictPort，防止端口漂移 ([#3](https://github.com/epiral/bb-browser/pull/3))
- **cli/cdp-discovery**: 添加 360ChromeX 浏览器路径探测，使用本机 profile 而非新建空白 profile ([#3](https://github.com/epiral/bb-browser/pull/3))

## [0.11.6](https://github.com/epiral/bb-browser/compare/bb-browser-v0.11.5...bb-browser-v0.11.6) (2026-05-11)


### Features

* **daemon:** screenshot saves to clip data and returns pinix:// URI ([ba86f0c](https://github.com/epiral/bb-browser/commit/ba86f0c38cdae4f87bfa30b37676ea1435e5b66c))
* **provider:** handle DataCommand for clip data protocol ([0ddcca6](https://github.com/epiral/bb-browser/commit/0ddcca6b6679f17b1c5d28a128768db6d15a1f88))

## [0.11.5](https://github.com/epiral/bb-browser/compare/bb-browser-v0.11.4...bb-browser-v0.11.5) (2026-05-07)


### Bug Fixes

* **snapshot:** clean up stale highlight overlays before each snapshot and screenshot ([1938ce4](https://github.com/epiral/bb-browser/commit/1938ce46b18aa76dc8ac1a853380f105b7c65603)), closes [#173](https://github.com/epiral/bb-browser/issues/173)

## [0.11.4](https://github.com/epiral/bb-browser/compare/bb-browser-v0.11.3...bb-browser-v0.11.4) (2026-05-07)


### Bug Fixes

* **cli:** daemon self-healing on CDP disconnect + cookie persistence ([#207](https://github.com/epiral/bb-browser/issues/207)) ([c0b4ff1](https://github.com/epiral/bb-browser/commit/c0b4ff16916f3b05f65f2113c24320afef6d3817))
* **provider:** preserve large integer precision in decodeInput ([561c002](https://github.com/epiral/bb-browser/commit/561c00261981546d2e662329eb1343d072f80ea5))

## [0.11.3](https://github.com/epiral/bb-browser/compare/bb-browser-v0.11.2...bb-browser-v0.11.3) (2026-04-09)


### Features

* unified command registry for CLI/MCP/Edge Clip ([#171](https://github.com/epiral/bb-browser/issues/171)) ([fd0d795](https://github.com/epiral/bb-browser/commit/fd0d7956e2d4cc58a659ff8f1534167e6f81f05f))
* warn when local adapter overrides community version ([#178](https://github.com/epiral/bb-browser/issues/178)) ([#179](https://github.com/epiral/bb-browser/issues/179)) ([3a24359](https://github.com/epiral/bb-browser/commit/3a24359ac676ea2e0f1b28592c8a91a70593b9a1))


### Bug Fixes

* preserve structured error from site CLI in provider ([#187](https://github.com/epiral/bb-browser/issues/187)) ([0da5e48](https://github.com/epiral/bb-browser/commit/0da5e48a753c89404904010886eb7761e43d89ee))

## [0.11.2](https://github.com/epiral/bb-browser/compare/bb-browser-v0.11.1...bb-browser-v0.11.2) (2026-04-03)


### Bug Fixes

* CDP 503 returns diagnostics immediately instead of 30s timeout ([#157](https://github.com/epiral/bb-browser/issues/157)) ([67efdd3](https://github.com/epiral/bb-browser/commit/67efdd38fd70a872b67388e52a7df9d70422fe8f))
* remove extension packaging from publish workflow ([#155](https://github.com/epiral/bb-browser/issues/155)) ([1931c55](https://github.com/epiral/bb-browser/commit/1931c5584160b8798281cd797718dcc4feb119bd))

## [0.11.1](https://github.com/epiral/bb-browser/compare/bb-browser-v0.11.0...bb-browser-v0.11.1) (2026-04-03)


### ⚠ BREAKING CHANGES

* Chrome Extension is removed. Users who relied on the extension-based flow should use the daemon-direct mode instead.

### Features

* add bb-browser-sites skill for OpenClaw ([facd29d](https://github.com/epiral/bb-browser/commit/facd29d2d47e6c4284241b0f9e97f3e1b56aece8))
* add fetch and recipe commands ([5668470](https://github.com/epiral/bb-browser/commit/56684707dae055cadbfa59742ac443296460acb4))
* add history, site recommend, site info, --jq, and Agent UX guide ([fdb8288](https://github.com/epiral/bb-browser/commit/fdb8288ce2baf6d3579c746252e042e468540cdd))
* add MCP instructions + bb-browser guide command ([f0869aa](https://github.com/epiral/bb-browser/commit/f0869aabef86623908be371e9e94dc9ce4dfb078))
* add pinix.json (Edge Clip manifest) ([54e02b0](https://github.com/epiral/bb-browser/commit/54e02b02652b68fd77d7635c60a9ab5230077692))
* Agent UX guide system + history, site recommend/info, --jq ([c1c9bc4](https://github.com/epiral/bb-browser/commit/c1c9bc42a8c12e3d33e49cd15545409881ee6fd2))
* auto-launch Chrome in bb-browserd + clip.json ([#123](https://github.com/epiral/bb-browser/issues/123)) ([1fe733b](https://github.com/epiral/bb-browser/commit/1fe733b4168dcc9f7a629b9b6a8e05a30cd5411a))
* bb-browserd — Pinix capability adapter ([3af2b4c](https://github.com/epiral/bb-browser/commit/3af2b4c8562292edf5807315075b42e520063449))
* bb-browserd CDP direct connection (replaces daemon HTTP) ([2ce47c5](https://github.com/epiral/bb-browser/commit/2ce47c55cec12a5e9a57faebf604643f75ac5cac))
* bb-browserd migrate from WebSocket to Connect-RPC ProviderStream ([e730b0e](https://github.com/epiral/bb-browser/commit/e730b0ef554f7664e4d25f0e0e5b845dd6c35b50))
* **cli,mcp:** add setup hints when extension/daemon not connected ([1f15f3e](https://github.com/epiral/bb-browser/commit/1f15f3e43389759b06e0cb10a905a5a38ba1120f))
* **cli:** add --mcp flag to start MCP server ([cb28e81](https://github.com/epiral/bb-browser/commit/cb28e815aa0047dee10c4129ab1a7018bd2d77a7))
* **cli:** add CDP monitor background process for persistent monitoring (Phase 1, [#77](https://github.com/epiral/bb-browser/issues/77)) ([94c94b7](https://github.com/epiral/bb-browser/commit/94c94b7c4ebe4b7b20c5088459024debb60576b2))
* **cli:** add CDP monitor for persistent monitoring ([aa3010f](https://github.com/epiral/bb-browser/commit/aa3010f015ee4e4910373879d8a2a2af15dbc5e6))
* **cli:** add star command and hint in site update ([00ed75f](https://github.com/epiral/bb-browser/commit/00ed75fd67f273686f9c558c5f8fdf76f1b6f260))
* **cli:** auto-check for CLI updates on site update, bump to 0.7.0 ([0551493](https://github.com/epiral/bb-browser/commit/0551493aa0a1e556ce0a3c8e61f7ae0224062706))
* **cli:** categorize --help output, promote site system ([#14](https://github.com/epiral/bb-browser/issues/14)) ([bed7fbd](https://github.com/epiral/bb-browser/commit/bed7fbd9872c5917186dca5394ebc1efbee38031)), closes [#13](https://github.com/epiral/bb-browser/issues/13)
* **cli:** support cdpUrl and cdpHost from OpenClaw ([#70](https://github.com/epiral/bb-browser/issues/70)) ([2086436](https://github.com/epiral/bb-browser/commit/208643638e9b26f80ec591884aca1483c1d3f08e))
* **daemon:** add --host flag to configure listen address ([3a69040](https://github.com/epiral/bb-browser/commit/3a69040bf717961768295aad38dee971d2fca424))
* **guide:** add bb-browser site adapter as gh CLI alternative ([bd9e896](https://github.com/epiral/bb-browser/commit/bd9e89619cb63e9e4ca69c736d36d97a882eecfa))
* **mcp:** add MCP server for AI agent integration ([537e553](https://github.com/epiral/bb-browser/commit/537e5536f951ff229850216a487b38366ab16748))
* **mcp:** add session tab cleanup tool ([#91](https://github.com/epiral/bb-browser/issues/91)) ([cfa1b0f](https://github.com/epiral/bb-browser/commit/cfa1b0fd8bdf5e02cc12e7954e800b821c6e98db))
* **mcp:** add site adapter tools ([22d38c1](https://github.com/epiral/bb-browser/commit/22d38c136837cf5fbaddc788f134279c2f2001c3))
* **mcp:** add site adapter tools ([7804f06](https://github.com/epiral/bb-browser/commit/7804f062269cf0cd7d05c34cb60c5b488c794814))
* **mcp:** auto-start daemon when not running ([fa33c5a](https://github.com/epiral/bb-browser/commit/fa33c5af2ab7698dc3d8a71beba46871d58bcb3a))
* network requests --with-body captures full request/response data ([a2e1f29](https://github.com/epiral/bb-browser/commit/a2e1f29daa0a5c3195b626ef21b67528bb61467c))
* open 命令支持 --tab 参数，解决并发打开页面冲突 ([9582e10](https://github.com/epiral/bb-browser/commit/9582e1034ad6321fe9c43bd096c5041eb30666dc))
* remove Chrome Extension package ([7936566](https://github.com/epiral/bb-browser/commit/7936566ec511de7ff7ee3fe8ff2b8fa0597964ba))
* set managed Chrome profile name to "bb-browser" ([7e5c227](https://github.com/epiral/bb-browser/commit/7e5c2275c4b91197d6e25909275817a498f6e1e8))
* **site:** add --openclaw mode to run adapters via OpenClaw CDP browser ([701fa7b](https://github.com/epiral/bb-browser/commit/701fa7bc7ea3ff7c28460424ec4a566450c8e366)), closes [#28](https://github.com/epiral/bb-browser/issues/28)
* **site:** add reportHint in error output for agents ([de713a2](https://github.com/epiral/bb-browser/commit/de713a2761edf0dd1a7082c6e77dbb00e5861786))
* **site:** auto-detect auth errors and show login hint ([c68653b](https://github.com/epiral/bb-browser/commit/c68653b2fa7197697d5ea81282e069ec39b53702))
* **site:** include bb-browser site adapter as report alternative ([847a995](https://github.com/epiral/bb-browser/commit/847a995db73af97b90077033fc0ef622e60811c0))
* **site:** silent background update after every site command ([638020d](https://github.com/epiral/bb-browser/commit/638020d3bbcb1ff17c387b26a919b1b2edd760c6)), closes [#20](https://github.com/epiral/bb-browser/issues/20)
* tab select/close 支持按 tabId 操作 ([1acfb60](https://github.com/epiral/bb-browser/commit/1acfb6031bd55345445fc994437b6aac676a939c))
* v0.8.0 — CDP direct connection, managed Chrome, no extension needed ([59ab96b](https://github.com/epiral/bb-browser/commit/59ab96b4c314b7739598fd9e0feb9d78f334af97))
* v2.0 CDP 架构迁移 - 使用 chrome.debugger 实现所有 DOM 操作 ([827f24d](https://github.com/epiral/bb-browser/commit/827f24d6a2c437a94ab7b6a2c3e22874d6014f88))
* 全局 --tab 参数支持多 tab 并发隔离 ([7acd596](https://github.com/epiral/bb-browser/commit/7acd596073f99bb4793ab627a0773b11787a8be3))
* 切换 snapshot 到 CDP Accessibility Tree ([9095463](https://github.com/epiral/bb-browser/commit/90954639885a1f705ee9b76eba6926d1538158e4))
* 切换 snapshot 到 CDP Accessibility Tree ([e66256a](https://github.com/epiral/bb-browser/commit/e66256a13869a8f7d827072b613e32ebddf60e0a)), closes [#4](https://github.com/epiral/bb-browser/issues/4)
* 实现 bb-browser 核心功能 ([601f4ae](https://github.com/epiral/bb-browser/commit/601f4ae813b0d6a752b505e3932071a1052251d1))
* 实现 close 命令 ([b92a8b1](https://github.com/epiral/bb-browser/commit/b92a8b184e8324d2abbf9e0e28741d0ae319d84f))
* 实现 get 命令组 (text/url/title) ([028478b](https://github.com/epiral/bb-browser/commit/028478b5628157a5febabf3557ad5623132b5150))
* 实现 hover 命令 ([260e8ce](https://github.com/epiral/bb-browser/commit/260e8cedf76f6a85ba5844d4472173685a4a86a0))
* 实现 press 命令 ([16f3d84](https://github.com/epiral/bb-browser/commit/16f3d842f3c8c7f7648f66c65dbfa3d17cbab52b))
* 实现 screenshot 命令 ([29c335e](https://github.com/epiral/bb-browser/commit/29c335e51d9ffbb3523c2b6611df02ebfa13efdb))
* 实现 scroll 命令 ([0d60f93](https://github.com/epiral/bb-browser/commit/0d60f938dfdf1dc93cb75163c071c21df5f7e9f8))
* 实现 wait 命令 ([247e21c](https://github.com/epiral/bb-browser/commit/247e21cda11959f5a035a2aba4d4c84088b39975))
* 实现导航命令 (back/forward/refresh) ([91a3398](https://github.com/epiral/bb-browser/commit/91a33983e6f800373cc43ed5cf5a9d9985f52462))
* 插件支持配置上游 URL ([ca78b45](https://github.com/epiral/bb-browser/commit/ca78b457f3ccf03d603dcc8b769a34016af63cdf)), closes [#2](https://github.com/epiral/bb-browser/issues/2)
* 插件支持配置上游 URL + 修改后立即重连 ([44761b8](https://github.com/epiral/bb-browser/commit/44761b874848a9180c2380c03e2efcec7503bd10))
* 添加 check/uncheck 命令 - 复选框操作 ([6385279](https://github.com/epiral/bb-browser/commit/638527916fa04a520f3190d87345babef0fafb67))
* 添加 dialog 命令（accept/dismiss） ([8d6e6c1](https://github.com/epiral/bb-browser/commit/8d6e6c1d75ac2db48f2d21dcf4fe06d90036fe67))
* 添加 eval 命令 - 执行 JavaScript ([7e6bf96](https://github.com/epiral/bb-browser/commit/7e6bf96abaf6a9009140f992c2ce3b546dd0dc2a))
* 添加 frame 命令（切换 iframe） ([394d7e7](https://github.com/epiral/bb-browser/commit/394d7e7dc3cde4d48c5f89e3ee543d2bb5d712e5))
* 添加 network/console/errors 调试命令 ([02edcb4](https://github.com/epiral/bb-browser/commit/02edcb4c85c4d86e22fe5c4fecff93e328b241e4))
* 添加 Phase 3 命令 (eval/type/check/uncheck/select) ([bbfda3f](https://github.com/epiral/bb-browser/commit/bbfda3fc6246f5dedb1f427a2008abaab69c6125))
* 添加 reload 命令支持 CDP 热重载扩展 ([530e992](https://github.com/epiral/bb-browser/commit/530e992caa39bbae8b5eefe4417d1e21523f57c5))
* 添加 tab 命令（list/new/select/close） ([a608124](https://github.com/epiral/bb-browser/commit/a608124f06b348e6e4739dfc6c2d6d73a1fcfc06))
* 添加 trace 命令 - 录制用户操作 ([f02b081](https://github.com/epiral/bb-browser/commit/f02b081f48497f2149879639fd89561fce979135))
* 添加 type 命令 - 逐字符输入 ([de22235](https://github.com/epiral/bb-browser/commit/de2223587ea7987738ca1f44b733477a9fb7edb4))


### Bug Fixes

* add Chrome Dev/Beta/Canary and Brave to Windows browser candidates ([b9ee3aa](https://github.com/epiral/bb-browser/commit/b9ee3aaca2c3884038005e0d259bfa4c500de912))
* align daemon host defaults and restore daemon command ([#137](https://github.com/epiral/bb-browser/issues/137)) ([37f8d64](https://github.com/epiral/bb-browser/commit/37f8d64959c40899173f6d7d55567fe98460b012))
* auto-launch Chrome when daemon starts ([#152](https://github.com/epiral/bb-browser/issues/152)) ([9243517](https://github.com/epiral/bb-browser/commit/9243517f18603bfb640c78041042b31afdd58ea8))
* auto-reconnect after Hub restart ([#111](https://github.com/epiral/bb-browser/issues/111)) ([ef4f684](https://github.com/epiral/bb-browser/commit/ef4f6849e40771b224b8bf67f593aa8c261e8400)), closes [#103](https://github.com/epiral/bb-browser/issues/103)
* CDP direct mode bugs (snapshot, tab list, discovery) ([b0cb83a](https://github.com/epiral/bb-browser/commit/b0cb83a8f6fb1059c076d87e4cf36b74bc25196d))
* **cli:** --tab flag works correctly for all commands ([a882809](https://github.com/epiral/bb-browser/commit/a882809abc7af4aaa7ee3c38e96496ed588fbbb3))
* **cli:** add Chrome Dev/Canary/Beta/Arc to browser detection ([#42](https://github.com/epiral/bb-browser/issues/42)) ([#43](https://github.com/epiral/bb-browser/issues/43)) ([e7de67c](https://github.com/epiral/bb-browser/commit/e7de67c4df94f9afb2d54e84b108d32ae936ffed))
* **cli:** add guide command to help text ([09ac697](https://github.com/epiral/bb-browser/commit/09ac697877d57826c714021055318207041a683c))
* **cli:** avoid double-inserting typed text ([600244d](https://github.com/epiral/bb-browser/commit/600244d0dacecb60286e5d86c3388c0709b775f0))
* **cli:** daemon command works in npm-published layout ([c3fa112](https://github.com/epiral/bb-browser/commit/c3fa1126244f2e98891aac2b5f00a9e1800d13af))
* **cli:** harden OpenClaw JSON parsing ([b0b7c7b](https://github.com/epiral/bb-browser/commit/b0b7c7be0e072cddedceb24b8193f51de7838093))
* **cli:** pass timeout through to OpenClaw ([#82](https://github.com/epiral/bb-browser/issues/82)) ([7c2ee5e](https://github.com/epiral/bb-browser/commit/7c2ee5e14e0487e8203338d4e1608928b8141a59))
* **cli:** persist selected target for get commands ([578e10f](https://github.com/epiral/bb-browser/commit/578e10f56dc2849814f75cbbbdda86e800e5213d))
* **cli:** place openclaw browser flags before subcommand ([#102](https://github.com/epiral/bb-browser/issues/102)) ([1b3a394](https://github.com/epiral/bb-browser/commit/1b3a39437f1254e46094adebac1edc44fd367b9f))
* **cli:** tolerate noisy OpenClaw JSON output ([28e0867](https://github.com/epiral/bb-browser/commit/28e0867ee42f7d5c6a10d422fea4abb31838f91c))
* **cli:** use viewport coordinates for click targets ([92fa9f7](https://github.com/epiral/bb-browser/commit/92fa9f7fc7da438d8a667d7cf1922b70c66f4288))
* **cli:** wait for extension connection before sending commands ([b478226](https://github.com/epiral/bb-browser/commit/b478226d74e0cb87ab808badc8c03d1a1f506ff0))
* **cli:** wire top-level status command ([3a15411](https://github.com/epiral/bb-browser/commit/3a1541114f96a85755ae723fc978b095479ea447))
* **cli:** wire top-level status command ([c8b1aab](https://github.com/epiral/bb-browser/commit/c8b1aab0ada923fc4e725dd8ca99515408796322))
* consolidate daemon state into daemon.json with PID liveness check ([6d52b22](https://github.com/epiral/bb-browser/commit/6d52b22601ebdf462f7d5ec59806c950862bbb39)), closes [#140](https://github.com/epiral/bb-browser/issues/140)
* cross-process refs, fill command, snapshot robustness ([936047a](https://github.com/epiral/bb-browser/commit/936047ad2b457f0a046ccb2e37aa9baa74a5c1e9))
* **daemon:** allow positional args in parseArgs for CLI passthrough ([4eea8e5](https://github.com/epiral/bb-browser/commit/4eea8e5880f26960a037c10082a19e8927586141))
* derive version metadata from package.json ([a1b9f38](https://github.com/epiral/bb-browser/commit/a1b9f386176d3eba815f6e40fa9d307e410af513))
* **docs:** update ClawHub skill link in English README ([61a3493](https://github.com/epiral/bb-browser/commit/61a349313b3c17e1a79808ab7a080f84eaabc417))
* eval 命令使用 MAIN world 访问页面 DOM ([c16b442](https://github.com/epiral/bb-browser/commit/c16b442bb6af10d9d2d90aa8cf22f5e7b936578f))
* **extension:** add history permission to source manifest ([526551e](https://github.com/epiral/bb-browser/commit/526551e071a864cda2ded206d8de413abeddd489))
* **extension:** never give up reconnecting to daemon ([5e8ca91](https://github.com/epiral/bb-browser/commit/5e8ca91d4eaa3641ebde2ecc29289459a568fc59))
* follow-up fixes for merged PRs [#82](https://github.com/epiral/bb-browser/issues/82), [#91](https://github.com/epiral/bb-browser/issues/91), [#25](https://github.com/epiral/bb-browser/issues/25) ([ee2c404](https://github.com/epiral/bb-browser/commit/ee2c4042455c17b65bedb5b4ac8f8d3785f5f60f))
* improve extension setup hints with direct download link ([0491e72](https://github.com/epiral/bb-browser/commit/0491e72c4fe8e1d75c8e1cd5ea13ba21d1dbdf91))
* interactive 模式去掉 /url: 和子节点，扁平输出 ([2bc77bc](https://github.com/epiral/bb-browser/commit/2bc77bcf17265b56e0d4790b8261880871e625f3))
* open new tabs in background to avoid bringing Chrome to foreground ([6d8f18b](https://github.com/epiral/bb-browser/commit/6d8f18b39336524a4c808f35b75d05d104260098))
* process hangs after CDP command completes ([4d63ae2](https://github.com/epiral/bb-browser/commit/4d63ae29353272daef3c34c7714a8505b36c6c69))
* remove replMode from CDP evaluate to fix async/Promise results ([ea6f08c](https://github.com/epiral/bb-browser/commit/ea6f08c007fbe2c6e9460c5f79bb690185b033bf))
* restore npm package name to bb-browser ([ab43e2b](https://github.com/epiral/bb-browser/commit/ab43e2bfe455a2f04bf26194726f7e1e8eeef098))
* **shared:** avoid global crypto for request ids ([#89](https://github.com/epiral/bb-browser/issues/89)) ([45c1fbb](https://github.com/epiral/bb-browser/commit/45c1fbb385f21450fcd2c0b9ac1c6c1c6aef60dc))
* simplify extension setup hints to 4 clear steps ([ce12d3a](https://github.com/epiral/bb-browser/commit/ce12d3a9f8fc8f94911c1c4312915fa9379cd18a))
* **site:** add guide hint to site --help ([9407040](https://github.com/epiral/bb-browser/commit/94070402e1c76cd65fc80b4882980acfe8c4e741))
* **site:** detect auth errors in adapter hint text too ([9d8594a](https://github.com/epiral/bb-browser/commit/9d8594a1687cfdae5d21797276ff235072c52baa))
* **site:** filter noise from recommend not_available list ([31fb169](https://github.com/epiral/bb-browser/commit/31fb169516a9129aa0b5748a937b5eb45a94118c))
* snapshot, tab list, and discovery overhead in CDP mode ([c3a3bf8](https://github.com/epiral/bb-browser/commit/c3a3bf8d1ded85aad5646a00667ea290bdf34351))
* support top-level await in eval ([cfbae07](https://github.com/epiral/bb-browser/commit/cfbae0763abf4a2cdfc773cb26f3ddbccfa43459))
* update openclaw-bridge tests for new flag ordering ([#102](https://github.com/epiral/bb-browser/issues/102)) ([cbdd26c](https://github.com/epiral/bb-browser/commit/cbdd26c2c8159acf48580d4af8ef069d2e646e4f))
* use fileURLToPath for Windows-compatible MCP path resolution ([7061ab7](https://github.com/epiral/bb-browser/commit/7061ab792a3998a776a01350a3e270661ab06464)), closes [#17](https://github.com/epiral/bb-browser/issues/17)
* 使用 CDP Runtime.evaluate 替代 eval 绕过 MV3 CSP 限制 ([c74fca3](https://github.com/epiral/bb-browser/commit/c74fca3a2a7a1d4b7dcda9f7a8080c97d2ab0470))
* 修复 back/forward 命令 - 使用 CDP 和 tabs.update 导航 ([8395ae7](https://github.com/epiral/bb-browser/commit/8395ae7a07525c0aac88b07819e65660f8f46173))
* 修复 trace 录制 - manifest 匹配规则和页面导航后自动恢复录制 ([fa39bdb](https://github.com/epiral/bb-browser/commit/fa39bdb360759fa24267c50f12bba277a74e47b2))
* 解决 MV3 Service Worker 休眠导致连接断开的问题 ([4c7c64f](https://github.com/epiral/bb-browser/commit/4c7c64f8bac07874f7d440afdb99d5c396f1e6b3))
* 选项页修改 URL 后立即重连 SSE ([e67e69f](https://github.com/epiral/bb-browser/commit/e67e69fc33b030ac79606baf67615bf689891b51))

## [0.10.0](https://github.com/epiral/bb-browser/compare/bb-browser-v0.9.0...bb-browser-v0.10.0) (2026-03-22)


### Features

* bb-browserd — Pinix capability adapter ([3af2b4c](https://github.com/epiral/bb-browser/commit/3af2b4c8562292edf5807315075b42e520063449))
* bb-browserd CDP direct connection (replaces daemon HTTP) ([2ce47c5](https://github.com/epiral/bb-browser/commit/2ce47c55cec12a5e9a57faebf604643f75ac5cac))
* bb-browserd migrate from WebSocket to Connect-RPC ProviderStream ([e730b0e](https://github.com/epiral/bb-browser/commit/e730b0ef554f7664e4d25f0e0e5b845dd6c35b50))


### Bug Fixes

* open new tabs in background to avoid bringing Chrome to foreground ([6d8f18b](https://github.com/epiral/bb-browser/commit/6d8f18b39336524a4c808f35b75d05d104260098))

## [0.9.0](https://github.com/epiral/bb-browser/compare/bb-browser-v0.8.3...bb-browser-v0.9.0) (2026-03-19)


### Features

* add bb-browser-sites skill for OpenClaw ([facd29d](https://github.com/epiral/bb-browser/commit/facd29d2d47e6c4284241b0f9e97f3e1b56aece8))
* add fetch and recipe commands ([5668470](https://github.com/epiral/bb-browser/commit/56684707dae055cadbfa59742ac443296460acb4))
* add history, site recommend, site info, --jq, and Agent UX guide ([fdb8288](https://github.com/epiral/bb-browser/commit/fdb8288ce2baf6d3579c746252e042e468540cdd))
* add MCP instructions + bb-browser guide command ([f0869aa](https://github.com/epiral/bb-browser/commit/f0869aabef86623908be371e9e94dc9ce4dfb078))
* Agent UX guide system + history, site recommend/info, --jq ([c1c9bc4](https://github.com/epiral/bb-browser/commit/c1c9bc42a8c12e3d33e49cd15545409881ee6fd2))
* **cli,mcp:** add setup hints when extension/daemon not connected ([1f15f3e](https://github.com/epiral/bb-browser/commit/1f15f3e43389759b06e0cb10a905a5a38ba1120f))
* **cli:** add --mcp flag to start MCP server ([cb28e81](https://github.com/epiral/bb-browser/commit/cb28e815aa0047dee10c4129ab1a7018bd2d77a7))
* **cli:** add CDP monitor background process for persistent monitoring (Phase 1, [#77](https://github.com/epiral/bb-browser/issues/77)) ([94c94b7](https://github.com/epiral/bb-browser/commit/94c94b7c4ebe4b7b20c5088459024debb60576b2))
* **cli:** add CDP monitor for persistent monitoring ([aa3010f](https://github.com/epiral/bb-browser/commit/aa3010f015ee4e4910373879d8a2a2af15dbc5e6))
* **cli:** add star command and hint in site update ([00ed75f](https://github.com/epiral/bb-browser/commit/00ed75fd67f273686f9c558c5f8fdf76f1b6f260))
* **cli:** auto-check for CLI updates on site update, bump to 0.7.0 ([0551493](https://github.com/epiral/bb-browser/commit/0551493aa0a1e556ce0a3c8e61f7ae0224062706))
* **cli:** categorize --help output, promote site system ([#14](https://github.com/epiral/bb-browser/issues/14)) ([bed7fbd](https://github.com/epiral/bb-browser/commit/bed7fbd9872c5917186dca5394ebc1efbee38031)), closes [#13](https://github.com/epiral/bb-browser/issues/13)
* **daemon:** add --host flag to configure listen address ([3a69040](https://github.com/epiral/bb-browser/commit/3a69040bf717961768295aad38dee971d2fca424))
* **guide:** add bb-browser site adapter as gh CLI alternative ([bd9e896](https://github.com/epiral/bb-browser/commit/bd9e89619cb63e9e4ca69c736d36d97a882eecfa))
* **mcp:** add MCP server for AI agent integration ([537e553](https://github.com/epiral/bb-browser/commit/537e5536f951ff229850216a487b38366ab16748))
* **mcp:** add site adapter tools ([22d38c1](https://github.com/epiral/bb-browser/commit/22d38c136837cf5fbaddc788f134279c2f2001c3))
* **mcp:** add site adapter tools ([7804f06](https://github.com/epiral/bb-browser/commit/7804f062269cf0cd7d05c34cb60c5b488c794814))
* **mcp:** auto-start daemon when not running ([fa33c5a](https://github.com/epiral/bb-browser/commit/fa33c5af2ab7698dc3d8a71beba46871d58bcb3a))
* network requests --with-body captures full request/response data ([a2e1f29](https://github.com/epiral/bb-browser/commit/a2e1f29daa0a5c3195b626ef21b67528bb61467c))
* open 命令支持 --tab 参数，解决并发打开页面冲突 ([9582e10](https://github.com/epiral/bb-browser/commit/9582e1034ad6321fe9c43bd096c5041eb30666dc))
* set managed Chrome profile name to "bb-browser" ([7e5c227](https://github.com/epiral/bb-browser/commit/7e5c2275c4b91197d6e25909275817a498f6e1e8))
* **site:** add --openclaw mode to run adapters via OpenClaw CDP browser ([701fa7b](https://github.com/epiral/bb-browser/commit/701fa7bc7ea3ff7c28460424ec4a566450c8e366)), closes [#28](https://github.com/epiral/bb-browser/issues/28)
* **site:** add reportHint in error output for agents ([de713a2](https://github.com/epiral/bb-browser/commit/de713a2761edf0dd1a7082c6e77dbb00e5861786))
* **site:** auto-detect auth errors and show login hint ([c68653b](https://github.com/epiral/bb-browser/commit/c68653b2fa7197697d5ea81282e069ec39b53702))
* **site:** include bb-browser site adapter as report alternative ([847a995](https://github.com/epiral/bb-browser/commit/847a995db73af97b90077033fc0ef622e60811c0))
* **site:** silent background update after every site command ([638020d](https://github.com/epiral/bb-browser/commit/638020d3bbcb1ff17c387b26a919b1b2edd760c6)), closes [#20](https://github.com/epiral/bb-browser/issues/20)
* tab select/close 支持按 tabId 操作 ([1acfb60](https://github.com/epiral/bb-browser/commit/1acfb6031bd55345445fc994437b6aac676a939c))
* v0.8.0 — CDP direct connection, managed Chrome, no extension needed ([59ab96b](https://github.com/epiral/bb-browser/commit/59ab96b4c314b7739598fd9e0feb9d78f334af97))
* v2.0 CDP 架构迁移 - 使用 chrome.debugger 实现所有 DOM 操作 ([827f24d](https://github.com/epiral/bb-browser/commit/827f24d6a2c437a94ab7b6a2c3e22874d6014f88))
* 全局 --tab 参数支持多 tab 并发隔离 ([7acd596](https://github.com/epiral/bb-browser/commit/7acd596073f99bb4793ab627a0773b11787a8be3))
* 切换 snapshot 到 CDP Accessibility Tree ([9095463](https://github.com/epiral/bb-browser/commit/90954639885a1f705ee9b76eba6926d1538158e4))
* 切换 snapshot 到 CDP Accessibility Tree ([e66256a](https://github.com/epiral/bb-browser/commit/e66256a13869a8f7d827072b613e32ebddf60e0a)), closes [#4](https://github.com/epiral/bb-browser/issues/4)
* 实现 bb-browser 核心功能 ([601f4ae](https://github.com/epiral/bb-browser/commit/601f4ae813b0d6a752b505e3932071a1052251d1))
* 实现 close 命令 ([b92a8b1](https://github.com/epiral/bb-browser/commit/b92a8b184e8324d2abbf9e0e28741d0ae319d84f))
* 实现 get 命令组 (text/url/title) ([028478b](https://github.com/epiral/bb-browser/commit/028478b5628157a5febabf3557ad5623132b5150))
* 实现 hover 命令 ([260e8ce](https://github.com/epiral/bb-browser/commit/260e8cedf76f6a85ba5844d4472173685a4a86a0))
* 实现 press 命令 ([16f3d84](https://github.com/epiral/bb-browser/commit/16f3d842f3c8c7f7648f66c65dbfa3d17cbab52b))
* 实现 screenshot 命令 ([29c335e](https://github.com/epiral/bb-browser/commit/29c335e51d9ffbb3523c2b6611df02ebfa13efdb))
* 实现 scroll 命令 ([0d60f93](https://github.com/epiral/bb-browser/commit/0d60f938dfdf1dc93cb75163c071c21df5f7e9f8))
* 实现 wait 命令 ([247e21c](https://github.com/epiral/bb-browser/commit/247e21cda11959f5a035a2aba4d4c84088b39975))
* 实现导航命令 (back/forward/refresh) ([91a3398](https://github.com/epiral/bb-browser/commit/91a33983e6f800373cc43ed5cf5a9d9985f52462))
* 插件支持配置上游 URL ([ca78b45](https://github.com/epiral/bb-browser/commit/ca78b457f3ccf03d603dcc8b769a34016af63cdf)), closes [#2](https://github.com/epiral/bb-browser/issues/2)
* 插件支持配置上游 URL + 修改后立即重连 ([44761b8](https://github.com/epiral/bb-browser/commit/44761b874848a9180c2380c03e2efcec7503bd10))
* 添加 check/uncheck 命令 - 复选框操作 ([6385279](https://github.com/epiral/bb-browser/commit/638527916fa04a520f3190d87345babef0fafb67))
* 添加 dialog 命令（accept/dismiss） ([8d6e6c1](https://github.com/epiral/bb-browser/commit/8d6e6c1d75ac2db48f2d21dcf4fe06d90036fe67))
* 添加 eval 命令 - 执行 JavaScript ([7e6bf96](https://github.com/epiral/bb-browser/commit/7e6bf96abaf6a9009140f992c2ce3b546dd0dc2a))
* 添加 frame 命令（切换 iframe） ([394d7e7](https://github.com/epiral/bb-browser/commit/394d7e7dc3cde4d48c5f89e3ee543d2bb5d712e5))
* 添加 network/console/errors 调试命令 ([02edcb4](https://github.com/epiral/bb-browser/commit/02edcb4c85c4d86e22fe5c4fecff93e328b241e4))
* 添加 Phase 3 命令 (eval/type/check/uncheck/select) ([bbfda3f](https://github.com/epiral/bb-browser/commit/bbfda3fc6246f5dedb1f427a2008abaab69c6125))
* 添加 reload 命令支持 CDP 热重载扩展 ([530e992](https://github.com/epiral/bb-browser/commit/530e992caa39bbae8b5eefe4417d1e21523f57c5))
* 添加 tab 命令（list/new/select/close） ([a608124](https://github.com/epiral/bb-browser/commit/a608124f06b348e6e4739dfc6c2d6d73a1fcfc06))
* 添加 trace 命令 - 录制用户操作 ([f02b081](https://github.com/epiral/bb-browser/commit/f02b081f48497f2149879639fd89561fce979135))
* 添加 type 命令 - 逐字符输入 ([de22235](https://github.com/epiral/bb-browser/commit/de2223587ea7987738ca1f44b733477a9fb7edb4))


### Bug Fixes

* CDP direct mode bugs (snapshot, tab list, discovery) ([b0cb83a](https://github.com/epiral/bb-browser/commit/b0cb83a8f6fb1059c076d87e4cf36b74bc25196d))
* **cli:** --tab flag works correctly for all commands ([a882809](https://github.com/epiral/bb-browser/commit/a882809abc7af4aaa7ee3c38e96496ed588fbbb3))
* **cli:** add Chrome Dev/Canary/Beta/Arc to browser detection ([#42](https://github.com/epiral/bb-browser/issues/42)) ([#43](https://github.com/epiral/bb-browser/issues/43)) ([e7de67c](https://github.com/epiral/bb-browser/commit/e7de67c4df94f9afb2d54e84b108d32ae936ffed))
* **cli:** add guide command to help text ([09ac697](https://github.com/epiral/bb-browser/commit/09ac697877d57826c714021055318207041a683c))
* **cli:** avoid double-inserting typed text ([600244d](https://github.com/epiral/bb-browser/commit/600244d0dacecb60286e5d86c3388c0709b775f0))
* **cli:** daemon command works in npm-published layout ([c3fa112](https://github.com/epiral/bb-browser/commit/c3fa1126244f2e98891aac2b5f00a9e1800d13af))
* **cli:** harden OpenClaw JSON parsing ([b0b7c7b](https://github.com/epiral/bb-browser/commit/b0b7c7be0e072cddedceb24b8193f51de7838093))
* **cli:** persist selected target for get commands ([578e10f](https://github.com/epiral/bb-browser/commit/578e10f56dc2849814f75cbbbdda86e800e5213d))
* **cli:** tolerate noisy OpenClaw JSON output ([28e0867](https://github.com/epiral/bb-browser/commit/28e0867ee42f7d5c6a10d422fea4abb31838f91c))
* **cli:** use viewport coordinates for click targets ([92fa9f7](https://github.com/epiral/bb-browser/commit/92fa9f7fc7da438d8a667d7cf1922b70c66f4288))
* **cli:** wait for extension connection before sending commands ([b478226](https://github.com/epiral/bb-browser/commit/b478226d74e0cb87ab808badc8c03d1a1f506ff0))
* **cli:** wire top-level status command ([3a15411](https://github.com/epiral/bb-browser/commit/3a1541114f96a85755ae723fc978b095479ea447))
* **cli:** wire top-level status command ([c8b1aab](https://github.com/epiral/bb-browser/commit/c8b1aab0ada923fc4e725dd8ca99515408796322))
* cross-process refs, fill command, snapshot robustness ([936047a](https://github.com/epiral/bb-browser/commit/936047ad2b457f0a046ccb2e37aa9baa74a5c1e9))
* **daemon:** allow positional args in parseArgs for CLI passthrough ([4eea8e5](https://github.com/epiral/bb-browser/commit/4eea8e5880f26960a037c10082a19e8927586141))
* derive version metadata from package.json ([a1b9f38](https://github.com/epiral/bb-browser/commit/a1b9f386176d3eba815f6e40fa9d307e410af513))
* **docs:** update ClawHub skill link in English README ([61a3493](https://github.com/epiral/bb-browser/commit/61a349313b3c17e1a79808ab7a080f84eaabc417))
* eval 命令使用 MAIN world 访问页面 DOM ([c16b442](https://github.com/epiral/bb-browser/commit/c16b442bb6af10d9d2d90aa8cf22f5e7b936578f))
* **extension:** add history permission to source manifest ([526551e](https://github.com/epiral/bb-browser/commit/526551e071a864cda2ded206d8de413abeddd489))
* **extension:** never give up reconnecting to daemon ([5e8ca91](https://github.com/epiral/bb-browser/commit/5e8ca91d4eaa3641ebde2ecc29289459a568fc59))
* improve extension setup hints with direct download link ([0491e72](https://github.com/epiral/bb-browser/commit/0491e72c4fe8e1d75c8e1cd5ea13ba21d1dbdf91))
* interactive 模式去掉 /url: 和子节点，扁平输出 ([2bc77bc](https://github.com/epiral/bb-browser/commit/2bc77bcf17265b56e0d4790b8261880871e625f3))
* process hangs after CDP command completes ([4d63ae2](https://github.com/epiral/bb-browser/commit/4d63ae29353272daef3c34c7714a8505b36c6c69))
* simplify extension setup hints to 4 clear steps ([ce12d3a](https://github.com/epiral/bb-browser/commit/ce12d3a9f8fc8f94911c1c4312915fa9379cd18a))
* **site:** add guide hint to site --help ([9407040](https://github.com/epiral/bb-browser/commit/94070402e1c76cd65fc80b4882980acfe8c4e741))
* **site:** detect auth errors in adapter hint text too ([9d8594a](https://github.com/epiral/bb-browser/commit/9d8594a1687cfdae5d21797276ff235072c52baa))
* **site:** filter noise from recommend not_available list ([31fb169](https://github.com/epiral/bb-browser/commit/31fb169516a9129aa0b5748a937b5eb45a94118c))
* snapshot, tab list, and discovery overhead in CDP mode ([c3a3bf8](https://github.com/epiral/bb-browser/commit/c3a3bf8d1ded85aad5646a00667ea290bdf34351))
* support top-level await in eval ([cfbae07](https://github.com/epiral/bb-browser/commit/cfbae0763abf4a2cdfc773cb26f3ddbccfa43459))
* use fileURLToPath for Windows-compatible MCP path resolution ([7061ab7](https://github.com/epiral/bb-browser/commit/7061ab792a3998a776a01350a3e270661ab06464)), closes [#17](https://github.com/epiral/bb-browser/issues/17)
* 使用 CDP Runtime.evaluate 替代 eval 绕过 MV3 CSP 限制 ([c74fca3](https://github.com/epiral/bb-browser/commit/c74fca3a2a7a1d4b7dcda9f7a8080c97d2ab0470))
* 修复 back/forward 命令 - 使用 CDP 和 tabs.update 导航 ([8395ae7](https://github.com/epiral/bb-browser/commit/8395ae7a07525c0aac88b07819e65660f8f46173))
* 修复 trace 录制 - manifest 匹配规则和页面导航后自动恢复录制 ([fa39bdb](https://github.com/epiral/bb-browser/commit/fa39bdb360759fa24267c50f12bba277a74e47b2))
* 解决 MV3 Service Worker 休眠导致连接断开的问题 ([4c7c64f](https://github.com/epiral/bb-browser/commit/4c7c64f8bac07874f7d440afdb99d5c396f1e6b3))
* 选项页修改 URL 后立即重连 SSE ([e67e69f](https://github.com/epiral/bb-browser/commit/e67e69fc33b030ac79606baf67615bf689891b51))
