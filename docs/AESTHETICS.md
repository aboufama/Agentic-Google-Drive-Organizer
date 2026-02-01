# Drive Sort Agent -- Visual Aesthetic Specification

This document describes the exact visual aesthetic of the Drive Sort Agent website in enough detail that someone could replicate it pixel-perfectly without ever seeing the site.

---

## Overall Vibe

Warm minimalism. The site feels like a physical desk surface -- muted, textured, quiet. Nothing screams. Everything is understated. Think analog meets digital: monospace type, paper-like warmth, subtle grain texture. The design language is inspired by Japanese stationery and brutalist web design but softer.

---

## Color Palette

All colors are defined as custom Tailwind tokens. Every single color is warm-toned. There is ZERO cold blue or gray anywhere in the interface. Even borders use warm tones expressed as opacity variants of `ink` (e.g., `ink/15`, `ink/20`, `ink/25`).

| Token    | Hex       | Usage                                                        |
| -------- | --------- | ------------------------------------------------------------ |
| `sand`   | `#f5f0eb` | Background. Warm off-white, like unbleached paper.           |
| `stone`  | `#e8e2db` | Secondary background. Slightly darker sand.                  |
| `warm`   | `#d4cdc4` | Borders, very subtle dividers, placeholder text.             |
| `muted`  | `#9c958c` | Secondary text, file names in pending state.                 |
| `dim`    | `#6b655d` | Medium-emphasis text, labels, agent blurbs.                  |
| `ink`    | `#2c2824` | Primary text. Deep warm brown-black. Never pure black.       |

Opacity variants of `ink` are used extensively for borders and hover states:

- `ink/15` -- very faint borders (e.g., meeting assistant panel, DriveSelector dropdown)
- `ink/20` -- standard borders (e.g., talk bar input, folder tree connector lines)
- `ink/25` -- slightly stronger borders where more definition is needed
- `ink/30` -- drop zone dashed border
- `ink/80` -- near-full-strength ink for emphasized labels (e.g., "FOLDERS" header)
- `ink/[0.04]` -- barely perceptible warm tint for hover states
- `ink/[0.08]` -- subtle highlight for drag-over states

---

## Typography

### Font

JetBrains Mono, loaded from Google Fonts. Only weights 400 (regular) and 500 (medium) are used. **Everything** on the site is monospace. There is no sans-serif or serif typeface anywhere -- not in headings, not in body text, not in buttons, not in inputs.

### Sizes

Text sizes are deliberately small. The interface reads like a terminal or a label printer:

- `9px` -- smallest labels, rare
- `10px` -- folder names, "MEETING ASSISTANT" label, "FOLDERS" header, auxiliary labels
- `11px` -- file names, agent blurbs, workspace name in DriveSelector, talk bar placeholder, fraction counters
- `12px` -- standard body text where needed
- `13px` -- "DROP FILES" label in the drop zone center
- `14px` -- rarely used, only for slightly emphasized text

Nothing routinely exceeds 14px.

### Letter Spacing

Wide tracking is applied to uppercase UI labels. Specific values:

- `0.2em` -- "DROP FILES"
- `0.15em` -- "FOLDERS"
- `0.1em` -- "MEETING ASSISTANT", "fetching folders...", and other tracked labels

All tracked labels are also uppercase.

### Selection Color

Text selection highlight uses `rgba(44, 40, 36, 0.12)` -- a warm, barely visible highlight that matches the ink color at very low opacity.

### Font Smoothing

Antialiased rendering is enforced via `-webkit-font-smoothing: antialiased` globally. This prevents subpixel rendering and keeps the monospace type looking clean and consistent.

---

## Texture and Background

### Grain Overlay

A fixed, full-screen SVG fractal noise overlay covers the entire viewport at **3.5% opacity**. This is critical to the aesthetic -- without it the site feels flat and digital. With it, the surface has the subtle texture of film grain or uncoated paper.

The SVG uses:

- `feTurbulence` filter with `baseFrequency="0.9"` and `numOctaves="4"`
- Tiles at `256x256px`
- Positioned `fixed` with `inset: 0` so it covers the full viewport
- `pointer-events: none` so it does not interfere with interaction
- `z-index` above the background but below all content

### Color Scheme

The site explicitly declares `color-scheme: light`. There is no dark mode. The entire experience is built around the warm light palette.

---

## Layout

### Centering

The viewport uses `min-h-screen flex items-center justify-center` on the body/root container. The drop zone is the fixed visual anchor at the center of the screen. All other panels are positioned absolutely relative to it.

### Drop Zone

- **Dimensions**: 580px wide, 440px tall
- **Border radius**: `rounded-2xl` (1rem / 16px)
- **Inner structure**: A dashed border inset 16px from the outer rounded rectangle edge
- **Position**: Dead center of the viewport. This is the immovable anchor of the layout.

### Recording Panel (Meeting Assistant)

- **Position**: Absolutely positioned to the LEFT of the drop zone
- **CSS**: `right-full mr-8` (its right edge aligns with the left edge of the drop zone, plus 32px gap)
- **Vertical alignment**: Centered vertically relative to the drop zone

