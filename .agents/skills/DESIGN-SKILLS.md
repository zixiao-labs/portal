# Vendored design skills

These seven project skills were adapted from [Next Level Builder's UI UX Pro Max Skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill), which attributes the six companion skills to `claudekit`. The revisions below are verified content matches for the initial Portal import (`e9b386dfa3dd8d142b98e2bdff3cc0f07aefe9a8`), not a claim about which installer originally copied the files. Paths are relative to the upstream `.claude/skills/` directory.

| Skill | Verified upstream revision |
| --- | --- |
| `banner-design` | [`d279284fb12d40f27e72393d51e0bbb785cf80a1`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/d279284fb12d40f27e72393d51e0bbb785cf80a1/.claude/skills/banner-design) |
| `brand` | [`d9062e3bc26e10e3d4d63b5b23542202e8d9efce`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/d9062e3bc26e10e3d4d63b5b23542202e8d9efce/.claude/skills/brand), except the token-sync test, which matches [`9fd25fe07e46ae444edc356e62fe913347ab9e23`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/9fd25fe07e46ae444edc356e62fe913347ab9e23/.claude/skills/brand/scripts/tests/test_sync_brand_to_tokens.py) |
| `design` | [`e4f45473691e4b389519ee4bc359a3d6df666c26`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/e4f45473691e4b389519ee4bc359a3d6df666c26/.claude/skills/design) |
| `design-system` | [`bd19ab9070ecfeff9581bf0fbd3049fd542def84`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/bd19ab9070ecfeff9581bf0fbd3049fd542def84/.claude/skills/design-system) |
| `slides` | [`d9062e3bc26e10e3d4d63b5b23542202e8d9efce`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/d9062e3bc26e10e3d4d63b5b23542202e8d9efce/.claude/skills/slides) |
| `ui-styling` | [`d9062e3bc26e10e3d4d63b5b23542202e8d9efce`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/d9062e3bc26e10e3d4d63b5b23542202e8d9efce/.claude/skills/ui-styling) |
| `ui-ux-pro-max` | Scripts and catalog data match [`40d8b6facf46677f86e8c0e5d4c6f77c137c9888`](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/40d8b6facf46677f86e8c0e5d4c6f77c137c9888/.claude/skills/ui-ux-pro-max). The bilingual `SKILL.md` in the initial Portal import differs from the upstream guide; no byte-identical upstream guide was verified. |

## License and attribution

- The verified revisions have the same upstream [root MIT license](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/40d8b6facf46677f86e8c0e5d4c6f77c137c9888/LICENSE). Keep the full [Next Level Builder notice](DESIGN-SKILLS-LICENSE) with substantial copies, including when extracting a skill from this repo.
- `ui-styling` upstream has both MIT frontmatter and a separate [Apache-2.0 text](ui-styling/LICENSE.txt). The upstream [license discussion](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/issues/544) does not settle the discrepancy. Portal retains both notices and follows the Apache-2.0 redistribution conditions for this directory in addition to retaining the MIT notice. This does not assert a dual-license choice or replace any upstream attribution. The Apache appendix is example text, not a new copyright notice; no separate upstream `NOTICE` file was found at the matched revision. The modified `ui-styling/SKILL.md` marks the Portal changes.
- `ui-ux-pro-max/data/phosphor-icons-upstream.json` uses metadata from [`@phosphor-icons/core@2.1.1`](https://unpkg.com/@phosphor-icons/core@2.1.1/LICENSE) and the [`@phosphor-icons/react@2.1.10`](https://unpkg.com/@phosphor-icons/react@2.1.10/LICENSE) export catalog. Both copyright notices and the MIT terms are in [LICENSE-Phosphor](ui-ux-pro-max/LICENSE-Phosphor).
- The Google Fonts catalog records family metadata and source revision [`038b637da7b3fd956a4ed93ffc607c3d5e4ce172`](https://github.com/google/fonts/tree/038b637da7b3fd956a4ed93ffc607c3d5e4ce172); it does not redistribute font binaries. Follow the individual font family's license before embedding or redistributing a font. See [catalog provenance](ui-ux-pro-max/data/data-provenance.json) for dataset-level sources.

## Local scope and verification

Portal adapts the entry points and helpers to project-local skills, replaces unavailable tool chains with local workflows, and keeps generation with external providers opt-in. Portal does not vendor the upstream catalog-refresh or relevance-evaluation tools or their test fixtures; use the pinned upstream checkout for those maintenance jobs. Do not refresh the snapshots directly in this repository without rechecking provenance and licenses.

From the Portal root, run the supported offline catalog checks (Python 3, no dependencies):

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s .agents/skills/ui-ux-pro-max/scripts/tests -p 'test_*.py'
python3 -B .agents/skills/ui-ux-pro-max/scripts/validate_data.py
```

To also cover the brand/token helpers, slide template, styling helpers, and generated CIP preview, use a Python virtual environment with the [test requirements](ui-styling/scripts/tests/requirements.txt) installed and Node available:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -p no:cacheprovider \
  .agents/skills/{brand,design,design-system,slides,ui-styling}/scripts/tests
```

These are skill-maintenance checks, separate from the Portal runtime CI. They do not use Gemini, download shadcn components, or publish generated assets.
