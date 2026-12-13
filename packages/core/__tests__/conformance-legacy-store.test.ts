/**
 * A store written against 1.0, before attachments: its records carry no
 * `attachments` key and it implements no `attachmentUrls`. The contract lets
 * it ("a store that predates attachments may leave it out, which reads as
 * none"), and a minor only adds conformance cases skipped for a store without
 * the new optional member — so it must still pass the whole suite.
 */

import { type CommentRecord, createCollectionStore, type FeedbackRecord, type SitepingStore } from "../src/index.js";
import { testSitepingStore } from "../src/testing.js";

/** `record` as a 1.0 store returns it: no `attachments` on it, nor on its thread. */
function withoutAttachments<T extends FeedbackRecord | CommentRecord | null>(record: T): T {
  if (!record) return record;
  const { attachments: _attachments, ...rest } = record as T & { attachments?: unknown };
  if ("comments" in rest && Array.isArray(rest.comments)) {
    return { ...rest, comments: rest.comments.map((comment) => withoutAttachments(comment)) } as T;
  }
  return rest as T;
}

function createLegacyStore(): SitepingStore {
  let feedbacks: FeedbackRecord[] = [];
  let counter = 1;
  const engine = createCollectionStore({
    load: () => feedbacks,
    persist: (next) => {
      feedbacks = next;
    },
    generateId: () => `legacy-${counter++}`,
    comments: true,
  });
  const { attachmentUrls: _new, canKeepAttachments: _newToo, ...legacy } = engine;
  return {
    ...legacy,
    createFeedback: async (data) => withoutAttachments(await engine.createFeedback(data)),
    createFeedbackIfAbsent: async (data) => {
      const outcome = await engine.createFeedbackIfAbsent(data);
      return { ...outcome, feedback: withoutAttachments(outcome.feedback) };
    },
    findByClientId: async (clientId) => withoutAttachments(await engine.findByClientId(clientId)),
    getFeedbacks: async (query) => {
      const page = await engine.getFeedbacks(query);
      return { ...page, feedbacks: page.feedbacks.map((feedback) => withoutAttachments(feedback)) };
    },
    updateFeedback: async (id, data) => withoutAttachments(await engine.updateFeedback(id, data)),
    ...(engine.addComment && {
      addComment: async (feedbackId: string, data: Parameters<NonNullable<SitepingStore["addComment"]>>[1]) =>
        withoutAttachments(await engine.addComment?.(feedbackId, data)) as CommentRecord,
    }),
    ...(engine.addCommentIfAbsent && {
      addCommentIfAbsent: async (
        feedbackId: string,
        data: Parameters<NonNullable<SitepingStore["addCommentIfAbsent"]>>[1],
      ) => {
        const outcome = await engine.addCommentIfAbsent?.(feedbackId, data);
        if (!outcome) throw new Error("no addCommentIfAbsent");
        return { ...outcome, comment: withoutAttachments(outcome.comment) };
      },
    }),
  };
}

testSitepingStore(createLegacyStore);
