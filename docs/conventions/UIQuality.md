# VROOM UI Design Guide — "human-ready, not junk"

This is the one guide for how VROOM looks and behaves. Every UI rule lives here; when a rule
and a screen disagree, the screen is wrong. `DesignSystem.md` is the companion *inventory*:
which components and tokens exist and how to import them. This doc says how to use them and
what a reviewer blocks on.

CI runs type-check, lint, the unit suite, a build, and the Chromium e2e project with axe. All of
that proves a page **compiles** — none of it proves quality. A page can be green and still be
ugly, unusable on a phone, inaccessible, or missing the states a real user hits. Treat this guide
as blocking, the same way you treat a failing test.

## The guiding philosophy

> **A calm ledger for your car. The numbers are the hero, the chrome stays quiet, and every
> theme is the same app.**

VROOM answers "what does this car really cost me?", often on a phone in a parking lot. Each
screen should let someone glance, trust the number, and act with one thumb.

## Core principles

1. **Numbers first.** Money, distance and dates are the content. Give them weight
   (`font-semibold`/`font-bold`, right-aligned in lists) and give labels the muted voice. Never
   decorate a number until it is hard to read.
   **One hero per screen.** A page leads with at most one hero figure (`HeroFigure`): the answer
   to the page's question, with its comparison in the meta voice beside it. Counts ("3 vehicles")
   are description text, not stat tiles.
2. **Quiet chrome.** One primary action per view. Everything else is `outline`, `ghost` or a
   link. Borders and muted surfaces separate content; heavy shadows, gradients and colour
   blocks do not.
3. **Phone first, desktop wider.** Design at 375px, then let the layout breathe. A desktop-only
   affordance (hover, wide tables) always has a mobile equivalent.
4. **Tokens, not colours.** A screen is painted only with theme tokens, so all four accents in
   light and dark work without a second thought. If it only looks right in Amber light, it is not
   done.
5. **Every state is designed.** Loading, empty, error and populated are four screens, not one,
   and every action gives success feedback.
   The empty state is where a new user decides whether the app is worth it.
6. **Compose, don't reinvent.** Use the kit. A new pattern goes into the kit and `/dev/gallery`
   first, then into the route.
7. **Accessible by construction.** Real labels, real buttons, real focus. axe clean is the floor.

## Layout and spacing

Tailwind's 4px scale is the only spacing scale. Match the neighbours; don't invent values.

| Use | Value |
|---|---|
| Between page sections | `space-y-6` |
| Inside a card / between form fields | `space-y-4` (dense groups `space-y-2`) |
| Inline groups (icon + text, button rows) | `gap-2` / `gap-3` |
| Grids of cards or stat tiles | `gap-4` (`gap-6` at `lg:` when cards are large) |
| App shell page padding | `px-4 sm:px-6 lg:px-8 py-6` |
| Card padding | from the primitive (`py-6` on Root, `px-6` on Header/Content); override only for dense tiles (`StatCard`: `p-4 sm:p-6`) |

- **Page width.** Forms use `FormLayout` (centred, `max-w-2xl`). List, detail and dashboard
  pages are full-width inside the app shell.
- **Breakpoints** are Tailwind defaults: `sm` 640, `md` 768, `lg` 1024. Navigation switches from
  the phone top bar + bottom bar to the desktop top pill nav at `lg`. Write the base (mobile) classes first
  and add `sm:`/`lg:` overrides — never the reverse.
- **Grids collapse.** Stat tiles are 2-up on mobile and up to 4-up at `lg` (`StatCardGrid`).
  Three single-value tiles share one card of three rows below `sm` and sit 3-up from `sm`;
  two-value tiles take a row each below `sm` and put their two figures side by side from an 18rem
  tile.
  Side-by-side cards stack below `lg`.
- **Radius** comes from `--radius` (`rounded-md` controls, `rounded-lg`/`rounded-xl` cards).
  `rounded-full` is for avatars, pills, carousel arrows and the bottom bar's raised + only.
- **Reserve space** for anything that arrives late (badges, charts, counts) so nothing jumps.
- **No photo, no image area.** With no photo, a card shows no image area; a placeholder band is
  decoration.
- **Lists are rows.** Like items (vehicles, expenses, reminders) are rows divided inside one card
  (`divide-y`, `py-3`), not a card each. A carousel is only for photos.
