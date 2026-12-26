# Bundle budgets

`frontend/scripts/bundle-report.mjs` measures the actual files emitted by
`vite build`. It lists every JavaScript and CSS chunk in `dist/assets/` with
raw and gzip sizes, writes `dist/bundle-report.json` and
`dist/bundle-report.txt`, and exits non-zero when a budget is exceeded.

Run it after a production build:

```bash
npm run build -w frontend
npm run bundle:report -w frontend
```

`frontend/bundle-budget.json` holds the baseline and a regression margin:

- `entryRawBytes` and `entryGzipBytes` cover the entry script referenced by
  `index.html`.
- `totalRawBytes` and `totalGzipBytes` cover every emitted JS and CSS chunk.
- `regressionMarginPercent` adds headroom before CI fails. The current margin
  is 5%.

The CI job `Frontend bundle budget` runs the build, the report, and uploads the
JSON and text reports as artifacts. When a budget fails, the output names the
offending chunk and its measured size.

Update the baseline deliberately when a justified change grows the bundle.
Do not raise the margin to hide a regression.
