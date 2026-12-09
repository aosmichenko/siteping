// Bundle budgets, gzipped. A budget covers what the browser downloads for a
// load step — an entry with every chunk it imports statically, or what a
// dynamic import adds — not a single file (see scripts/size-limit.mjs).
// Each limit is the measured size plus 1 kB, rounded up to the next 0.5 kB;
// raising one follows CONTRIBUTING "Bundle budgets".
import { fileURLToPath } from "node:url";
import { firstLoad, lazyLoad } from "../../scripts/size-limit.mjs";

const dir = fileURLToPath(new URL(".", import.meta.url));

export default [
  {
    name: "ESM first load (index.js + static chunks)",
    path: firstLoad(dir, "dist/index.js"),
    // 51.5 → 54.2 kB with attachments: the upload wiring and the shared chunks the lazy tray splits off.
    limit: "55.5 KB",
    gzip: true,
  },
  {
    name: "React entry first load (react.js + static imports)",
    path: firstLoad(dir, "dist/react.js"),
    // 52.1 → 54.8 kB with attachments, as the ESM entry.
    limit: "56 KB",
    gzip: true,
  },
  {
    name: "Panel, on first open (lazy)",
    path: lazyLoad(dir, "dist/index.js", /^panel-/),
    // 20.9 → 24.8 kB: the reply box's attachment tray, the gallery and its enlarge-in-place.
    limit: "26 KB",
    gzip: true,
  },
  {
    name: "Locale dictionaries, all eight summed (lazy)",
    path: lazyLoad(dir, "dist/index.js", /^(de|es|fr|it|ja|ko|pt|ru)-/),
    // 17.0 → 19.0 kB: 14 attachment strings per locale.
    limit: "20 KB",
    gzip: true,
  },
  {
    name: "IIFE script bundle (index.global.js)",
    path: "dist/index.global.js",
    // 145.8 → 152.3 kB with attachments (the tray, the gallery, the image re-encoder).
    limit: "153.5 KB",
    gzip: true,
  },
];
