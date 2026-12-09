# 15 - UI design inventory

Status: inventory (T64.2), no code changed. Input for T64.3 (overflow at 360 px)
and T64.4 (move the screens to one visual language). Line numbers are as of the
T64.1 commit; they drift with later edits.

Scope: the React UI (`ui/src/index.css`, `ui/src/ui/kit/kit.css`,
`ui/src/ui/*.tsx`, `ui/index.html`) and what is left native in the Android shell
(`android/app/src/main/`).

## a) Visual language

**Decision (default, user decision pending):** the dark holographic palette in
`ui/src/theme.css` plus the T64.0 component kit (`ui/src/ui/kit/`: Base UI
button, Vaul sheet, Sonner message). No new visual language is introduced; T64.4
only moves existing rules onto these names. If the user wants a different look,
it is a change of `theme.css` values, not of the screens.

`theme.css` today: 9 colours (`--interface`/`--accent`, `--bg`, `--panel`,
`--panel-solid`, `--line`, `--text`, `--muted`, `--danger`, `--on-accent`),
spacing `--space-xs/sm/md/lg` (4/8/12/16 px), type `--font-xs/sm/md/base/lg`
(12/13/14/15/16 px), corners `--radius-sm/md` and `--radius` (8/12/14 px),
`--touch` (44 px).

## b) Literal values instead of theme.css variables

