# AMS V2 dataset mappings

One file per dataset: `<datasetId>.mapping.json` (for example `ads-performance-v1.mapping.json`).

It says which Parquet columns are the version, the Global Account, the hour, the dimensions (the record's identity) and the metrics. The V2 worker only processes a file when its dataset's mapping exists, has `"confirmed": true`, and lists exactly the file's columns and types.

Create it from a real delivered file (read-only):

```bash
node scripts/ams-v2-inspect.js --realm EU --latest --rows 3 --write
```

Then review the file by hand:
- `fields.version` must be the stream batch version column, and must not be listed in `dimensions`.
- `fields.advertiserAccountId` must be the Global Account column (`amzn1.ads-account.g.…`).
- `fields.hourStart` must be the hour's start time (UTC unless you set `hourStartIsUtc` to false).
- `dimensions` must contain every column that identifies a record (ids, placement, hour, ...).
- `metrics` must contain every measure (impressions, clicks, cost, sales, ...).
- `report` maps the columns used for report rows (campaign, ad group, target, placement, impressions, clicks, cost, sales, purchases, units).

When it is right, set `"confirmed": true`, commit the file, and requeue any quarantined files:

```bash
node scripts/ams-v2-reprocess.js --apply
```

If Amazon adds or changes columns later, files are quarantined with the exact difference; update the mapping the same way.
