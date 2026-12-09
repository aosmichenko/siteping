import { mediaServeHandler } from "@/lib/media-store";

// Attachments of the demo feedbacks, byte ranges included (Safari plays video only with them).
export const { GET, HEAD } = mediaServeHandler;
