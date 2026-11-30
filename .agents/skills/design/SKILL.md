---
name: design
description: "Route design work for brand identity, tokens, UI styling, logos, corporate identity program (CIP) mockups, HTML presentations, banners, SVG icons, and screenshot-based social graphics. Use to plan and produce these deliverables with the project's brand and existing tools."
argument-hint: "[design-type] [context]"
license: MIT
metadata:
  author: claudekit
  version: "2.1.0"
---

# Design

Choose the workflow for the requested deliverable rather than loading every reference. Follow the project's brand and UI Kit for Portal interfaces; use `oil-ui` for visual direction and browser evidence and `ui-ux-pro-max` for interaction and accessibility guidance.

## Workflows

| Task | Start here |
| --- | --- |
| Brand identity, voice, or audit | [Brand](../brand/SKILL.md) |
| Tokens or component specifications | [Design system](../design-system/SKILL.md) |
| Implement UI styling | [UI styling](../ui-styling/SKILL.md) |
| Logo brief, style research, or variants | [Logo design](references/logo-design.md) |
| Corporate identity deliverables and presentation | [CIP design](references/cip-design.md) |
| Presentation or pitch deck | [Slide creation](references/slides-create.md) |
| Banner, cover, or ad | [Banner design](../banner-design/SKILL.md) |
| Social graphics from HTML and screenshots | [Social photos](references/social-photos-design.md) |
| SVG icon concept or variants | [Icon design](references/icon-design.md) |

## Start locally

Run examples from the Portal root. Logo and CIP catalogue searches and CIP HTML rendering use only the Python standard library:

```sh
python3 .agents/skills/design/scripts/logo/search.py "minimalist clean" --domain style
python3 .agents/skills/design/scripts/cip/search.py "business card" --domain deliverable
```

Keep logos on a dedicated solid surface rather than directly over photos. Follow the existing project and brand assets first; do not invent or replace an official logo unless requested.

## Optional external generation

Only run the Gemini generators if the user approves the provider, possible charges, and the specific material sent. Use a virtual environment with `google-genai` for generation and `Pillow` for the raster logo/mockup workflows. Supply `GEMINI_API_KEY` through the process environment; do not read personal configuration or save credentials in project files. Without access or authorization, deliver the brief, a locally composed design, or a placeholder instead.

Model-generated SVG is untrusted source. Keep drafts outside served or publishable directories; do not inline or open them as a standalone document. Use an approved SVG sanitizer and inspect the result, or redraw a trusted vector before sharing or embedding it.

See [source, licensing, and offline checks](../DESIGN-SKILLS.md).
