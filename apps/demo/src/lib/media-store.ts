import { createMediaServeHandler, createMediaStorage } from "@siteping/screenshot-storage";
import { createMemoryObjectStore } from "@siteping/screenshot-storage/memory";

/**
 * Where the demo keeps attached images and videos: process memory, served
 * by `/api/siteping/media/<key>`. Emptied with the feedback store every
 * 10 minutes (see `memory-store.ts`). A real deployment points
 * `createMediaStorage` at an S3-compatible bucket or the filesystem.
 */
/**
 * Origin the files are served from: an attachment URL is absolute, and
 * clients load only https ones (or http on this machine). `SITEPING_PUBLIC_URL`
 * for a self-hosted copy of the demo; siteping.dev in production, this
 * machine in development.
 */
const PUBLIC_URL = (
  process.env.SITEPING_PUBLIC_URL ??
  (process.env.NODE_ENV === "production" ? "https://siteping.dev" : "http://localhost:3000")
).replace(/\/+$/, "");

// Demo limits: smaller than the server defaults, the files live in memory.
export const DEMO_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const DEMO_MAX_VIDEO_BYTES = 20 * 1024 * 1024;

/**
 * One budget for the whole demo, every visitor and project name together:
 * the files live in this process's memory until the next reset, so what
 * bounds them is a site-wide total, not a per-project one (any visitor may
 * make up a project name).
 */
export const DEMO_UPLOAD_LIMIT = {
  maxUploads: 100,
  maxBytes: 256 * 1024 * 1024,
  key: () => "demo",
};

type MediaObjects = ReturnType<typeof createMemoryObjectStore>;

// Singleton — shared by the API route and the media route, survives hot reloads.
const g = globalThis as typeof globalThis & { __sitepingMedia?: MediaObjects };
g.__sitepingMedia ??= createMemoryObjectStore({ publicBaseUrl: `${PUBLIC_URL}/api/siteping/media` });

export const mediaObjects: MediaObjects = g.__sitepingMedia;
export const mediaStorage = createMediaStorage(mediaObjects);
export const mediaServeHandler = createMediaServeHandler(mediaObjects, {
  // A reset deletes the files: no cache should outlive it by much.
  cacheControl: "public, max-age=600",
});

/** Drop every stored file — with the feedback store's reset. */
export async function clearMedia(): Promise<void> {
  await Promise.all(mediaObjects.keys().map((key) => mediaObjects.remove(key)));
}
