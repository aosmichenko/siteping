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
    // 51.5 → 53.5 kB with attachments: the feedback form's wiring, the upload hook, the English strings.
    // The tray, the gallery and the helpers they share load with the panel or the first picked file.
    limit: "54.5 KB",
    gzip: true,
  },
  {
    name: "React entry first load (react.js + static imports)",
    path: firstLoad(dir, "dist/react.js"),
    // 52.1 → 54.1 kB with attachments, as the ESM entry.
    limit: "55.5 KB",
    gzip: true,
  },
  {
    name: "Panel, on first open (lazy)",
    path: lazyLoad(dir, "dist/index.js", /^panel-/),
    // 20.9 → 26.1 kB: the reply box's attachment tray, the gallery and its CSS, the image re-encoder;
    // → 27.5 kB with the Record button, a keyboard-reachable retry and numbered names.
    limit: "29 KB",
    gzip: true,
  },
  {
    name: "Locale dictionaries, all eight summed (lazy)",
    path: lazyLoad(dir, "dist/index.js", /^(de|es|fr|it|ja|ko|pt|ru)-/),
    // 17.0 → 19.0 kB: 14 attachment strings per locale; → 20.3 kB with the
    // video fallback's and the Record button's 9.
    limit: "21.5 KB",
    gzip: true,
  },
  {
    name: "IIFE script bundle (index.global.js)",
    path: "dist/index.global.js",
    // 145.8 → 152.7 kB with attachments (the tray, the gallery, the image re-encoder);
    // → 155.1 kB with the video fallback and location stripping (lazy chunks, inlined here);
    // → 158.1 kB with direct uploads and the screen recorder.
    limit: "159.5 KB",
    gzip: true,
  },
];