- **Order of a screen:** the answer, what needs the user, the breakdown, history, details. Details
  and reference data go behind one disclosure.
- **Four screens at 375, about three at 1280.** A page or tab fits in about four phone screens
  and about three desktop screens. Lead with the numbers people come for, then group secondary
  content behind a disclosure that is closed below `lg` (Analytics → Fuel & charging uses
  `ChartGroup`), or move it to its own tab. A group nested in another stays closed at every
  width (`collapsed`). Don't repeat another tab's charts; link to that tab instead.

## Typography

VROOM ships two self-hosted fonts, so it needs no font service and works offline. Hanken Grotesk
(`--font-ui`) is the body face. Barlow Condensed (`--font-fig`, bold only) is for figures, page
titles and the wordmark. Both files live in `frontend/static/fonts/` and are declared in
`frontend/src/lib/theme/fonts.css`, with metric-matched fallbacks so text doesn't shift while
they load. Don't add another family. Hierarchy comes from size and weight, not from new families
or colours.

| Role | Classes |
|---|---|
| Hero figure (one per screen, via `HeroFigure`) | `text-4xl font-bold tracking-tight tabular-nums`, `lg:text-5xl` |
| Page title, top-level page (`PageHeader variant="display"`) | display face, `text-4xl font-bold leading-none uppercase`, `lg:text-5xl` |
| Page title, form or sub-page (`PageHeader`, default) | `text-3xl font-bold tracking-tight` |
| Page description | `text-muted-foreground` (base size) |
| Card title | `Card.Title` as-is (base size, `font-semibold`) |
| Section title outside a card | `text-lg font-semibold` |
| Body, form labels, table cells | `text-sm` |
| Meta, captions, helper text | `text-xs text-muted-foreground` |
| Key figure (stat tile, secondary total) | `text-2xl font-bold` (`text-xl` in dense lists) |
| Row primary (merchant, reminder name) | `text-sm font-medium` |

- One `<h1>` per page, rendered by `PageHeader`. Don't hand-roll one, and don't put an icon in
  it — icons belong on cards and nav, not the page title.
- **Which title style.** A top-level page, one you reach from the nav (Dashboard, Expenses,
  Garage, a car, Analytics, Reminders, Insurance, Trips, Assistant, Settings, Admin),
  uses `variant="display"`: it carries the brand. A form or a sub-page (add or edit anything,
  and every Settings section: Account, Look and units, Your data, Connections, AI helpers,
  Backups and storage) uses the default, through `SettingsPageHeader`.
  `page-title-style.test.ts` checks both lists.
- **Settings is a hub.** `/settings` lists the sections with a one-line summary of each, and
  every section is its own route under `/settings/<section>`. From `lg` the list stays on the
  left beside the open section; below `lg` the hub is the list and a section has a back button.
  The search above the list finds any setting by name or synonym
  (`settings-search-index.ts`); a new setting gets an entry there and an `id` to land on.
- **Title by noun.** The title names the page ("Garage", "Analytics"). Counts and the current tab
  go in the description or the tabs, never in the `h1`.
- **No label above the title.** `PageHeader` has no eyebrow. Put what an eyebrow would say
  ("Last updated…", the car and date of an entry) in the description.
- **One name per car.** Use `getVehicleDisplayName` (the nickname, or year, make and model) for
  the name and `getVehicleMetaName` for the year/make/model line under a nicknamed car. Don't
  build either by hand.
- Headings go in order (`h1` → `h2` → `h3`); pick the level by structure, the size by the table.
- Nothing smaller than `text-xs`, and nothing a user must act on at `text-xs`.
- Numbers in columns use `tabular-nums` so they line up.

## Colour and theme tokens

VROOM ships one palette in light and dark with four accents. Their ids (used by the
`themePreference` setting) are `default` (labelled Amber), `vermilion`, `electric` and
`racing-green`. An accent changes only `--accent`, `--accent-ink` and `--needle`. Ids of the older
themes still resolve: `canonicalThemeId()` in `frontend/src/lib/theme/theme-ids.ts` maps each old
theme family onto one of the four accents. The token table and the role of each token live in
`DesignSystem.md` → *Design tokens*.

