---
name: design-system
description: Token architecture, component specifications, and slide generation. Three-layer tokens (primitive→semantic→component), CSS variables, spacing/typography scales, component specs, strategic slide creation. Use for design tokens, systematic design, brand-compliant presentations.
argument-hint: "[component or token]"
license: MIT
metadata:
  author: claudekit
  version: "1.0.0"
---

# Design System

Token architecture, component specifications, systematic design, slide generation.

## When to Use

- Design token creation
- Component state definitions
- CSS variable systems
- Spacing/typography scales
- Design-to-code handoff
- Tailwind theme configuration
- **Slide/presentation generation**

## Token Architecture

Load: `references/token-architecture.md`

### Three-Layer Structure

```
Primitive (raw values)
       ↓
Semantic (purpose aliases)
       ↓
Component (component-specific)
```

**Example:**
```css
/* Primitive */
--color-blue-600: #2563EB;

/* Semantic */
--color-primary: var(--color-blue-600);

/* Component */
--button-bg: var(--color-primary);
```

## Quick Start

Run from the project root. Use the project's existing tokens where possible; Portal UI uses `@zixiao-labs/ui-kits-react`. For a new standalone artifact, the bundled starter is a starting point, not a Portal palette. Copy it only if the project has no token JSON:

```bash
mkdir -p assets
test -e assets/design-tokens.json || cp .agents/skills/design-system/templates/design-tokens-starter.json assets/design-tokens.json
node .agents/skills/design-system/scripts/generate-tokens.cjs \
  --config assets/design-tokens.json --output assets/design-tokens.css
```

**Validate usage:**
```bash
node .agents/skills/design-system/scripts/validate-tokens.cjs --dir src/
```

## References

| Topic | File |
|-------|------|
| Token Architecture | `references/token-architecture.md` |
| Primitive Tokens | `references/primitive-tokens.md` |
| Semantic Tokens | `references/semantic-tokens.md` |
| Component Tokens | `references/component-tokens.md` |
| Component Specs | `references/component-specs.md` |
| States & Variants | `references/states-and-variants.md` |
| Tailwind Integration | `references/tailwind-integration.md` |

## Component Spec Pattern

| Property | Default | Hover | Active | Disabled |
|----------|---------|-------|--------|----------|
| Background | primary | primary-dark | primary-darker | muted |
| Text | white | white | white | muted-fg |
| Border | none | none | none | muted-border |
| Shadow | sm | md | none | none |

## Scripts

| Script | Purpose |
|--------|---------|
| `generate-tokens.cjs` | Generate CSS from JSON token config |
| `validate-tokens.cjs` | Check for hardcoded values in code |
| `search-slides.py` | BM25 search + contextual recommendations |
| `slide-token-validator.py` | Validate slide HTML for token compliance |
| `fetch-background.py` | Suggest curated background URLs; review licensing before use |

## Templates

| Template | Purpose |
|----------|---------|
| `design-tokens-starter.json` | Starter JSON with three-layer structure |

## Integration

**With brand:** Extract primitives from brand colors/typography
**With ui-styling:** Component tokens → Tailwind config

**Skill Dependencies:** brand, ui-styling
**Primary Agents:** ui-ux-designer, frontend-developer

## Slide System

Brand-compliant presentations using design tokens + Chart.js + contextual decision system.

### Source of Truth

| File | Purpose |
|------|---------|
| `docs/brand-guidelines.md` | Project brand guidance, if present |
| `assets/design-tokens.json` | Project token definitions (primitive→semantic→component); bootstrap above if absent |
| `assets/design-tokens.css` | Generated CSS variables; regenerate from the JSON, then import in slides |
| [`../slides/templates/deck.html`](../slides/templates/deck.html) | Bundled starter deck; no external assets or animation stylesheet required |

### Slide Search (BM25)

```bash
# Basic search (auto-detect domain)
python3 .agents/skills/design-system/scripts/search-slides.py "investor pitch"

# Domain-specific search
python3 .agents/skills/design-system/scripts/search-slides.py "problem agitation" -d copy
python3 .agents/skills/design-system/scripts/search-slides.py "revenue growth" -d chart

# Contextual search (Premium System)
python3 .agents/skills/design-system/scripts/search-slides.py "problem slide" --context --position 2 --total 9
python3 .agents/skills/design-system/scripts/search-slides.py "cta" --context --position 9 --prev-emotion frustration
```

### Decision System CSVs

| File | Purpose |
|------|---------|
| `data/slide-strategies.csv` | 15 deck structures + emotion arcs + sparkline beats |
| `data/slide-layouts.csv` | 25 layouts + component variants + animations |
| `data/slide-layout-logic.csv` | Goal → Layout + break_pattern flag |
| `data/slide-typography.csv` | Content type → Typography scale |
| `data/slide-color-logic.csv` | Emotion → Color treatment |
| `data/slide-backgrounds.csv` | Slide type → Image category (Pexels/Unsplash) |
| `data/slide-copy.csv` | 25 copywriting formulas (PAS, AIDA, FAB) |
| `data/slide-charts.csv` | 25 chart types with Chart.js config |

### Contextual Decision Flow

```
1. Parse goal/context
        ↓
2. Search slide-strategies.csv → Get strategy + emotion beats
        ↓
3. For each slide:
   a. Query slide-layout-logic.csv → layout + break_pattern
   b. Query slide-typography.csv → type scale
   c. Query slide-color-logic.csv → color treatment
   d. Query slide-backgrounds.csv → image if needed
   e. Use no motion by default; add local, reduced-motion-safe transitions only when useful
        ↓
4. Generate HTML with design tokens
        ↓
5. Validate with slide-token-validator.py
```

### Pattern Breaking (Duarte Sparkline)

Premium decks alternate between emotions for engagement:
```
"What Is" (frustration) ↔ "What Could Be" (hope)
```

System calculates pattern breaks at 1/3 and 2/3 positions.

### Slide Requirements

**ALL slides MUST:**
1. Import the generated `assets/design-tokens.css` using a URL relative to the deck.
2. Use defined CSS variables such as `var(--color-primary)`; define role-specific aliases before using them.
3. When charts need Chart.js, use an approved local copy and include the data as a table or text alternative.
4. Keep slide navigation usable with keyboard, pointer, and touch.
5. Choose alignment and density for the content and the intended presentation.

### Chart.js Integration

```html
<!-- Example: adjust to the path of the approved local Chart.js distribution. -->
<script src="./vendor/chart.umd.min.js"></script>

<canvas id="revenueChart"></canvas>
<script>
new Chart(document.getElementById('revenueChart'), {
    type: 'line',
    data: {
        labels: ['Sep', 'Oct', 'Nov', 'Dec'],
        datasets: [{
            data: [5, 12, 28, 45],
            borderColor: getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim(),
            fill: true,
            tension: 0.4
        }]
    }
});
</script>
```

### Token Compliance

```css
/* CORRECT - uses token */
background: var(--slide-bg);
color: var(--color-primary);
font-family: var(--typography-font-heading);

/* WRONG - hardcoded */
background: #0D0D0D;
color: #FF6B6B;
font-family: 'Space Grotesk';
```

### Reference Implementation

Follow the [slide creation workflow](../slides/references/create.md) and start from its runnable deck. `scripts/generate-slide.py` is a legacy scaffold for decks with a custom token set, not the starter workflow.

## Best Practices

1. Never use raw hex in components - always reference tokens
2. Semantic layer enables theme switching (light/dark)
3. Component tokens enable per-component customization
4. Use HSL format for opacity control
5. Document every token's purpose
6. **Slides must import design-tokens.css and use var() exclusively**
