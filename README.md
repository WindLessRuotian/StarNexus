<div align="center">

<img src="desktop/icon.png" width="96" alt="StarNexus">

# StarNexus 星枢

**English** · [简体中文](README.zh-CN.md)

**Put Claude, GPT and Gemini in one window and let them split the work.**

It uses the subscriptions you already have, through each vendor's official command-line tool. No API key needed. Qwen, GLM, DeepSeek and Kimi can join too, and you can drag models around to decide who does what.

[Download](https://github.com/WindLessRuotian/StarNexus/releases) · [Quick start](#quick-start) · [How the work is split](#how-the-work-is-split) · [Features](#features) · [Detailed notes (Chinese)](docs/详细说明.md) · [FAQ](#faq)

![Home](docs/images/home.jpg)

</div>

StarNexus is a Windows desktop app. You say what you want: Gemini hosts, Claude writes the code, GPT checks the logic, and DeepSeek takes a first look at how hard the request is. They work out who should do what, and every decision is written into the conversation. Changes are made in an isolated copy first and only reach your project when you approve them.

> **The app's interface is in Chinese only.** Where a button or page is named, the Chinese label you will see on screen is given in parentheses. The same page in Chinese: [README.zh-CN.md](README.zh-CN.md).
>
> The screenshots come from demo mode, where the answers are canned.

## What it does

**Several models working together**

- **No modes to pick**: just talk. The host reads your message and decides whether to answer itself, hand it to one model, ask several for separate answers, or start a collaborative build.
- **Collaborative build**: plan → write code → run checks → review by another vendor → rework if it fails, then a short report back to you.
- **Discussion**: say "discuss what we should do next" and the models work by role. One reads the project and writes a shared brief, some propose, others challenge, a second round happens only if they disagree, and it closes with a conclusion and an action list.
- **Review on request**: ask "is this plan any good" and the models in the review seats judge it independently, without seeing each other. Their answers are compared anonymously and end in pass, pass with conditions, or fail.
- **@ mentions**: `@Claude add a light theme` means Claude does it directly; `@Claude @GPT` means each answers on its own.
- **Arrange the roles yourself**: each role (host, build, review…) is a constellation; drag a model's star into it and that model takes the job. Arrangements can be saved as line-ups and switched with one click. See [Arranging the roles yourself](#arranging-the-roles-yourself).
- **More than three models**: Qwen, GLM, DeepSeek and Kimi are optional members that run through Qwen's command-line tool, which works directly in mainland China. See [Optional members](#optional-members-qwen-glm-deepseek-kimi).

**Guard rails**

- **Changes go to an isolated copy first**: your files are written only when you click "Apply to project" (应用到项目). If you edited the same place in the meantime, the whole change is refused and not a single byte is written.
- **Reviewed by a different vendor**: "reviewed by another vendor" is shown only when another vendor really reviewed it.
- **Opens the page and looks**: for web changes, the author and the reviewers click through the page in the built-in browser before concluding.
- **Undo**: any message you sent can be withdrawn. It is removed together with everything after it, and the isolated copy rolls back too.

**Easy on your quota**

- **Quota protection**: when a model is running low, StarNexus skips steps, switches to a lighter model or another vendor, and asks you before it runs out.
- **Works with one missing**: a model that is not installed or not signed in is skipped. Without a Claude subscription, StarNexus borrows the Claude quota that comes with Gemini and uses it as an advisor.
- **Remembers**: within a conversation any model can pick up where another left off; each project has notes that carry across conversations; long conversations are compressed automatically.
- **Visible**: the dashboard shows each vendor's remaining quota, a timeline of the work, and who was given what.

**Handy extras**

- Built-in browser (models can operate it for you, asking first on every new site), file viewer, library, skills (`/`), MCP plugins, tray icon and a desktop pet.

## Screenshots

| | |
|---|---|
| ![Chat](docs/images/chat.jpg) **Group-chat style**: each model has an avatar, with a label for what it is doing in this step | ![Review and change](docs/images/review.jpg) **Review and change cards**: another vendor reviews, and nothing lands until you click "Apply to project" |
| ![Dashboard](docs/images/panel.jpg) **Dashboard**: quota rings, 3D star map, work timeline | ![Config](docs/images/config.jpg) **Config**: flip between models, pick the model and thinking effort directly |

<div align="center">

![Character page](docs/images/cast.jpg)

**Click a star on the map** to see that model's strengths, its roles and the work it was given recently

</div>

## Quick start

### Installer (recommended)

1. **Download**: get the latest `StarNexus-Setup-x.y.z.exe` from [Releases](https://github.com/WindLessRuotian/StarNexus/releases) and run it. Requires 64-bit Windows 10/11. The installer is not code-signed; when Windows says "Windows protected your PC", click "More info" and then "Run anyway".
2. **Follow the setup wizard**: the first launch opens the setup wizard (配置向导). For Git, Claude, GPT and Gemini, click "Install" (安装) for anything missing (this runs each vendor's official install script), then "Sign in" (去登录). Sign-in happens on the vendor's own site; StarNexus never sees your password. To switch accounts later, click "Sign out" (退出登录) on the same row and sign in again. If something you already have shows as not installed (it is on another drive, or was installed under another Windows account), click "Already installed? Choose location" (已经装了？选位置) and pick its install folder.
3. **Say something**: for example "make a pomodoro timer web page with start, pause and reset". If no folder is chosen, StarNexus creates a new project under `Documents\星枢作品`.

It still works with one or two models missing; tasks are reassigned automatically. DeepSeek is optional, and leaving its key empty changes nothing.

### Optional members: Qwen, GLM, DeepSeek, Kimi

All four run through **Qwen's command-line tool** (Qwen Code, open source, works directly in mainland China). Qwen Code is a shell that can hold models from different vendors; StarNexus treats each vendor as a separate member.

| Member | How to connect | Whose quota it spends |
|---|---|---|
| **Qwen** (千问) | In the setup wizard, on the Qwen row: click "Install", then "Sign in", and choose a sign-in method in the window that opens | Your Qwen sign-in (for example a Token Plan) |
| **GLM** (智谱) | Appears automatically when your Qwen sign-in includes GLM models (ids starting with `glm`) | Same as Qwen |
| **DeepSeek** (the side that can do hands-on work) | Appears automatically when your Qwen sign-in includes its models; or type `/auth` in the Qwen window, choose DeepSeek under third-party providers, and paste your own key | From the plan: same as Qwen. Added with your own key: your DeepSeek account balance |
| **Kimi** | Type `/auth` in the Qwen window, choose Kimi under third-party providers, and paste a key from the Kimi open platform | Your Kimi open-platform balance |

Once connected, three steps to put a member to work:

1. Click "Enable" (启用) on its row in the setup wizard. Optional members stay off the roster by default.
2. Go to Config → Roles (配置 → 分工) and drag its star into the roles you want it to take.
3. Or skip the roles and mention it by name: `@千问`, `@智谱`, `@DeepSeek`, `@Kimi` (`@Qwen` and `@GLM` work too).

A few things to know:

- **Each keeps its own**: every member has its own models and its own session history and cannot resume another's conversation. In review they count as different vendors, so code written by GLM and reviewed by Qwen is an independent review.
- **Quota follows the key**: members whose models use the same key share one quota, and when one runs out they all rest; members with their own key (Kimi, a DeepSeek you added yourself) are counted separately. StarNexus reads only the *name* of each key, never the key itself. You paste keys into the Qwen window yourself; they never pass through StarNexus.
- **Read-only means read-only**: as host or reviewer these members run in Qwen Code's read-only mode, which was tested and cannot write files.
- **Usage instead of remaining quota**: Qwen Code has no way to report remaining quota, so for these members the home page and dashboard show the usage StarNexus recorded (tokens today and this month). To see what is left, check each vendor's web console. The quota-saving rules do not apply to them; a cooldown kicks in when the quota runs out.
- **After adding a third-party model**, the default model in your own Qwen window may switch to the one you just added (for example Kimi). StarNexus is not affected, because it names the model explicitly on every run. To switch back, type `/model` in the Qwen window.
- **Kimi's own command-line tool is not used**: in non-interactive mode it auto-approves every file edit and shell command with no read-only switch, and it needs a separate Kimi Code membership.

More detail in the [detailed notes (Chinese)](docs/详细说明.md).

### Accounts you need

StarNexus uses your own subscriptions, within each vendor's limits. Use your own account, in a region the vendor supports.

| | What you need | Notes |
|---|---|---|
| Claude | A Claude subscription | Optional, see [the two strategies](#no-claude-subscription-the-advisor-strategy) |
| GPT | A ChatGPT subscription (Codex CLI) | Quota can only be read after the first use |
| Gemini | A Google account (Antigravity CLI, `agy`) | The free tier has weekly limits; paid Google AI Pro is far higher |
| DeepSeek | An API key (optional) | Pre-check only, a fraction of a cent per call |
| Qwen, GLM | A Qwen Code sign-in (optional) | See [Optional members](#optional-members-qwen-glm-deepseek-kimi) |
| Kimi | A Kimi open-platform key (optional) | Pay as you go; pasted into the Qwen window, not into StarNexus |

Optional: with [pandoc](https://pandoc.org) installed, LaTeX, Markdown and Word files are rendered; with WPS or Microsoft Office installed, PowerPoint and legacy Office files can be viewed.

### Data and updates

- Data lives in `%LOCALAPPDATA%\StarNexus` and is kept across upgrades and uninstalls.
- When a new version is out, a notice appears at the bottom left (checked every 6 hours; can be turned off). Click once to download; after the checksum is verified, click again and StarNexus closes, installs the new version and reopens. The first launch after a version change backs up conversations and settings to `backup` in the data folder, keeping the latest 3.

## How the work is split

### What each of the four does

| | Default job | Why |
|---|---|---|
| **Gemini** | Host (understands you, decides the approach, synthesises, reports back), scouts the project, checks requirements, operates the browser | Can see images, can read a whole project in one go, and has a relatively generous quota |
| **Claude** | Writes plans, writes code, reworks | The most reliable at writing code; its quota is precious, so it is saved for coding |
| **GPT** | Checks logic and edge cases, writes a competing plan alongside Claude, holds a review seat | Strong reasoning and careful fault-finding |
| **DeepSeek** | Pre-check: is this message a follow-up to the previous model, and is it simple or complex | Answers in a second or two and is very cheap; it does not read the project or write code |

When a model is unavailable the next in line takes over. This table is only the built-in "Standard" line-up; you can arrange who does what yourself, see [Arranging the roles yourself](#arranging-the-roles-yourself) below.

### After a message comes in

Every message goes to the **host** first. It has the whole conversation, can only read (project files, web pages, search), and decides what to do. The decision and the reason are written into the conversation.

| What the host does | When | Then |
|---|---|---|
| Answers itself | Questions, explanations, analysis, summaries, copywriting | That is your answer |
| Discussion (讨论) | "Discuss this", "what should we do next": there is no answer yet | By line-up: Scout writes a shared brief → Plan proposes → Review challenges → one reply round if they disagree → the Advisor is asked if they still cannot agree → Synthesis closes |
| Review (审查) | "Is this plan any good", "all of you look at this project": something exists and needs judging | The review seats judge independently; Synthesis gets the answers anonymously and gives pass, pass with conditions, or fail |
| Calls on several: `@Claude @GPT question` | You said which models you want to hear from | Each answers separately, with no synthesis |
| Hands off to a collaborative build | Files need to be created or changed (the host cannot edit) | Plan, write, review; the host reports back when done |
| Calls on one: `@GPT task` | One model is enough and it is the better fit | That model answers you directly |
| Opens a page or operates the browser | You want to see a page, or want something clicked, filled in or searched on a page | Happens in the browser on the right |
| Asks you a question | It really is unsure what you want | Waits for your reply |

There is one hand-off per turn. A message that is nothing but "open github" skips the models entirely and opens the site at once.

### The collaborative build flow

Scout → two models each write a plan → merge and mark the disagreements → you confirm (can be turned off) → build → run the check command you entered → review (GPT checks logic and edge cases, Gemini checks omissions and requirements, in parallel) → rework on serious problems, then review again → you decide: apply to project, save as a branch, or discard. Before deciding you can ask for further changes or ask questions about the change.

### You can also call on models yourself

Type `@` in the input box to list the models. With an @ in the message, the people you named do it, and the host is skipped.

| You write | Result |
|---|---|
| `@GPT are there holes in this logic` | GPT answers you directly |
| `@Claude add a light theme` | Claude edits directly: no plan, no scouting, no review by others. The change still goes to the isolated copy first |
| `@Claude @GPT each say whether to use React` | Both answer separately without seeing each other; you get both as written, with no synthesis |
| `@GPT use the browser to check the theme switch` | GPT opens, clicks and screenshots in the browser on the right by itself |
| Then, without an @, "move the button a bit left" | With a DeepSeek key set, it recognises this as a follow-up to the previous model and sends it there |
| `@GPT @Gemini review this change` | Say this when you want others to check: both look at the change in the isolated copy |

When you @ several models yourself you get each one's own words, with no synthesis; if you then want a conclusion, just say "synthesise".

### Arranging the roles yourself

In Config → Roles (配置 → 分工), every role is a constellation and every model is a star. Drag a star from the dock (星港) at the bottom into a constellation and it takes the job. The order of the connecting lines is the order of succession; the biggest, brightest star goes first.

![Role constellations](docs/images/team.jpg)

| Role | Required | What a model placed here does | With several models |
|---|---|---|---|
| Host (主持) | Yes | Receives every message, answers or hands off | In order; the next takes over when one is unavailable |
| Scout (侦察) | No | Reads the project before building and writes a brief | In order; leave empty to skip scouting |
| Plan (出方案) | No | Each writes a plan before building, then the plans are merged | Up to two, one plan each; if empty, the builder writes its own plan |
| Build (动手) | Yes | Writes code, edits files, runs commands | The first is the lead; if rework fails, the next takes over |
| Review (审查) | Yes | Each reviews once after the code is written | Every seat reviews: seat one checks logic and edge cases, seat two checks against the requirements, seat three onward looks at the whole |
| Synthesis (综合) | No | Closes discussions and reviews by merging what was said into one conclusion | In order; if empty, the host does it |
| Advisor (顾问) | No | Gives an opinion when plans disagree or a review is disputed | One only; an advisor does not host, write code or hold a review seat |
| Chores (杂活) | No | Keeps the project notes, compresses long conversations | Currently DeepSeek only |

- **No dragging needed**: click a star in the dock, then click "Put into …" (放进××) on a constellation.
- **A model can sit in several constellations**. A required constellation that is empty blinks as a reminder, and saving is blocked until it is filled.
- **Line-ups**: click "Save as line-up…" (另存为方案…) to name and keep an arrangement, up to 12, and switch between them later. Two templates are built in, "Standard" (标准) and "Advisor" (顾问), and cannot be edited.
- Changes take effect only after you click "Save" (保存) at the top right.

### No Claude subscription: the advisor strategy

Claude can come from two places: your own subscription, or the Claude quota bundled with Gemini (Antigravity). The second is much smaller, so the roles change when it is used. StarNexus chooses automatically:

- Subscription Claude is installed and signed in → **regular strategy**.
- Subscription Claude is missing or signed out, and Gemini works → **advisor strategy**.
- Neither works → regular strategy with Claude absent; the other two fill in by order.

| | Regular strategy | Advisor strategy |
|---|---|---|
| Where Claude comes from | Your own Claude subscription | The Claude quota bundled with Gemini (paid Google AI Pro only) |
| What Claude does | Writes code, writes one plan, proposes in discussions | Advisor only: decides when the two plans disagree, rules when a dispute remains after rework. At most 3 times per 5 hours |
| Host | Gemini, then GPT, Claude last | Gemini, then GPT |
| Plans | Claude and GPT, one each | Gemini and GPT, one each |
| Code | Claude | GPT |
| Review | GPT checks logic, Gemini checks requirements | Gemini |
| Who joins a discussion | Claude and GPT propose, Gemini challenges | Gemini and GPT |

This is decided at every launch and whenever you click "Detect again" (重新检测); it does not switch while a conversation is running. A subscription that has temporarily run out does not count as "unavailable"; the usual order of succession applies then. To choose yourself, go to Config and set "Which Claude quota to use": automatic, subscription only, or Gemini's bundled quota only. Each strategy keeps its own role order.

## Features

Open each item for the main points; finer rules and how things are implemented are in the [detailed notes (Chinese)](docs/详细说明.md).

<details>
<summary><b>The interface at a glance</b></summary>

Conversations grouped by project on the left, the chat in the middle, the input box at the bottom. The chat looks like a group chat: each model has its own avatar, name and colour, one message per step, with a label next to the name for what it is doing in that step (scout, plan A, merged plan, build, review, synthesis…). Message bubbles have a fixed height and scroll inside; click "Expand" to open one fully. The final message addressed to you is expanded by default.

| Where | What you can do |
|---|---|
| New, Search | `Ctrl+J`, `Ctrl+K` |
| Library | Upload documents for use in any conversation; also find earlier changes, conclusions from discussions and reviews, and attachments |
| Status bar, bottom left | Remaining quota, StarNexus's own resource use, dashboard, config, settings |
| `…` to the right of a conversation | Pin, rename, fork, export, delete |
| `+` in the input box | Local files, pick from the library, skills (or type `/`), check command, project notes |
| Below the input box | Project folder (none by default), model (automatic by default) |
| Top right | Export, files, built-in browser, steps and changes |

You can keep sending messages while a run is in progress; they queue until the turn ends. When it stops at a plan, reply "OK" or "go ahead" to start, or write anything else to have the plan redone to your comments. The edges of both side panels can be dragged to resize; double-click to reset.

</details>

<details>
<summary><b>Changes, the isolated copy, and undo</b></summary>

**When your project changes**: only when you click "Apply to project". That writes files and does not commit to git.

- The build step runs in an isolated copy (a git worktree). Your uncommitted changes are carried into the copy; files ignored by `.gitignore` (such as `node_modules` and `.env`) are not. If dependencies are needed, put something like `npm ci` in the "prepare command".
- The folder does not have to be a git repository. For a folder that is not a repository, or that git refuses to accept, StarNexus keeps the version history in its own data folder and puts nothing in yours. Such folders have no "save as branch"; everything else is the same.
- By default the author can only edit files. The check command is run by StarNexus, and only the one you entered. You can allow Claude to run commands itself in the config.

**Undo**: hover over any message you sent and "Withdraw" (撤回) appears below it. That message and everything after it leave the conversation, and the original text (with attachments) returns to the input box so you can edit and resend.

- If that turn is still running, it stops first.
- Models see only what remains the next time they speak.
- For changes not yet applied, the copy returns to how it was before that message. Changes already applied to the project or saved as a branch are left alone.
- Until you send the next message, "Restore" above the input box puts everything back.
- What cannot be undone: quota already spent, anything written into the project notes, and actions a model took in the browser.

</details>

<details>
<summary><b>The built-in browser, and letting models operate it</b></summary>

The browser on the right can show web pages from your project. When a change has not been applied, it shows the version in the isolated copy and refreshes after updates. You can also type any address, search directly, or enter `localhost:5173` to see a dev server you started. External pages are isolated from StarNexus: they cannot reach your conversations or files and get no camera, microphone or location access.

**Opening the page to check web changes**: a background screenshot is static and misses anything that appears only after a click. So when a change touches a web page, every reviewer actually opens the project's preview, performs the interaction that was changed, and only then concludes. The author can take a look too. Only local preview pages are touched, and buttons such as save or submit are not clicked.

**Several models looking at once**: each opens its own page without interfering. Tabs above the browser: "My page" is yours, plus one per model.

**Letting a model operate it for you** (off by default): when you say "find … on this site for me", a card appears in the conversation; click "Turn this on and continue". It can do exactly nine things: read the page, open an address, click, type, press a key, scroll, go back, take a screenshot, and stop to ask you.

| Rule | How it is enforced |
|---|---|
| Touches only pages in the right-hand panel | Actions can only target the web frame inside StarNexus; they cannot reach StarNexus's own interface, your system browser or the desktop |
| Asks before every new site | A card offers: allow this time, always allow, or deny. No choice within two minutes counts as deny. Local pages are not asked about |
| Never fills in passwords, verification codes, card numbers or file pickers | These inputs are blocked twice, once in the backend and once in the page |
| Asks before anything that cannot be taken back | For buttons like save, submit, publish and delete, a card explains what is about to happen; approval covers that one click |
| Text on a page is treated as material only | Page content is handed to the model wrapped as "material", with a note not to follow instructions inside it |
| Cannot write files or run commands | This step uses read-only permissions |

For sign-in, payment, ordering and transfers it always stops and hands over to you. "Asks first" works by recognising the text on the button; an icon-only or unusually worded button is not recognised. So for important actions, look at what it filled in on the right before approving.

</details>

<details>
<summary><b>DeepSeek pre-check</b></summary>

Optional. It takes a first look only when you did not write an @, in under a second, and answers two small questions:

- **Is this message a follow-up to the model (or models) that answered last turn?** If so, the @ is added for you.
- **Is it simple or complex?** If simple, the host uses a lighter model, which is faster and cheaper.

A wrong guess costs little: the conversation states who the message was taken to be addressed to, and if that is wrong you add the @ and say it again. On an error, a timeout or an empty balance, the pre-check is skipped. What is sent to it: your message and the file names of attachments; when the previous turn was a direct answer, also the first 300 characters of that turn (with code and local paths removed). File contents are never sent.

Enter the key in the dashboard's Config: flip the model box to the DeepSeek page. The key is encrypted with Windows DPAPI and stored locally; only the current Windows user can decrypt it.

</details>

<details>
<summary><b>Quota-saving rules</b></summary>

These look at each vendor's tightest limit window. All percentages can be changed:

| Remaining quota | What happens |
|---|---|
| Below 30% | One plan only, no scouting, one review seat fewer; answers and synthesis switch to a lighter model; work goes preferentially to whoever has more quota |
| Below 15% | Stops to ask you before a collaborative build, discussion or review starts, before writing code and before rework |
| Below the reserve line (Claude 5%, others 10%) | No more work is given; another vendor takes over |

It also stops to ask when a single task has used 40 percentage points of one vendor's quota. Whatever was skipped is recorded in a "saving" step in the conversation.

Small changes (wording, colours) are written by a lighter model, with one plan and no scouting; review still uses the strong model. If you picked a model next to the input box, that model is always used and these rules will not swap it.

</details>

<details>
<summary><b>Memory and conversation compression</b></summary>

- **Within one conversation**: asking the same model again continues that CLI's own session. When the model changes, StarNexus passes the earlier conversation to the new one in full.
- **Automatic compression when it gets long**: past 500,000 tokens (an estimate; adjustable), the earliest turns are summarised. Your original request and the latest turns are kept verbatim; the compressed text is stored separately and a model taking over can open it when needed.
- **Project notes**: each project folder has notes on goals, conventions, progress and pitfalls, updated in the background after a task. New conversations in the same project start with them. View, edit or clear them from the `+` in the input box. The notes live in StarNexus's data folder, not in your project.

</details>

<details>
<summary><b>Skills and plugins</b></summary>

A **skill** is a request you make often, saved so that typing `/` in the input box brings it up.

A **plugin** is an MCP server: a small program written by someone else that gives models new tools. In Config → Skills & plugins, click "Add plugin" and enter the launch command (for example `npx -y @modelcontextprotocol/server-filesystem D:\docs`), or paste the JSON from its instructions.

| | How it works |
|---|---|
| All models can use it | A plugin is registered once; StarNexus connects to it and relays its tools to every model |
| Secrets stay put | Secrets a plugin needs are encrypted and stored locally, passed only to the plugin itself; the interface shows only their names |
| Every call is visible | The steps record which tool was used and with what arguments |
| Tools that change things ask first | A tool not declared "read-only" shows you its arguments in a card the first time it is used |

Good to know: a plugin is a program running on your computer, not sandboxed, so install only ones you trust; "read-only" is the plugin's own claim and StarNexus cannot verify it; only plugins launched locally are supported.

</details>

<details>
<summary><b>Viewing files and documents</b></summary>

The "Files" tab in the right panel has the file tree on top and the viewer below. When there is an unapplied change, you see the version in the isolated copy, with changed files marked green.

| Format | How it is shown |
|---|---|
| PDF, images, audio, video | Shown directly |
| Code | Highlighted, with line numbers |
| Markdown, LaTeX, Word, ODT, EPUB, Jupyter | Rendered with pandoc; can switch to source |
| Excel, CSV | As a table, up to 1,000 rows per sheet |
| PowerPoint, `.doc`, `.xls` and similar | Converted to PDF in the background by WPS or Microsoft Office |

For uploaded documents, models read PDFs and images directly; for Word, Excel and PowerPoint the text is extracted for the model to read, without the images, charts and formulas inside.

</details>

<details>
<summary><b>Dashboard, config and settings</b></summary>

**Dashboard** (面板): quota rings, the 3D star map, what is happening now and who was given what. Remaining quota comes from each vendor's own query command and costs no quota. Click a star to see that model's strengths, default roles, the positions it currently holds and the work it was given recently.

**Config** (配置, top right of the dashboard): everything about "how the work is done", on one page.

- On the left is the model box, one vendor at a time; switch with the arrows or avatars. Pick the default model from a list and change thinking effort with one click.
- On the right: which Claude quota to use, roles, saving and memory, browser and checks.
- **Role constellations** (the Roles tab): each role is a constellation (host, scout, plan, build, review, synthesis, advisor, chores); drag a model's star in and it takes the job, and the order of the lines is the order of succession. Arrangements can be saved as line-ups; "Standard" and "Advisor" are built in.
- Explanations are not printed on the page: hover over an item and the bottom line describes it.
- While Config is open the star map moves to the left: a star lights up when its vendor is connected. Click a star and the model box switches to it.

**Settings** (设置): about the app itself; changes apply at once.

- Start with Windows (installer version only; after boot only the tray icon appears, no window).
- What closing the window does: quit, or minimise to the tray and keep running.
- Default folder for new projects; desktop pet; updates.

**Tray icon**: left-click returns to the main window; right-click offers "Show main window", "Desktop pet" and "Quit".

**StarNexus's own resource use**: click the bar at the bottom left; under the quotas it shows how much CPU and memory StarNexus is using right now, in three lines: interface, backend, model CLIs.

</details>

<details>
<summary><b>Characters and the desktop pet</b></summary>

The avatars in the chat and the full-body art on the dashboard's character page come from the character sheets in [lmy414/ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets); the original character designs are by ZipZipPipe (胖次狐). They are fan works and have nothing to do with the companies. If you do not want them, delete the matching images in `web/avatars/` and avatars fall back to letters.

StarNexus's own mascot was generated by the project author with an AI image tool. It appears as the app icon, on the home page and as the avatar on StarNexus's own messages.

**Desktop pet**: turn it on in Settings and a chibi whale-maid (the small version of the DeepSeek character) stands at the bottom right of your desktop. She is busy when a model is working, paces while waiting for your confirmation, celebrates when a task is done and falls asleep after a long idle. You can drag her around, double-click to return to StarNexus, and right-click for a menu. There are 115 animations in total, from [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet).

</details>

## Safety and limits

- **Your code and questions are sent to the vendors you enabled.** For a project you do not want a vendor to see, disable that vendor in Config first.
- **API keys are not passed to the CLIs by default**, so they cannot bypass your subscription and quietly bill per use.
- **Discussions, reviews and direct answers are read-only**: Claude gets only reading tools, Codex runs in a read-only sandbox, Gemini runs under rules that deny writes and commands, and Qwen Code (used by Qwen, GLM, DeepSeek and Kimi) runs in its read-only mode. All were tested and cannot write.
- **Keys for optional members never pass through StarNexus**: you paste Kimi and DeepSeek keys into Qwen Code yourself, and they are stored in Qwen Code's own settings. StarNexus reads only the model ids and the names of the keys.
- **Qwen Code's built-in "auto memory" is switched off by StarNexus**: after every answer it makes one more model call to organise its memory and only then exits, which is slow and costs extra quota. StarNexus turns it off with a separate settings file of its own and does not change your own Qwen settings.
- **Review labels are honest**: when only one vendor is left and it reviews its own work, that is stated plainly.
- **Roles are arranged by each vendor's general strengths**, not measured on your project. The "good / fair / poor" ratings you give in conversations are summarised on the dashboard so you can adjust.
- **Known issues**: `agy` has [reports of hanging in headless mode](https://github.com/google-antigravity/antigravity-cli/issues/318); StarNexus terminates it after 240 seconds of silence and switches to another model. Projects that need a dev server to compile (Vite, Next and so on) cannot be screenshotted in the background.
- **Windows only.**

## Running from source

Requires Windows 11, Python 3.10+ (with `pyw`) and Git.

```powershell
git clone https://github.com/WindLessRuotian/StarNexus.git
cd StarNexus
cd desktop; npm.cmd install; node node_modules/electron/install.js; cd ..
```

Then double-click `start.cmd`. To see the flow first, double-click `start-demo.cmd` for demo mode, where the answers are canned and no quota is used.

It also runs without Electron by falling back to an Edge window, except that the right panel cannot open sites that forbid embedding. `python -m tribody doctor` checks the vendors' status from the command line.

### Tests and packaging

```powershell
python -m unittest discover -s tests                       # stand-ins exercise the real process, git and HTTP paths; no network, no model calls
powershell -ExecutionPolicy Bypass -File packaging/build.ps1   # builds the installer into dist/
```

After a push to `main`, GitHub Actions tests, builds and publishes a new Release automatically. The third part of the version number is the build number; pushes that change only `.md` files do not trigger it. The first two parts are set in `tribody/__init__.py`.

### Layout

<details>
<summary>What each file is for (the full list is in the <a href="docs/详细说明.md#代码结构">detailed notes</a>)</summary>

| File | Responsibility |
|---|---|
| `tribody/engine.py` | Conversations, queueing, the host and the flow of each approach, undo, conversation compression |
| `tribody/prompts.py` | Prompts for each model, and parsing of the host's instructions |
| `tribody/members.py` | The member registry: who is available, their names, how to install and sign in, what they can do |
| `tribody/bodies.py` | Arguments and event parsing for each CLI |
| `tribody/governor.py` | Status, quota, cooldowns, and who gets the work |
| `tribody/config.py` | Settings and default roles for the two strategies |
| `tribody/router.py` | DeepSeek pre-check, saving the key |
| `tribody/gitops.py` | Snapshots, isolated copies, applying changes |
| `tribody/browser.py`, `browser_mcp.py` | Models operating the built-in browser: tokens, per-site approval, relaying actions |
| `tribody/plugins.py` | Plugins: connecting MCP servers, relaying calls, prompts and secrets |
| `tribody/notes.py`, `skills.py`, `documents.py` | Project notes, skills, the library |
| `tribody/viewer.py`, `preview.py`, `shots.py` | File viewing, project preview, page screenshots |
| `tribody/load.py` | Measures how much CPU and memory StarNexus uses |
| `tribody/server.py` | The local-only API |
| `tribody/demo_cli.py` | Stand-ins for demo mode and tests |
| `web/` | Interface: `app.js`, `sky.js` (3D star map), `pet/` (desktop pet) |
| `desktop/main.js` | Desktop shell: window, built-in browser and its isolation rules, tray, pet window |
| `packaging/` | Packaging scripts |

</details>

## FAQ

**Do I need an API key?**
Not for Claude, GPT or Gemini: they are signed in with your own subscriptions through the official CLIs. Only two optional things need a key: the DeepSeek pre-check (entered in StarNexus, encrypted and stored locally) and Kimi (which you paste into the Qwen window yourself).

**Whose quota do Qwen, GLM and Kimi spend?**
It depends on which key the model uses. Models included in your Qwen plan (Qwen, GLM, the plan's DeepSeek) spend the plan; models you added to Qwen Code with your own key (Kimi, a DeepSeek you added) spend that platform's account balance. When one vendor has models from both sources, the model list in Config marks which is which.

**I enabled Qwen. Why is it not doing anything?**
Optional members do not join the roles automatically after being enabled. Go to Config → Roles and drag it into a role, or mention it with `@千问`.

**Does it work with one vendor missing?**
Yes. A vendor that is not installed or not signed in is skipped, and its work goes to the next in line.

**Will it change my project directly?**
No. Changes are written to an isolated copy first and shown as a change card. They are written to your project only when you click "Apply to project", and nothing is committed to git for you.

**Windows says "Windows protected your PC"?**
The installer is not code-signed. Click "More info", then "Run anyway".

**GPT's remaining quota stays empty?**
Its quota can only be read after it has been used once. Until then it is treated as normal.

**Can I use a school edu account for Gemini?**
Personal sign-in for the Gemini CLI was retired on 2026-06-18; StarNexus now uses the Antigravity CLI (`agy`). The [Antigravity docs](https://antigravity.google/docs/workspace/) say Workspace for Education users aged 18 or over can use the free tier if the school allows it, while the [Workspace help centre](https://knowledge.workspace.google.com/ai/antigravity) says education accounts are not supported. The two contradict each other, so go by what actually happens when you sign in. If your "edu" is the student Google AI Pro plan on a personal Gmail, sign in with that Gmail.

**I used to have the separate "Advisor edition" installed?**
It has been merged into this version, which decides automatically. Conversations and settings from the old Advisor edition are still in `%LOCALAPPDATA%\StarNexus-Advisor`; this version neither reads nor deletes them.

**Where are conversations and settings stored, and how do I back them up?**
In `%LOCALAPPDATA%\StarNexus\data` (when running from source, `data/` in the project). Quit StarNexus and copy the whole folder.

## Acknowledgements

- The ideas of splitting the work, protecting quota and "finished is not the same as passed" come from [TriBody-Agents](https://github.com/AFangTeam/TriBody-Agents) (MIT), which the advisor strategy also draws on. The code was written from scratch and nothing was copied. The main difference: that project is a supervisor console where rule files let agents dispatch work themselves and changes are written straight into the workspace; StarNexus dispatches from the program and puts changes in an isolated copy first.
- Comparing answers anonymously in reviews borrows from [llm-council](https://github.com/karpathy/llm-council); git worktree isolation borrows from [Parallel Code](https://github.com/johannesjo/parallel-code) and [Agetor](https://github.com/alamops/agetor).
- The character art comes from [ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets) (original designs by ZipZipPipe), and the pet animations from [dsh-pet](https://github.com/PC2005-cloud/dsh-pet).

## License

- **Code** is open source under the [MIT License](LICENSE).
- **Character art and pet animations** are provided under CC BY-NC-SA 4.0 (attribution, non-commercial, share-alike) and are not covered by the MIT License. See [`web/avatars/README.md`](web/avatars/README.md) and [`web/pet/README.md`](web/pet/README.md). For commercial use, replace these assets first.
- **The StarNexus mascot images** were generated by the project author and are not under the CC BY-NC-SA license above; how they are licensed is up to the project author.