### Folder Tree

- **Position**: Absolutely positioned to the RIGHT of the drop zone
- **CSS**: `left-full top-4 ml-8` (its left edge aligns with the right edge of the drop zone, plus 32px gap)
- **Vertical alignment**: Aligned with the top of the dashed border inside the drop zone (offset by `top-4`)

### Talk Bar

- **Position**: Absolutely positioned BELOW the drop zone
- **CSS**: `top-full mt-3` (12px below the bottom edge of the drop zone)
- **Width**: Same as the drop zone minus 16px padding on each side

### DriveSelector

- **Position**: Fixed to the top-left corner of the viewport
- **CSS**: `top-4 left-4` (16px from top and left edges)

---

## Drop Zone States

### Idle State

- The outer rectangle has a `bg-sand` (or transparent) fill with `rounded-2xl`
- Inside, inset 16px from all edges, is a dashed border: `border-dashed border border-ink/30`
- Centered within the dashed area: the text "DROP FILES" in 13px, `tracking-[0.2em]`, uppercase, `text-dim`
- When a file is dragged over the zone, the outer area (between the component edge and the dashed border) gets `bg-ink/[0.04]` -- a barely perceptible warm tint
- Clicking anywhere on the drop zone opens the native file picker

### Processing State (Working)

The interior of the drop zone switches to a three-column layout:

**Left column** -- Pending files:
- Listed in `text-muted` at 11px
- Each file row is draggable with `cursor-grab`
- Files waiting to be processed