- **Only tokens.** `bg-*`/`text-*`/`border-*` from the token set. No hex, `rgb()`, `gray-*`,
  `white`, `black` or other palette classes in components or `app.css`.
  `no-theme-clashing-colors.test.ts` catches `bg-`/`text-`/`border-` palette classes in `.svelte`
  files and `rgb()`/`hsl()`/hex literals in `app.css`; reviewers catch the rest (other prefixes
  such as `ring-`/`fill-`/`from-`, arbitrary values like `bg-[#fff]`, classes built in a `.ts`
  file, named CSS colours).
- **Contrast is WCAG 2.1 AA in every theme and both modes.** Text ≥ 4.5:1 against its surface;
  large text (≥ 24px, or ≥ 18.66px bold) and meaningful non-text UI (icons that carry meaning,
  input borders, focus rings) ≥ 3:1.
- **Know what is gated.** `theme/__tests__/theme-contrast.test.ts` gates, in every theme and
  both modes: the text pairs at 4.5:1 (foreground/background pairs plus `primary`,
  `destructive`, `success`, `warning` and `chart-5` on their surfaces); `text-primary`,
  `text-warning` and `text-chart-5` on their own `/10` tint over `background` and `card` at
  4.5:1; and `chart-1`…`chart-8` on `card`, and as an icon on their own `/10` tint, at 3:1. axe
  in e2e checks text contrast on real pages, not non-text contrast. Nothing gates `border`,
  `input` or `ring` yet, so the reviewer checks those by hand: `border`/`input` are below 3:1 in
  nearly every theme, and `ring` is below 3:1 in Default light. So a border alone never marks a
  control or its state, and a focus ring keeps its 3px width.
- **Opacity eats contrast.** `text-foreground/60`, primary text on a `bg-primary/10` tint, and
  `text-muted-foreground/70` are the usual ways a screen fails AA. Use text tokens as-is.
- **Status colours mean status.** `text-destructive` for errors and deletes, `text-warning` for
  "needs attention", `text-success` for "all good". Pair each with an icon or a word — colour is
  never the only signal.
- **Chart colours are for marks and icons.** `chart-1`…`chart-8` are gated at 3:1; never use them
  for new text. Warning states (warnings, offline and pending, conflicts, "due soon") use
  `warning`, never `chart-5`. Two still colour a few words and are gated as text at 4.5:1:
  `text-chart-5` (the Enhancement category badge) and `text-chart-2` (the payment planner, fuel
  stats, and the "good" / "synced" states that are still on it). Prefer `text-warning` /
  `text-success`.
  Category colours come from `getCategoryChartColor` (`utils/chart-colors`) and
  `getCategoryBadgeClasses` (`utils/expense-helpers`), so a category is the same colour in every
  chart and badge.
- **Cost buckets have fixed tokens:** ownership `chart-3`, fuel and charging `chart-1`, upkeep
  `chart-2`, from `COST_BUCKET_COLOR_TOKENS` and `costBucket()` (`utils/cost-bucket`), so a split
  bar, a vehicle split and Analytics agree. Ownership is every `financial` and `regulatory`
  expense; `backend/src/shared-cost-groups.json` is the one table every grouping is tested
  against.
- **Row icons are neutral** (`bg-muted text-foreground`); a row's category is a word in its meta
  line, not a tint.
- **A theme is a palette, not a layout.** Theme work changes tokens only. A component never
  branches on the theme id.

## Components

The inventory and import paths are in `DesignSystem.md`. The usage rules:

### Buttons
- **One primary (`default`) button per view or dialog.** Secondary actions are `outline`;
  tertiary and toolbar actions are `ghost`; actions that navigate use `href`.
- `destructive` is for the final confirm of a delete inside `ConfirmDialog` — not for the button
  that opens it.
- **Cancel, and every other "leave without saving" action, is `outline`**, on every form and in
  every dialog. Never `link`: its accent ink is red in the default light theme, the same red as
  Delete and error text, so a Cancel in it reads as a warning and is easy to mis-tap near Delete.
  `link` is for an inline action that moves things forward, such as "Mark serviced" on a due
  reminder. `outline` has no fill of its own, so a button drawn over a photo or another
  non-surface background sets its own for both modes (`bg-background dark:bg-background`, which `button-override-hazards.test.ts` enforces).
