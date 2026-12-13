import { createSitepingHandler } from "@siteping/server";
import { DEMO_MAX_IMAGE_BYTES, DEMO_MAX_VIDEO_BYTES, DEMO_UPLOAD_LIMIT, mediaStorage } from "@/lib/media-store";
import { memoryStore } from "@/lib/memory-store";

// Webhook notifications — uncomment to ping Slack/Discord on each new feedback.
// (Self-hosted demos: drop your incoming webhook URL into the env and you're done.)
//
// const SLACK_WEBHOOK = process.env.SITEPING_SLACK_WEBHOOK;
// const DISCORD_WEBHOOK = process.env.SITEPING_DISCORD_WEBHOOK;

export const { GET, POST, PATCH, DELETE, OPTIONS } = createSitepingHandler({
  store: memoryStore,
  // Demo only: everyone can wipe the in-memory store. Never do this on a
  // real deployment — set `apiKey` instead.
  requireAuthForDestructive: false,
  // Images and videos on feedbacks and replies, kept in memory for the demo.
  media: {
    storage: mediaStorage,
    maxImageBytes: DEMO_MAX_IMAGE_BYTES,
    maxVideoBytes: DEMO_MAX_VIDEO_BYTES,
    uploadLimit: DEMO_UPLOAD_LIMIT,
  },
  // webhooks: [
  //   ...(SLACK_WEBHOOK ? [{ url: SLACK_WEBHOOK, type: "slack" as const }] : []),
  //   ...(DISCORD_WEBHOOK ? [{ url: DISCORD_WEBHOOK, type: "discord" as const }] : []),
  // ],
});
