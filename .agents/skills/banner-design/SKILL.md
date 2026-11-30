---
name: banner-design
description: "Design and export banners for social media, ads, website heroes, and print. Use for sizing, safe zones, art direction, HTML/CSS compositions, and PNG previews using licensed assets or optional approved imagery. Uses ui-ux-pro-max for design guidance and oil-ui for local screenshot export."
argument-hint: "[platform] [style] [dimensions]"
license: MIT
metadata:
  author: claudekit
  version: "1.0.0"
---

# Banner Design

Design banners and covers, not video, full sites, or press-ready files. Run the following commands from the Portal root.

1. **Gather requirements.** Confirm platform, dimensions, headline, CTA, brand assets, and number of directions. Use [sizes and styles](references/banner-sizes-and-styles.md) as a starting point; verify current platform specs if publishing.
2. **Choose an art direction.** Use `ui-ux-pro-max` for hierarchy, legibility, and visual guidance. Start from user-supplied references and approved assets. External examples are for research, not source assets unless reuse terms are verified.
3. **Build the banner.** Write HTML and CSS at the exact target aspect ratio. Keep critical content in the safe area, use at most two typefaces and one CTA, and meet 4.5:1 contrast for normal text. If `docs/brand-guidelines.md` exists, read it or run `node .agents/skills/brand/scripts/inject-brand-context.cjs`. Place the official logo on its own solid surface, never directly on a photo or illustration.
4. **Pick visuals.** Use licensed local imagery, a type-led layout, or CSS geometry. Request permission before sending material to any image provider. Ask for imagery without lettering and add approved copy in HTML. No provider or auxiliary skill is required for a type-led banner.
5. **Export and review.** Use the bundled `oil-ui` screenshot script for exact-size PNG output. It starts its own loopback server; keep the input and its local assets within the working root. PNG export requires Node.js and Chrome or Chromium.

   ```sh
   node .agents/skills/oil-ui/scripts/shoot.mjs assets/banners/campaign/minimalist.html \
     --root . --size 1500x500 --out artifacts/banners/campaign
   ```

   Verify dimensions, byte size, safe areas, contrast, and the small-size preview. Compress locally if the platform has a byte limit; the screenshot tool does not enforce one. If no compatible browser is available, deliver the HTML and mark PNG export unverified.

6. **Deliver.** Present variants side by side if the user asked for choices. Note the style, dimensions, asset sources, and file path for each. For print, confirm bleed, scale, and color profile separately; a browser PNG is a preview, not a CMYK master.

See [source and licensing](../DESIGN-SKILLS.md).
