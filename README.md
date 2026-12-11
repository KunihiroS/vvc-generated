# vvc-generated

Generated files published from voicevox-calling and served as an Astro static site on GitHub Pages.

## Overview

This repository has two roles:

- Store generated slide HTML and image assets pushed from voicevox-calling.
- Build a lightweight archive UI where generated slides can be browsed by month and sorted by date.

Public URLs:

- Archive UI: `https://kunihiros.github.io/vvc-generated/`
- Slide assets: `https://kunihiros.github.io/vvc-generated/slides/...`
- Image assets: `https://kunihiros.github.io/vvc-generated/images/...`

## Repository Layout

- `public/slides/`: generated slide HTML and Visual Summary decks.
- `public/images/`: generated image files.
- `public/favicon.svg`: original SVG favicon for `Tech info slides`.
- `src/content/slides/`: Astro Content Collection entries for the archive UI.
- `src/pages/index.astro`: archive page.
- `src/content.config.ts`: slide entry schema.
- `docs/mockups/kun-377-archive-designs/`: KUN-377 design mockups used for KUN-381.
- `.github/workflows/pages.yml`: GitHub Pages build and deploy workflow.

The public URL paths do not include `public/`. For example, `public/slides/2026/05/example.html` is served as `/vvc-generated/slides/2026/05/example.html`.

## Slide Entry Contract

voicevox-calling creates one Markdown entry per archived slide under `src/content/slides/<id>.md`.

Expected frontmatter fields:

- `title`: display title.
- `pubDate`: publication date used as the fallback archive date when `generatedAt` is missing.
- `generatedAt`: optional generation timestamp. The archive uses this for month grouping and sorting when present.
- `tags`: compatibility metadata retained for existing entries. Tags are not shown as archive filters.
- `slideUrl`: public URL path to the generated slide.
- `kind`: `slide-html` or `visual-summary-deck`.
- `summary`: optional short description.
- `featured`: optional boolean that selects an entry for the `Featured` archive filter. It defaults to `false`, so existing entries remain valid.
- `thumbnailUrl`: optional public URL path for a deck thumbnail or representative image.
- `sourceSessionId`: optional source session identifier.
- `objectPath`: repository object path for traceability.

If an entry with the same id already exists, voicevox-calling leaves it unchanged. This keeps republishing the same generated slide close to a no-op and avoids rewriting archive metadata unexpectedly.

Image-only publishing does not create a slide entry.

## Archive UI Contract

The archive page is titled `Tech info slides` and uses the KUN-377 `05 Warm Charcoal` Gallery Wall direction as the KUN-381 implementation baseline. The page derives its visible controls from entry dates, not from `tags`.

- The exclusive archive filters show `All months`, `Featured`, and each `YYYY-MM` derived from the archive date. `Featured` shows only entries whose `featured` value is `true`; `All months` continues to show every entry.
- Filters stay in a single native horizontal scroll region, usable by touch/trackpad and without JavaScript. With JavaScript, left/right scroll buttons appear only when the filters overflow and are disabled at the corresponding end. Tab reaches every filter, with the focused button kept visible; scroll buttons respect reduced-motion preferences.
- Sort controls remain outside the filter scroller, alongside it on wide screens and on a separate row at widths of 820px or less.
- The archive date is `generatedAt` when present, otherwise `pubDate`.
- Initial order is `Newest`; users can switch to `Oldest`.
- `tags` remain readable in the Content Collection schema for compatibility, but are not exposed as filter buttons.
- `kind` can be displayed on cards, but is not exposed as a filter in the minimum UI.
- Cards use a poster-first Gallery Wall layout: `thumbnailUrl` is shown as the poster image, and entries without a thumbnail use a stable HTML placeholder.
- `Open` links use `target="_blank"` and `rel="noopener noreferrer"` so slide pages open in a separate tab safely.
- The favicon is `public/favicon.svg`. It is an Original SVG created for this site, so there is no third-party icon license requirement.
- The design source is `docs/mockups/kun-377-archive-designs/index.html`, especially the `05 Warm Charcoal` pattern.

## Local Development

```bash
npm install
npm test
npm run build
npm run dev
```

