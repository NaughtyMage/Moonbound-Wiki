# Moonbound Community Wiki V4

Open `index.html` locally to browse or search the almanac. Base XP/work describes crafting work units. Community notes appear in Field notes.

## Review a game patch

The live wiki is a self-contained `index.html`. Its embedded game data and illustrations serve as the comparison baseline. Use Node.js 22 or later and a full patch with the `data`, `icons`, `dungeons`, and `models` directories. Extract the archive into a separate folder and run from the wiki checkout.

```powershell
node tools/update-wiki.mjs ../extracted-assets ../patch-review
```

Choose a new output directory. Open its `index.html` locally and read `REVIEW.md` and `changes.json`. The JSON report includes previous and current values. Records with a shared, unique key are compared by identity. Arrays without a unique key are shown in full before and after. Icon changes measure bytes and can include changes to image encoding. Dungeon and model comparisons require a previous `patch-assets.json`.

After review, copy the staged `index.html` and `patch-assets.json` into the checkout together. Review the source data for material that should stay local before publishing. The updater writes only to the review directory and has no network or publishing step.

The public database and Raw data exports exclude planned classes, development fixtures, developer notes, and internal deployment and moderation settings. If a patch mentions an unreleased class elsewhere, the updater stops for review before writing the preview. Keep local patch reports outside the published checkout.
