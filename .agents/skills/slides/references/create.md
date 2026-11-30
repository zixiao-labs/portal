# Create an HTML presentation

1. **Outline.** Confirm the audience, objective, slide count, and any approved assets or data. Assign each slide one message. Use the [strategies](slide-strategies.md) and [layout patterns](layout-patterns.md), and search the local catalogue if useful:

   ```sh
   python3 .agents/skills/design-system/scripts/search-slides.py "investor pitch" -d strategy
   python3 .agents/skills/design-system/scripts/search-slides.py "traction" --context --position 3 --total 7
   ```

2. **Prepare tokens and a deck.** From the project root, create the token CSS using the [design-system quick start](../../design-system/SKILL.md#quick-start). For Portal-brand materials, adapt the starter values to the approved brand before export. Copy the [runnable template](../templates/deck.html) to your own file; do not overwrite an existing deck.

   ```sh
   mkdir -p assets/designs/slides
   cp -n .agents/skills/slides/templates/deck.html assets/designs/slides/presentation.html
   ```

   The template expects `../../design-tokens.css` relative to the deck under `assets/designs/slides/`. Adjust the `href` if the output is elsewhere. The starter uses only local files and can be opened offline.

3. **Write and assemble slides.** Replace sample copy, add or remove sections, and update the linked slide IDs and visible numbering. Use the project token variables as your palette and keep the contents links usable. If actual data warrants a chart, use the [Chart.js reference](html-template.md#chartjs-integration) with an approved local library and retain the same data in a readable table. Don't add a CDN or web font merely to run the starter. Place the Portal logo on a solid surface, not directly on imagery.

4. **Validate.** Open the deck and verify keyboard navigation, narrow/wide layouts, readability, and that all linked assets load. Run:

   ```sh
   python3 .agents/skills/design-system/scripts/html-token-validator.py assets/designs/slides/presentation.html
   ```

   Share the HTML with its relative CSS and local assets. Only claim browser or chart verification actually performed.