`npm run dev` starts a local Astro dev server for checking the archive UI. Generated slide HTML under `public/` can also be opened directly through the dev server.

Tests that exercise archive rendering use localhost or synthetic entries in temporary directories. These fixtures are created only for the check, must be cleaned up afterward, and must never persist under `public/` or `src/content/slides/`.

## Publishing Flow

1. voicevox-calling generates a local slide or image.
2. voicevox-calling pushes assets into this repository:
   - slides to `public/slides/...`
   - images to `public/images/...`
   - archive entries to `src/content/slides/...` for slide HTML and Visual Summary decks
3. Pull requests run the read-only CI workflow (`.github/workflows/ci.yml`), which executes the tests and a production Astro build without uploading or deploying Pages artifacts. Pull requests never deploy Pages.
4. Pushes to `main` or an explicitly started `workflow_dispatch` run invoke the separate Pages workflow. Astro builds the archive UI and deploys it to GitHub Pages.

GitHub Pages must use the GitHub Actions workflow build type. Legacy Pages / Jekyll publishing will serve static files but will not build the Astro archive UI.

You can check the Pages configuration with:

```bash
gh api repos/KunihiroS/vvc-generated/pages --jq '{build_type, html_url, status}'
```

The expected `build_type` is `workflow`.

### WebP migration (KUN-6617)

The archive uses WebP for migrated deck images (`deck-image.webp`) and standalone images (`public/images/.../*.webp`). Legacy PNG/JPEG files can remain until the migration runs and until the publisher switches to WebP. After a file is migrated, its old PNG/JPEG URL is not redirected.

Run the conversion locally. It does not introduce a GitHub Actions workflow or require a new GitHub credential scope.

1. Merge the tooling PR before converting real assets. Run only on the operator's instruction, one migration at a time. Record the full current `main` SHA in KUN-6617 **before running**. Start from this SHA on a new result branch in a clean, complete, dedicated checkout; do not run on `main` or an app-owned checkout.
2. Use Node 24 and `npm ci`. Set `SOURCE_SHA` to the SHA recorded in Linear and `MANIFEST` to a new absolute path outside the checkout. Run the command below and save its output. The script checks `HEAD`, verifies the outputs, and records the fixed SHA and UTC start time. If it exits nonzero, reports an out-of-scope reference, or has no changes, **do not push**.
3. Validate the manifest, diff scope, references and image quality as specified in KUN-6617. Retain the manifest and logs outside the repo. Push only the validated result branch, with a create-only lease: set `RESULT_REF` to the full new `refs/heads/...` ref and use `git push --force-with-lease="$RESULT_REF:" origin "HEAD:$RESULT_REF"`, which must not overwrite an existing ref. Open a separate PR for the operator to merge. After merge, verify the existing Pages deployment's artifact size and the WebP bytes served to the public.
4. After new publications switch to WebP, repeat the procedure for any remaining legacy images, using a newly recorded `main` SHA.

```bash
node scripts/webp-migration.mjs --migrate --source-sha "$SOURCE_SHA" --manifest "$MANIFEST"
```

For read-only inspection of a complete checkout, use Node 24, run `npm ci`, then run `node scripts/webp-migration.mjs --check`. It reports missing local image references and remaining legacy images; missing references make the command exit non-zero. Use a committed snapshot so new images are part of the inspected tree.

Besides deck and archive references, the migration can update the four KUN-6617-approved CSS poster URLs in `docs/mockups/kun-377-archive-designs/index.html`. Other references to images being migrated still stop the run.

## E2E Check

1. Generate a slide from voicevox-calling.
2. Open the publish result URL shown in voicevox-calling.
3. Open `https://kunihiros.github.io/vvc-generated/`.
4. Confirm the generated slide appears in the archive, can be filtered by its generated month, can be sorted Newest/Oldest, and opens from `Open` in a separate tab.
5. If GitHub Pages appears stale, wait for the workflow to finish and retry with a cache-busting query such as `?v=<timestamp>`.

If a push that changes `.github/workflows/pages.yml` is rejected with a missing `workflow` scope, update the workflow through an authenticated GitHub UI/app/connector or use a token that has the `workflow` scope.
