---
name: brand
description: Brand voice, visual identity, messaging frameworks, asset management, brand consistency. Activate for branded content, tone of voice, marketing assets, brand compliance, style guides.
argument-hint: "[update|review|create] [args]"
license: MIT
metadata:
  author: claudekit
  version: "1.0.0"
---

# Brand

Brand identity, voice, messaging, asset management, and consistency frameworks.

## When to Use

- Brand voice definition and content tone guidance
- Visual identity standards and style guide development
- Messaging framework creation
- Brand consistency review and audit
- Asset organization, naming, and approval
- Color palette management and typography specs

## Quick Start

Run these commands from the project root. For `create`, use [the starter](templates/brand-guidelines-starter.md) to draft `docs/brand-guidelines.md`; its example brand is not the Portal's approved palette. For `review`, apply the [approval checklist](references/approval-checklist.md) without changing brand files.

**Inject brand context into prompts:**
```bash
node .agents/skills/brand/scripts/inject-brand-context.cjs --json
```

**Validate an asset:**
```bash
node .agents/skills/brand/scripts/validate-asset.cjs path/to/asset.png
```

**Read the palette or prepare a local image comparison:** the first command reads the guidelines; the second prints an optional ImageMagick command (requires a local installation for pixel extraction).
```bash
node .agents/skills/brand/scripts/extract-colors.cjs --palette
node .agents/skills/brand/scripts/extract-colors.cjs path/to/asset.png
```

## Brand Sync Workflow

```bash
# After editing docs/brand-guidelines.md for a standalone creative asset:
node .agents/skills/brand/scripts/sync-brand-to-tokens.cjs --dry-run
node .agents/skills/brand/scripts/sync-brand-to-tokens.cjs
node .agents/skills/brand/scripts/inject-brand-context.cjs --json
```

**Files synced:**
- `docs/brand-guidelines.md` → Source of truth
- `assets/design-tokens.json` → Token definitions
- `assets/design-tokens.css` → CSS variables

## Subcommands

| Subcommand | Description | Reference |
|------------|-------------|-----------|
| `update` | Update brand identity and sync to all design systems | `references/update.md` |

## References

| Topic | File |
|-------|------|
| Voice Framework | `references/voice-framework.md` |
| Visual Identity | `references/visual-identity.md` |
| Messaging | `references/messaging-framework.md` |
| Consistency | `references/consistency-checklist.md` |
| Guidelines Template | `references/brand-guideline-template.md` |
| Asset Organization | `references/asset-organization.md` |
| Color Management | `references/color-palette-management.md` |
| Typography | `references/typography-specifications.md` |
| Logo Usage | `references/logo-usage-rules.md` |
| Approval Checklist | `references/approval-checklist.md` |

## Scripts

| Script | Purpose |
|--------|---------|
| `scripts/inject-brand-context.cjs` | Extract brand context for prompt injection |
| `scripts/sync-brand-to-tokens.cjs` | Sync brand-guidelines.md → design-tokens.json/css |
| `scripts/validate-asset.cjs` | Validate asset naming, size, format |
| `scripts/extract-colors.cjs` | Extract and compare colors against palette |

## Templates

| Template | Purpose |
|----------|---------|
| `templates/brand-guidelines-starter.md` | Complete starter template for new brands |

## Routing

For `update`, follow [the update workflow](references/update.md). For `create` and `review`, use the Quick Start above. Without a subcommand, choose the workflow that matches the request.