**Center column** -- Status:
- ASCII spinner (`/`, `-`, `\`, `|` cycling at 180ms intervals) displayed prominently
- Below the spinner: an agent blurb in 11px `text-dim` describing what the agent is currently doing
- Below the blurb: a fraction counter (e.g., "3/7") in 11px `text-muted`

**Right column** -- Completed files:
- Files slide up into view with the `slideUp` animation (0.25s ease-out, translateY from 8px to 0, opacity 0 to 1)
- Files that failed processing get `line-through text-dim` styling

### Done State

- A centered list of all processed files with the pattern: `filename → /destination/path`
- The destination path is rendered in `text-muted`
- Exit animation: staggered opacity fade where each file fades out with a 120ms delay between items, then the entire view exits

### Onboarding State (No Root Folder Selected)

Shown when the user has not yet connected Google Drive or selected a root folder:

- A Google OAuth button styled in warm tones (no bright Google brand colors)
- A hierarchical folder picker/browser with chevron disclosure triangles and indentation levels
- A description textarea for the user to provide context to the agent about how they want files organized

---

## Talk Bar

- A single-line text input
- Border: `border-ink/20 rounded-lg`
- Placeholder text: "tell the agent" in 11px `text-warm`
- Background: transparent or sand

### Working State (During INSTRUCTION Jobs)

When the agent is processing a user instruction:
- The input area shows the ASCII spinner + a blurb describing what the agent is doing
- A cancel button is available to abort the operation

### Done Transition

When an instruction completes:
1. The text "done!" appears in the input area
2. It remains visible for 1 second
3. It fades out over 400ms
4. The placeholder "tell the agent" types back in character by character at 40ms per character (JavaScript-driven typewriter effect)

---

## Meeting Assistant Panel

### Idle State

- A rounded box with a 1px border in `ink/15`
- Contains a mic SVG icon (hand-drawn inline, not from an icon library)
- Label: "MEETING ASSISTANT" in 10px, tracked uppercase (`tracking-[0.1em]` or similar), `text-dim`

### Recording State

- A 5-bar audio visualizer replaces the mic icon
- A timer displays elapsed time in `MM:SS` format using `tabular-nums` font feature for stable digit widths

**Visualizer bar specifications:**
- Each bar is 3px wide with `rounded-full` caps
- Color: `bg-red-400` -- this is the **ONLY** non-warm color in the entire UI
- Heights are driven by the RMS audio level from the microphone input
- Each of the 5 bars has unique height variation: per-bar sinusoidal jitter at different frequencies to simulate a spectrum analyzer effect
- Audio level smoothing uses asymmetric linear interpolation: rise coefficient of 0.35 (fast attack), fall coefficient of 0.12 (slow release)
- Bar height changes have a gentle `100ms ease-out` CSS transition

- A "stop" label appears below or beside the visualizer

### Processing State

After recording stops:
- ASCII spinner + "processing" label while the audio is being transcribed/analyzed

### Completed State

- A "download [filename]" link appears below the button
- Accompanied by a download arrow SVG icon (inline, hand-drawn)
- Clicking downloads the transcript or processed output

---

## Folder Tree

### Header

- "FOLDERS" in 10px, font-weight bold, `text-ink/80`, `tracking-[0.15em]`, uppercase

### Tree Structure

- Vertical and horizontal connector lines made with 1px-wide elements using `bg-ink/20`
- Connector lines form an L-shape to connect parent folders to children (standard tree-view pattern)

### Folder Names

- 10px font size
- `text-dim` for folders that have children (branches)
- `text-muted` for leaf folders (no children)

### Interaction

- **Hover**: reveals rename, delete, and add-subfolder controls that are invisible by default
- **Drag-over**: the folder row highlights with `bg-ink/[0.08]` to indicate it is a valid drop target
- File count badges appear as tiny indicators next to folder names

### Dimensions and Overflow

- Width: `w-64` (256px)
- Maximum height: 480px
- Overflow: `overflow-y-auto` with custom scrollbar styling (see Scrollbar section)

### Loading State

- "fetching folders..." displayed in 10px `text-muted` with tracked uppercase styling

---

## DriveSelector (Top Left)

### Button

- Google Drive colored SVG logo at 18px
- Workspace/account name in 11px `text-dim`, truncated with ellipsis at 140px max width
- A chevron indicator for the dropdown

### Hover State

- The button area gets `bg-ink/[0.04]` on hover

### Dropdown

- Background: `bg-sand`
- Border: `border-ink/15`
- Border radius: `rounded-lg`
- Shadow: `0 4px 24px rgba(0,0,0,0.08)` -- very subtle, the only shadow in the entire UI aside from possible minor use elsewhere
- Contains two actions: "change folder" and "disconnect"

---

## Scrollbar

Fully custom webkit scrollbar applied globally (or to scrollable containers):

- **Width**: 4px
- **Track**: transparent (invisible)
- **Thumb**: `rgba(44, 40, 36, 0.15)` with `border-radius: 2px`

The scrollbar is intentionally minimal -- a barely visible warm-toned sliver.

---

## Animations

### fade-in

- `opacity: 0 → 1`
- Duration: 300ms
- Easing: ease-out
- Used for: folder tree appearing, dropdowns opening, file entries appearing

### slide-up

- `transform: translateY(8px) → translateY(0)` combined with `opacity: 0 → 1`
- Duration: 250ms
- Easing: ease-out
- Used for: completed file entries appearing in the right column of the processing view

### cursor-blink

- Binary opacity toggle (1 → 0 or similar)
- Duration: 1s
- Timing function: `step-end`
- Iteration: infinite
- Used for: text cursor indicators (e.g., in the talk bar typewriter effect)

### Hopper Exit (Staggered Fade)

- Each item fades out independently
- Delay between items: 120ms
- Duration per item: 400-500ms
- Used for: the done state file list exiting the drop zone

### Typewriter

- Characters appear one at a time
- Interval: 40ms per character
- Driven by JavaScript (not CSS animation)
- Used for: the "tell the agent" placeholder reappearing after a completed instruction

### ASCII Spinner

- Frames: `/`, `-`, `\`, `|`
- Interval: 180ms between frames
- This is the **only** loading indicator in the entire UI
- No CSS spinners, no animated dots, no progress bars exist anywhere

---

## Interaction Patterns

- **Drag-and-drop files onto the drop zone**: initiates file processing
- **Drag files from the pending column onto folders in the tree**: allows manual file placement, bypassing the agent
- **Click on drop zone**: opens native file dialog as an alternative to drag-and-drop
- **Question popups**: when the agent needs user input, overlay cards appear with choice buttons
- **Delete confirmation**: handled inline (not in a modal) with a cancel option
- **Talk bar submission**: pressing Enter sends the instruction to the agent

---

## What Does NOT Exist

These elements are intentionally absent. If you find yourself reaching for any of them, the implementation has drifted from the intended aesthetic:

- **No bright colors** -- the only exception is `red-400` for the recording visualizer bars
- **No gradients** -- all fills are flat
- **No shadows** -- except the DriveSelector dropdown (`0 4px 24px rgba(0,0,0,0.08)`) which is very subtle
- **No icon library icons** -- all SVGs are hand-drawn and inlined directly in the markup
- **No CSS loading spinners** -- the ASCII `/ - \ |` is the only loading indicator
- **No tooltips with styled backgrounds** -- only native `title` attributes are used
- **No modal dialogs** -- everything happens inline or as lightweight overlays
- **No toast notifications** -- no slide-in alerts, no snackbars
- **No dark mode** -- the design is exclusively light, warm paper
- **No responsive mobile breakpoints** -- the site is desktop-only; the folder tree hides below the `lg` breakpoint but no further adaptation is made
- **No sans-serif or serif fonts** -- everything is JetBrains Mono, always
- **No pure black** (`#000000`) -- the darkest color is `ink` (`#2c2824`), a deep warm brown-black
- **No pure white** (`#ffffff`) -- the lightest color is `sand` (`#f5f0eb`), a warm off-white

---

## The Core Principle

Every element should feel like it was stamped onto warm paper with a typewriter. If something feels "web-app-y" or "SaaS-y", it is wrong. The grain texture, the warm browns, the monospace type, the deliberately small text sizes, the near-total absence of color -- all of these work together to create something that feels more like a physical tool than a digital product.

The aesthetic occupies a specific intersection: the organizational clarity of Japanese stationery, the raw honesty of brutalist web design, and the tactile warmth of analog materials. It should feel quiet, competent, and slightly precious -- like a well-made notebook you actually use every day.
