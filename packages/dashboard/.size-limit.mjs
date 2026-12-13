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
    // 22.9 → 27.3 kB with attachments: the reply box's picker, the gallery with its
    // video fallback and their CSS (the upload transport and the image re-encoder load
    // with the first upload).
    limit: "28.5 KB",
    gzip: true,
  },
  {
    name: "Locale dictionaries, all eight summed (lazy)",
    path: lazyLoad(dir, "dist/index.js", /^(de|es|fr|it|ja|ko|pt|ru)-/),
    // 10.6 → 13.2 kB: 18 attachment strings per locale.
    limit: "14.5 KB",
    gzip: true,
  },
];