- Mobile primary actions are `size="lg"` (40px) or full-width. A page's primary action is the
  primary button in `PageHeader` at every width; the bottom bar's raised + is always Add expense.
  From `lg` up nothing fixed covers page content at rest: form action bars are sticky below `lg`
  (with bottom padding to clear them) and a normal row at the end of the form from `lg`.
- Icon-only buttons are `size="icon"` or larger and always have an `aria-label`. On touch layouts
  use `icon-lg` or pad the hit area to 40px.
- Labels are verbs in sentence case: "Add expense", "Log fill-up", "Import CSV". While a mutation is
  in flight the button is disabled and shows a spinner. That rule is for submits; expense
  create, edit and delete are optimistic instead (see *Interaction quality*).
- A Retry button that reloads data or re-sends queued work stays focusable while it runs: use
  `aria-disabled` with a spinner, and ignore a second press in its handler. A `disabled` button
  drops keyboard focus to the page.

### Forms
- Wrap form pages in `FormLayout`. One column on mobile; two columns only for short paired fields
  (date + amount) at `sm:` and up.
- Every field has a visible `Label for=`. Required fields carry ` *`; optional fields say
  "(optional)". A prefilled chip (the expense form's vehicle and date) is the one exception: its
  value is the visible text, its `sr-only` label names it, and the value is read with that name.
- Validation errors render under the field with `FormFieldError`, wired by `aria-describedby`
  and `aria-invalid`. Validate on submit and on blur, not on every keystroke.
- After a failed submit, move focus to the first invalid field in DOM order, so keyboard and
  screen-reader users land on what needs fixing instead of staying on Save. Focusing the field
  is enough: its wired error is announced with it. Move focus after the errors have rendered,
  to the element that carries `aria-invalid` and `aria-describedby` (the trigger, for `Select`
  and `DatePicker`). A single-choice chip row is a `role="radiogroup"`, so the group takes
  `tabindex="-1"`, `aria-invalid` and the error's `aria-describedby` (`CategorySelector`).
  `focusFirstProblem` in `utils/focus.ts` does this; the expense, vehicle,
  policy and odometer forms use it. New forms do this; other existing forms adopt it form by form,
  and a PR that changes a form for another reason isn't blocked on it.
- Use the right control: `DatePicker` for dates, `Select` for a short fixed list, a radio row of
  chips for a handful of one-word choices (expense category), `Switch` for settings that apply
  instantly, `Checkbox` for choices saved with a form.
- Inputs set `inputmode`/`type` so phones show the right keyboard (`decimal` for money and
  volume, `numeric` for odometer).
- **Frequent forms are quick forms.** The field people always fill (Amount) is first and focused
  on open. Fields with a sensible default are prefilled: the vehicle from the last entry and the
  date as today, both shown as chips, and the category from that vehicle's last entry, selected
  in its chip row. Optional fields sit under one "More details" disclosure, open when editing or
  when a field inside it is invalid. Add expense is the reference.
- Long forms keep Save/Cancel reachable (a sticky bar at the bottom on mobile), and that bar
  never covers the last field: pad the form by the bar's height.
- **One save model per page.** Settings that apply instantly need no Save button; when a page
  needs one, it shows only while something is unsaved and is never fixed from `lg` up.
- **One control per setting.** When a value can be set in two places, one of them is read-only
  and says where to change it. Within one sheet, every field saves the same way.

### Cards
- A card is one topic: title, optional description, content, optional footer action.
- Nest cards at most one level deep.
- A clickable card is a real link (an `<a>` on the title or a stretched link), never
  `role="button"` on a container that holds other buttons: put the link on the title and stretch it
  over the card (`after:absolute after:inset-0`), keeping other buttons above it.

### Charts
- Always through `AppLineChart`/`AppBarChart`/`AppPieChart`/`AppAreaChart` or `ChartCard`, so
  loading, empty and error are handled.
- Every chart has a title, a one-line description of what it shows, axis values formatted by
  `utils/formatters` (currency, units), and a legend or direct labels when there is more than one
  series.
- One unit per axis. Two measures with different units are two charts, not two series on one
  axis.
- Neighbouring chart slots (`chart-1`…`chart-8`) in every theme and mode stay at least ΔE 15 apart
  (OKLab ×100) and ΔE 8 apart under simulated protanopia, deuteranopia and tritanopia;
  `chart-palette.test.ts` fails a theme that drifts.
- A chart is never the only way to read a number: pair it with a stat tile, a ranked list with
  values (as the Cross-vehicle cost bars do), or a table.
- Every chart can be read without seeing it: the wrappers give the plot a `role="img"` summary
  (range, highest, lowest), one tab stop where the arrow keys step through the buckets with the
  tooltip text read out, and a Chart/Table toggle whose table uses the tooltip's formatters.
  A single-value gauge (`Dial`) needs only a label that gives its value and its range ("on a
  0 to 80¢ scale"). `e2e/chart-a11y-inventory.spec.ts` guards this rule: it opens every chart
  view and fails if a chart card or gauge misses any of it. A new chart view goes in its `VIEWS`
  list.
- Every chart card carries one plain-language insight sentence under the chart ("Highest:
  August, $812"). Cost charts default to running costs, with ownership as a toggle or a separate
  series.
- On mobile, charts are full width with few enough x-axis ticks to stay legible; no horizontal
  scrolling.

### Dialogs, sheets and toasts
- `Dialog` for short focused tasks; anything longer than one phone screen becomes a page.
- A dialog does one job. It doesn't repeat a list the page behind it already shows; it links to it.
- Destructive confirms use `common/ConfirmDialog.svelte`, which names what will be deleted and
  its cascade. Native `confirm()`/`alert()` are banned (`no-native-dialogs.test.ts`).
- Dialogs trap focus, close on Escape, return focus to the trigger, and have a visible title.
- A dialog never grows past the viewport: the base `DialogContent` caps its height at the dynamic
  viewport and scrolls inside. Its primary action stays reachable at 200% zoom and on a landscape
  phone: when the body can scroll, pin the action row with
  `sticky -bottom-6 -mx-6 -mb-6 bg-surface px-6 pt-3 pb-6`, as Share year, Back up now and
  Payment planner do.
- Toasts (`appStore.addNotification`) confirm an action or report a failure. They are never the
  only place important information appears, and an error toast says what to do next.

## States

Every view that loads or mutates data handles all of these:

1. **Loading** — a `Skeleton` shaped like the content (or a spinner inside the control that
   triggered the work). Never a blank flash or a layout that jumps when data arrives. The app
   shell never waits on the network: for a returning user, navigation and the page render at once
   from the remembered user while the session is checked, and only content areas show skeletons.
   A skeleton has the content's shape (on the Dashboard: the hero line, a split bar, three rows)
   and reserves every line, so CLS stays 0.
2. **Empty** — `EmptyState` (`#lib/components/common/empty-state.svelte`) with an icon, a
   sentence-case title that says what's missing, one line on why it matters, and the primary
   action that fills it. NOT a bare "No data". `/reminders` is the reference.
   With no vehicles, every page whose content needs one shows the no-vehicle `EmptyState` with
   Add vehicle as its action (`/trips` is the reference). Don't render zero-value stat tiles,
   filters or charts over no data. While an empty state shows its action, the page shows no second
   button for the same action under another label.
   Inside a settings page, an empty section is one muted line, not a full `EmptyState` card.
   Sections that can't have content in the current mode are hidden.
3. **Error** — a visible, recoverable message, never a silent `catch {}` that leaves the user on
   a spinner. `handleErrorWithNotification` is the shared path: it toasts via
   `appStore.addNotification` and logs to console only under `import.meta.env.DEV`. Where the view
   can retry, show a Retry button in place of the content.
   A load failure is shown once, where the content would be: the inline error with Retry. Don't
   also toast it; log it with `logLoadFailure`. Toasts are for the result of an action the user
   took and for background work with no place on screen.
   That inline error is `common/LoadErrorCard.svelte` (`compact` inside dialogs and cards): it owns
   the alert role, the busy Retry and where focus goes after a retry. Don't hand-write an error
   and a Retry or Try again button; `no-hand-written-load-error.test.ts` guards this, and lists
   the load errors still to convert.
   A card that loads several sections shows one `LoadErrorCard` for all of them, whose Retry
   reloads only the sections that failed, so the card keeps one primary action (the policy card
   lifts `loadError` from its documents and claims sections).
4. **Populated** — the happy path, including edge sizes: one item, many items, long names, large
   amounts, zero amounts.
5. **Success** — every mutation gives feedback: a success toast or a visible change (the row
   appears, the value updates). A click that does nothing visible reads as broken.

Partial data counts too: a vehicle with expenses but no fill-up volumes must say what is missing
on the fuel views, not show an empty chart. If a PR adds a data view and you can't point to every
state, it's not done.

## Motion

Motion explains a change; it never decorates.

- Durations: `duration-200` for hover, press and colour; `duration-300` for panels, sheets and
  accordions. Nothing over 500ms.
- **Chart entry is at most 400 ms**, wrapped in `motion-safe:`, and data is readable on the first
  frame; under reduced motion there is no entry at all.
- Animate colour, opacity and transform (`transition-colors`, `transition-opacity`,
  `transition-transform`). New code avoids `transition-all`, which also animates layout.
- No motion on page load beyond chart entry and the skeleton pulse. No looping animation outside
  a loading state.
- **Respect reduced motion.** New animation is wrapped in `motion-safe:` (or switched off with
  `motion-reduce:`); anything that moves more than a few pixels has a no-motion path.
- Hover effects are enhancements: nothing is reachable only on hover, and scale-on-hover is
  desktop-only (`sm:hover:`).

## Accessibility

Target: **WCAG 2.1 AA**, axe clean at `wcag2a`/`wcag2aa`/`wcag21a`/`wcag21aa`.

`e2e/pwa.spec.ts` (`A11Y_ROUTES`) runs `@axe-core/playwright` over every route it lists, and
`e2e/expenses-a11y.spec.ts` covers the expense table's interactive states. It is a ratchet, not a
gate: each route carries a list of rule ids it already violates (all currently empty) and fails
only on an id not on its list. A new route gets an `A11Y_ROUTES` entry. Everything else is yours to
verify by hand:

- **Names.** Every interactive control has an accessible name (visible `<label for>`,
  `aria-label`, or text content). Icon-only buttons MUST have `aria-label` (see profile's
  `aria-label="Edit display name"`). When a control has visible text, its `aria-label` must
  start with that text (axe `label-content-name-mismatch`), or drop the `aria-label`. `Select`
  triggers need a name too.
- **Forms.** Associated `<Label for>`; error text wired via `aria-describedby` + `aria-invalid`
  (use `FormFieldError`).
- **Never nest interactive elements.** A row or card that is itself `role="button"` + `onclick`
  while containing Edit/Delete buttons is a `nested-interactive` violation. Make the container
  non-interactive and a real link the navigation target (a stretched title link, see *Cards*).
- **Keyboard.** Every action is reachable and operable by keyboard in a sensible order. Enter
  submits, Escape cancels inline editors and closes dialogs. A text field with a suggestion list
  is a combobox (`TagInput`, `ExpenseTagFilter`): the field is the only tab stop, the options are
  `tabindex="-1"`, Arrow keys move through them, Enter picks the active one, Escape closes the
  list, and Tab moves on to the next control. Close the list on `focusout` to outside the field,
  never on a timer, so focus is never left on a removed element.
  Every signed-in page starts with a "Skip to content" link as its first Tab stop; it moves focus
  to `<main id="main">`, past the navigation (`routes/+layout.svelte`).
- **Focus.** Never remove outlines. Focus rings are `focus-visible:ring-[3px] ring-ring` at full
  strength: at least 3:1 against the surface in every accent, light and dark. Never draw a focus
  ring with an alpha modifier (`src/lib/utils/__tests__/no-faint-focus-ring.test.ts` fails on
  one). A focused invalid field draws the same ring in full `ring-destructive`
  (`aria-invalid:ring-destructive`). A custom control shows the same ring. On a tinted surface where `ring-ring` falls below
  3:1 (a tag chip's remove button), use `focus-visible:ring-[3px] focus-visible:ring-foreground`,
  as busy buttons do. Focus moves into a dialog on open and back on close, and
  after a failed submit it moves to the first invalid field (see *Forms*). In forced colors the
  ring (a box-shadow) disappears, so `app.css` draws every `:focus-visible` as a 2px `Highlight`
  outline instead; don't override it.
- **Colour is never the only signal** — see *Colour and theme tokens* for contrast.
- **Semantics.** Lists are lists, tables are `Table`, headings are headings. Updates that matter
  use one live role, never two on the same element: sync status is `role="status"`, and form
  errors are `FormFieldError`, which is `role="alert"` with no `aria-live`. The alert announces
  an error once as it appears, including errors no field points to with `aria-describedby`.
- **Zoom.** Layout survives 200% browser zoom without clipping.
- **Forced colors.** State never depends on a background or shadow alone. Selected, checked and
  on states also show a border, outline or glyph, and buttons, dialogs and sheets keep a visible
  edge in `forced-colors: active`. A legend swatch keeps its colour in forced colors when the mark
  it labels does (`forced-color-adjust: none`), so the key still maps to the SVG chart or dial.
  When the mark is forced to `CanvasText`, like a split bar segment, its swatch is `CanvasText` too.

## Mobile-first (this is a PWA)

VROOM installs to phones. Mobile is the primary form factor, not an afterthought.

- Design and verify at **375px wide first**, then desktop. `npm run test:e2e:mobile` runs the
  Pixel 5 + iPhone 12 projects.
- **No horizontal overflow** at 375px — not of the page, and not inside a card (watch rows that
  pair a `Select` with an icon button). Tables either scroll-x deliberately inside their card or
  collapse to cards, as the expense list does.
- **Tap targets ≥ 40×40px**, with at least 8px between neighbouring targets. `Button` default is
  h-9/36px, so mobile primary actions use `size="lg"` or full-width.
- **Thumb zone.** Add expense sits at the bottom (the bottom bar's raised +), and forms keep a
  sticky action bar. Fixed bottom UI never hides content: `<main>` is padded past the bottom bar,
  and forms, which hide the bar, pad past their own action bar.
- **Fixed UI leaves room for content and focus.** Below `lg`, `html` carries `scroll-padding`
  equal to the fixed header and bottom bar, so a focused control is never hidden under them. On
  short viewports (`max-height: 500px`, which includes 200%+ zoom and landscape phones), the
  top bar and the bottom bar scroll with the page and form action bars sit in the page flow (the
  `short:` variant in `app.css`), so the primary action in the page header stays on the first
  screen. Secondary header tools move into the page's overflow menu so the row still fits.
- Respect safe areas (`app.css` defines `.safe-top` and `.safe-bottom`).
- Nothing depends on hover, tooltips or right-click; everything has a tap path.
- The first screen is useful: title, the hero figure, the primary action. Secondary tools
  (import/export, filters) collapse behind a menu or disclosure on mobile.

## Copy and voice

Plain, short, friendly, specific. Write like a helpful friend who knows cars, not like a bank.

- **Case.** Everything uses sentence case: page titles, card titles, buttons, nav, labels,
  empty states, helper text, toasts and errors ("Monthly expense trends", "Add vehicle",
  "Nothing due soon"). Only names keep their capitals ("Google Drive", "Settings", "VROOM").
- **Verbs on buttons, nouns on titles.** A confirm button repeats the verb of its question
  ("Delete vehicle?" → "Delete").
- **Say what happened and what to do.** "Couldn't save the expense. Check your connection and try
  again." — not "Error 500" or "Something went wrong".
- **Specific empty states.** "No fuel data yet" plus how to get it, not "No data".
- **Units and money are always formatted** (`formatCurrency`, `formatDate`, the vehicle's unit
  preferences). Never hardcode "$", "mi" or "gal".
- **Rows lead with what the user would say** ("Arco", "Oil change"), then category, vehicle and
  date in the meta voice; the amount is right-aligned.
- No jargon ("entity", "record", "payload"), no exclamation marks in errors, no blame ("Enter a
  mileage above 25,000", not "You entered an invalid mileage").
- One name per concept everywhere: Vehicle, Expense, Fill-up, Reminder, Policy, Trip. A heading
  never contradicts its content (an "Active" list holds no expired items).

## Interaction quality

- **Optimistic where safe, honest where not.** Expense create, edit and delete are optimistic:
  the list updates at once with an unsynced marker, and a failure reverts the row with an inline
  error and Retry. Other mutations disable the submit button and show a spinner while in flight
  (`isSubmitting`); never let a user double-submit.
- **Confirm destructive actions** with `common/ConfirmDialog.svelte`, never a bare click.
- **No layout shift** when async content or badges appear — reserve space.
- **Feedback on every action** — success toast or visible state change.

## Consistency (reuse, don't reinvent)

New screens must look like the app, not like a new app. Past the `DesignSystem.md` inventory:

- **Currency / dates** — `utils/formatters` (`formatCurrency`, `formatDate`), never inline
  `toFixed` / `toLocaleString`.
- **Routes / links** — `#lib/routes` + `resolve()`, never a hardcoded path string.
- **Page chrome** — `PageHeader` for the title, `FormLayout` for forms, `EmptyState` for empty.

## How to review a UI PR

Reviewers (human or agent) do this for every PR that changes what a user sees. Block on any
failed step; nits can be follow-up issues.

1. **Read the evidence first.** The PR body has before/after screenshots at desktop (1280px) and
   mobile (375px), in light and dark, or a GIF for anything that moves or takes more than one step
   (dialogs, wizards, transitions). No evidence means "changes requested". Evidence comes from the
   PR's own head commit running against a real or seeded backend, not from a mockup.
2. **Check the evidence against this guide**, section by section: one primary action, spacing on
   the scale, the type table, tokens only, every state, copy, mobile.
3. **Check accents.** At least Amber and two other accents, each light and dark. Look for
   invisible text, low-contrast badges, and surfaces that don't change with the mode.
4. **Check the states.** Find the loading, empty and error paths in the diff and in the evidence.
5. **Check the diff** for hex/`rgb()`/palette classes, hand-rolled headings, cards, empty states
   or dialogs, icon buttons without `aria-label`, new `transition-all`, inline number or date
   formatting, hardcoded routes, and new components missing from `/dev/gallery`.
6. **Check CI.** Frontend Tests is green, which includes the axe e2e scans. A new route is in
   `A11Y_ROUTES`; a new journey has an e2e spec.
7. **Post the verdict** naming the guide section behind each finding (for example "Mobile-first:
   the split button overflows the card at 375px").

### Capturing evidence

- Run the app on `127.0.0.1` only and capture with Playwright Chromium.
- Move the mouse off the nav first (its items have a hover state), and scroll the page once
  before a full-page shot — charts mount when they scroll into view. Wait for chart entry
  animations to finish before the shot.
- The accent is a user setting: set it with `PUT /api/v1/settings`
  `{"themePreference": "<accent id>"}` (ids are listed under *Colour and theme tokens*; an old
  theme id renders its accent and an unknown id renders Amber) or in Settings → Accent. If the account already has a
  `themePreference`, it overwrites the `vroom-theme-id` `localStorage` key once settings load.
  Light/dark is the `vroom-theme-preference` key (`light` / `dark` / `system`).
- Before and after use the same route, viewport and data.

### Definition of human-ready (pre-merge checklist)

`.github/PULL_REQUEST_TEMPLATE.md` carries this list. A UI change is done when ALL are true:

- [ ] Evidence: before/after at 1280px and 375px, light and dark (a GIF for motion or multi-step).
- [ ] The screen's question is answered in the first 300px at 375, and a new route fits its
      first-load JS budget in `frontend/bundle-budgets.json` (its own entry, or the default; the PR
      that raises one says why).
- [ ] Web Vitals: every route you touched stays about 20% under its budget in
      `frontend/web-vitals-budgets.json` (LCP, TBT and CLS at 375px with 4× CPU), measured locally
      as in `docs/development.md`. The required Web Vitals check takes the median of 7 cold loads,
      but a route right at its budget still fails on a noisy runner. So keep the margin. A change
      that has to go over raises that route's budget in the same PR and says why.
- [ ] Every state handled (loading / empty / error / populated / success feedback).
- [ ] No overflow at 375px; tap targets ≥ 40px; primary action in thumb reach.
- [ ] Tokens only; AA contrast checked in Amber plus two other accents, light and dark.
- [ ] Icon-only controls have `aria-label`; forms have labels + wired errors, and a new form
      focuses the first invalid field after a failed submit (existing forms: see *Forms*); no
      nested interactive elements; keyboard and focus work.
- [ ] Reuses the kit + formatters + routes (no hardcoded colours, paths, or number formatting).
- [ ] Destructive actions confirmed; in-flight mutations disable + spinner, except the optimistic
      expense writes (*Interaction quality*).
- [ ] Copy follows *Copy and voice*.
- [ ] `npm run test:e2e` green locally (CI runs only the Chromium project); a new route is in
      `A11Y_ROUTES` and a new user journey has a spec in `frontend/e2e/`.