`ui/src/ui/kit/kit.css` is clean: every colour, size and radius is a variable
(the only literals are `black` in the primary mix at kit.css:27, which matches
index.css:95, borders/outlines of 1-2 px and the sheet's `85dvh`).

`ui/src/index.css` uses variables for the palette almost everywhere (138
`var(--…)` uses), but spacing, type and corners are still literal (theme.css says
so itself: "Existing index.css rules keep their literal values for now"). Counts
below are `px` values in the relevant properties (borders, widths and icon sizes
excluded); approximate, from a script over the file.

### Colours (15 literals, 10 distinct)

| Literal | Where (index.css) | Proposal |
|---|---|---|
| `#01141a` | 97 (.btn-primary), 667 (.talk-active) | `var(--on-accent)` (same value) |
| `#3ef2a8` | 172 (.conn-connected dot), 494 (.tool-done) | **new `--ok`** (= `PHASE_COLOR.speaking`) |
| `#f0a93c` | 177 (.conn connecting dot), 290 (.svc-dot), 491 (.tool-started) | **new `--warn`** (= `PHASE_COLOR.thinking`) |
| `rgba(255,255,255,.04)` | 105 (.btn-ghost) | **new `--fill`** `rgba(255,255,255,.05)`, round .04 up |
| `rgba(255,255,255,.05)` | 622 (input) | `var(--fill)` |
| `rgba(0,0,0,.55)` | 684 (.drawer-backdrop) | **new `--scrim`** `color-mix(in srgb, var(--bg) 60%, transparent)`, also for kit.css:85 (.kit-sheet-overlay already uses that mix): one scrim for both dialog kinds |
| `rgba(1,6,12,.55)` | 918 (.chat on wide screens) | `color-mix(in srgb, var(--bg) 55%, transparent)` (it is `--bg`), no new variable |
| `#ffc9c9` | 891 (.form-error text) | `var(--text)`, as .notice (501) and .kit-message (kit.css:42) do on the same danger tint |
| `rgba(0,0,0,.5)`, `rgba(0,229,255,.025)` ×2 | 49-50 (body::after vignette/scanlines) | the scanline is `--interface` at 2.5 %: `color-mix(in srgb, var(--interface) 2.5%, transparent)`; the black vignette stays literal (decoration, not a theme colour) |

Mix ratios also vary for the same job: accent tints at 14/16/18/22/25/30/35/45/60/70 %
and danger tints at 14/16/40/45/50/60 % (e.g. danger borders 40 % at 1032, 45 % at
509, 50 % at 468 and 1109, 60 % at 101). Proposal: three named steps only where
the job is the same (background tint 14 %, border 45 %, selected 30 %), written
as `color-mix` with the variable; glows and the orb keep their own ratios.

Outside CSS: `ui/src/scene/phaseStyle.ts:10-16` (`PHASE_COLOR`, five hex values),
`ui/src/scene/Core.tsx:134-135` (`#19c4c4`, `#c9fdff`), `ui/src/scene/Particles.tsx:95`
(`#00e5ff`). The scene colours are 3D shader inputs and may stay in code; only
`--ok`/`--warn` should share values with `PHASE_COLOR` (see c1).

### Type (39 literals)

| Literal | Count | Proposal |
|---|---|---|
| 12px | 10 | `--font-xs` |
| 13px | 9 | `--font-sm` |
| 14px | 5 | `--font-md` |
| 15px | 5 | `--font-base` |
| 16px | 6 | `--font-lg` (input 625 and select 973 must stay >= 16 px: iOS zoom) |
| 11px | 2 (484 .tool, 1111 .notification-urgent) | round to `--font-xs` (chips, +1 px) |
| 17px | 1 (566 .confirm-summary) | **new `--font-xl: 17px`** |
| 22px | 1 (818 connect/Core/update brand) | **new `--font-2xl: 22px`** |

### Spacing (about 120 literals in padding/margin/gap/inset)

| Literal | Count | Proposal |
|---|---|---|
| 4 / 8 / 12 / 16 px | ~80 | `--space-xs/sm/md/lg` |
| 2px | 5 (485, 732, 1017, 1066 ×2) | **new `--space-2xs: 2px`** |
| 6px | 15 (e.g. 150, 234, 266, 477, 502, 614, 707, 873, 878, 1094, 1107) | round to `--space-sm`, except .drawer-head (707) and .app-menu-list (234), where 6 px aligns the 44 px icon button / the 10 px inner corner: keep there as `calc(var(--space-xs) + 2px)` or accept 8 px. Preference: round (one value less) |
| 10px | 13 (e.g. 445, 506, 582, 608, 631, 729, 741, 967, 1010, 1013, 1030) | round to `--space-md` |
| 13px | 1 (445 .msg) | `--space-md` |
| 14px | 7 (431, 503, 540, 550, 619, 718, 721) | `--space-lg` (one page gutter: conversation, drawer body, confirm card) |
| 18 / 20 / 24 px | 3 (1067, 811 ×2) | **new `--space-xl: 24px`** for the connect card (811); 18 → `--space-lg` |
| 28px | 3 (904, 911, 1030) | 904/911 (wide layout) → `--space-xl`; 1030 is a list indent for bullets, keep |

### Corners (15 literals)

| Literal | Where | Proposal |
|---|---|---|
| 12px | 74 (.btn), 620 (input), 760 (.segmented), 968 (.select), 1031 | `--radius-md` |
| 8px | 1056 (.dev-count), 1108 (.notification-urgent) | `--radius-sm` |
| 10px | 248 (.app-menu-item), 889 (.form-error) | 248 → `--radius-sm` (inner corner of a 14 px list with 6 px padding); 889 → `--radius-md` (like inputs) |
| 50% | 168, 289, 357, 389, 641 | shape (circle), not a token: keep |
| 999px | 486 (.tool) | shape (pill): keep, or `--radius-pill` if more pills come |

**New variables in total: 8** (`--ok`, `--warn`, `--fill`, `--scrim`,
`--font-xl`, `--font-2xl`, `--space-2xs`, `--space-xl`; the colours are values
the UI already shows, so the palette stays the same). Everything else rounds to an
existing name; the visible change is at most 2 px.

## c) Component inconsistencies

1. **Two accent colours (the main "different colour" complaint).** `--accent`
   is overridden per assistant phase on `.app` (`ui/src/App.tsx:485,500`,
   values `ui/src/scene/phaseStyle.ts:10-16`: idle `#12908f`, listening `#19d8d2`,
   thinking `#f0a93c`, speaking `#3ef2a8`, awaiting_confirm `#c17bff`). Everything
   rendered inside `.app` (top bar, chat, confirm card, **all drawers/settings
   panels**) takes the phase colour; everything outside it (connect screen
   App.tsx:469-479, Core and update screens `ui/src/ui/CoreScreen.tsx:14`,
   `ui/src/ui/UpdateScreen.tsx:14`, messages `ui/src/main.tsx:27`) uses
   `#00e5ff`. So the same `.btn-primary` is cyan on the connect screen, dark
   teal in settings at idle, and purple/amber if a panel is open while a confirm
   or a turn is running; `.conn` green/amber dots reuse the speaking/thinking
   phase colours. Proposal: phase colour only for the stage (orb, phase label,
   talk button); controls (buttons, focus ring, menu, drawers) use
   `--interface`. Needs a separate variable (e.g. `--phase`) — a product look
   change, so **user decision** in T64.4.
2. **Two button implementations with the same look:** `.btn` family
   (index.css:70-112, used by ~45 buttons in 14 files: AppMenu, Composer,
   ConfirmCard, ConnectScreen, DevPanel, MemoryPanel, NamesPanel,
   NotificationsPanel, Panels, PermissionsPanel, ServiceIndicator, VersionPanel,
   VoicePicker, App.tsx) and kit `Button` (kit.css:8-35, used only by
   CoreScreen.tsx:25 and UpdateScreen.tsx:34). Values are duplicated by hand;
   `.btn-danger`/`.btn-ghost`/`.btn-icon` have no kit variant yet.
3. **Two dialog patterns:** the hand-built right-side drawer
   (`ui/src/ui/Panels.tsx:29-39`, index.css:680-722, own backdrop
   `rgba(0,0,0,.55)`) for every panel, and the kit's Vaul bottom sheet
   (`ui/src/ui/kit/Sheet.tsx`, kit.css:80-113, backdrop `--bg` 60 %) which no
   screen uses yet. Pick one for T64.4 (sheet on phones fits the kit decision).
4. **Destructive confirm buttons differ:** delete/forget is `btn-danger` in
   MemoryPanel.tsx:42, NamesPanel.tsx:83 and ConfirmCard.tsx:63/77, but
   `btn-primary` (filled accent) for the same kind of question in
   NotificationsPanel.tsx:106 and DevPanel.tsx:74.
5. **Three "card/box" styles for messages:** `.notice` (index.css:501-519,
   danger tint, 14 px text), `.kit-message` (kit.css:42-60, same tint, 14 px,
   different paddings), `.form-error` (index.css:886-893, 16 % tint, no border,
   10 px corners, pink text). Same job (an error to read), three looks.
6. **Panel classes borrowed by name:** Names, Permissions, Notifications and Dev
   panels reuse `.memory-section/.memory-list/.memory-entry/.memory-actions`
   (e.g. PermissionsPanel.tsx:63-72, NamesPanel.tsx:60-97,
   NotificationsPanel.tsx:71-123) and `.history-meta`. Works, but a change to the
   memory panel changes four panels; rename to a neutral list/entry class in T64.4.
7. **Type scale drift:** headings are 13 px uppercase (.confirm-card h2, 559),
   15 px (.memory-section h3, 1002), 16 px (.drawer-head h2, 713), 16 px
   (.core-screen-title, 840) and 22 px (brand, 818) — no shared heading style.
8. **Inline style:** one only, the phase accent (App.tsx:500); no other screen
   bypasses the CSS.

## d) Native parts left in the Android shell

| Part | Where | Fits theme.css? |
|---|---|---|
| Window background | `res/values/themes.xml:3,21` `shadow_background #05070D` | **No** — `--bg` is `#01060C`. Shows behind the WebView before the page paints, in the system splash (Android 12+, no `windowSplashScreen*` set) and behind the transparent bars. Close, but a visible shift; should be `@color/ui_bg` |
| Accent | `themes.xml:4,22` `shadow_accent #4FC3F7` | **No** — light blue, not `--interface #00E5FF`. Used by native widgets (edge glow of the error panel's ScrollView, text-selection handles) |
| Launcher icon | `res/mipmap-anydpi/ic_launcher.xml:3`, `res/drawable/ic_launcher_foreground.xml:12,14` | Background `#05070D`, ring `#4FC3F7`, core `#E6EDF7`: the old palette. Brand asset — change only with the user (**user decision**) |
| Status/nav bars | `themes.xml:23-24` transparent; `MainActivity.kt:619-626` pads the root with the insets | Bars show the window background (`#05070D`), not the page; no light/dark icon setting (dark theme default: light icons, fine) |
| WebView background | `res/layout/activity_main.xml:10-13`, no `setBackgroundColor` in `MainActivity.kt` | **Risk: white flash.** A WebView paints white until the first frame; nothing sets it transparent or to `--bg` |
| MISSING_UI / LOAD_FAILED panel | `activity_main.xml:21-80`, colours `themes.xml:10-18`, `res/drawable/bg_error_card.xml`, `res/drawable/bg_button_primary.xml` | **Yes** — `ui_*` colours copy theme.css (comment at themes.xml:7-8 still says index.css :root). Small drifts: brand 18 sp vs 22 px (index.css:818), button min height 48 dp vs `--touch` 44 px |
| System permission dialogs | `MainActivity.kt:150,180,339` (`requestPermissions`) | System-drawn, follow the phone's theme; cannot be styled. Fine |
| Notification channels, shortcuts | `Notifier.kt:32-41`, `res/xml/shortcuts.xml` | Names only; no colour set on notifications (`ic_stat_shadow` is white, as required) |

## e) Overflow candidates for T64.3 (360 px wide)

Usable width at 360 px: connect card 288 px (360 − 2×16 page − 2×20 card,
index.css:801,811); confirm card 304 px; drawer full width minus 2×16.

`ui/index.html:5` viewport is `width=device-width, initial-scale=1.0,
viewport-fit=cover` with no zoom lock: fine. Android's font scale reaches the
WebView (no `textZoom` set): test at 1.3× as well.

| Rule | Risk | Content |
|---|---|---|
| `.notice` (501-515): flex, `p { flex: 1 }` without `min-width: 0` or `overflow-wrap` | high | a notice with an address or long word widens the chat |
| `.band` (521-527) no `overflow-wrap` | medium | PC band, long host/device names |
| `.hint` (788-793) and `.connect-card label` (872-875) no `overflow-wrap` | medium | connect hints with example URLs, long addresses typed into the form error |
| `.form-error` (886-893) no `overflow-wrap` | medium | errors that quote an address |
| `.confirm-meta` (569-578): flex `space-between`, no wrap, no `min-width: 0`; `.confirm-tool` monospace | high | long tool names / device names in a confirm card |
| `.confirm-actions` (579-588): `1fr 1fr` (min auto), 52 px buttons, 16 px | medium | button labels longer than ~140 px |
| `.tool` chips (483-489) no `overflow-wrap` | medium | long tool names: chip min-content is the whole name |
| `.svc-item` (314-319): flex, items without `min-width: 0` | low | service reasons (list capped at 320 px) |
| `.drawer-head h2` (710-714): `flex: 1` without `min-width: 0` | low | long panel titles (fixed today) |
| `.token-row` / `.composer-text` inputs (876-879, 612-615) no `min-width: 0` | low | input intrinsic width plus the button at 288 px |
| `.history-meta` (736-739) inside `.memory-entry p` | low (parent wraps) | status after a long device name, NamesPanel.tsx:72 |
| `.version-info` (263-276): `auto 1fr` with `16px` column gap | low | long version/build strings (dd wraps, dt does not) |
| `.app-menu-item` (242-255) no `overflow-wrap` | low | menu entries with counts |
| `.conn`, `.brand-probe` `white-space: nowrap` (156, 224) | handled | ellipsis / measured guard (T16.3, T51.3) |

Already safe: `.msg p`, `.history-item p`, `.memory-entry p`, `.version-info dd`,
`.notification-title strong`, `.dev-pattern strong`, `.confirm-remember`,
`.core-screen`, `.kit-message`, `.kit-sheet` (all `overflow-wrap: anywhere`).

## f) Suggested order for T64.4

1. **theme.css first:** add the new variables (`--ok`, `--warn`, `--fill`,
   `--scrim`, `--font-xl`, `--font-2xl`, `--space-2xs`, `--space-xl`); no
   visible change.
2. **Colour literals in index.css** (15, table b): one small commit, near zero
   visual change; `#ffc9c9` → `--text` is the only visible one.
3. **Accent split (c1)** after the user's answer: `--phase` for the stage only,
   controls on `--interface`. Biggest visible gain for the complaint.
4. **Buttons:** `.btn` family onto the kit `Button` (add danger/ghost/icon
   variants in kit.css), then fix the destructive-confirm mismatch (c4).
5. **Messages/errors:** `.notice` and `.form-error` onto the `.kit-message` look (c5).
6. **Type, spacing and corner literals** in index.css, section by section in
   file order (buttons → layout → chat → confirm → composer → drawers → connect
   → panels), one commit per section so screenshots can be compared.
7. **Dialogs:** decide drawer vs kit sheet (c3), then rename the borrowed
   `.memory-*` classes (c6).
8. **Android shell (small, separate):** window background → `ui_bg`, accent →
   `ui_accent`, WebView background set to `--bg` before load (white flash), fix
   the stale comment; launcher icon only with the user.

T64.3 (overflow) can run before or alongside step 6: the high-risk rows in (e)
are one-line fixes (`min-width: 0`, `overflow-wrap: anywhere`).
