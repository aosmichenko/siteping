import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { type APIRequestContext, expect, type Page, type TestInfo, test } from "@playwright/test";
import type { FeedbackResponse, FeedbackResponseList, MediaAttachment } from "../packages/core/src/index.js";

/**
 * Image and video attachments, end to end — the widget's feedback form and
 * reply box, and the inbox's, against the real handler with a media storage
 * (see `stack-server.mjs`): pick files, upload them, send, and see them
 * rendered back — the video actually loading, over byte ranges.
 */

const ORIGIN = "http://localhost:3998";
const API = `${ORIGIN}/api/siteping`;
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/media/${name}`, import.meta.url));
const PNG = fixture("shot.png");
/** A JPEG whose EXIF carries a recognizable stand-in for a phone's GPS position. */
const PHOTO_WITH_EXIF = fixture("photo-with-exif.jpg");
const EXIF_MARKER = "SITEPING-GPS-48.8584N-2.2945E";
/** A QuickTime clip tagged as a phone tags it: `com.apple.quicktime.location.ISO6709`, make. */
const VIDEO_WITH_LOCATION = fixture("clip-location.mov");
const VIDEO_LOCATION = "+48.8584+002.2945";

function projectFor(testInfo: TestInfo): string {
  return `attach-${testInfo.project.name}-${testInfo.testId}-${testInfo.repeatEachIndex}-${testInfo.retry}`;
}

async function listFeedbacks(request: APIRequestContext, projectName: string): Promise<FeedbackResponse[]> {
  const res = await request.get(`${API}?projectName=${encodeURIComponent(projectName)}&limit=100`);
  expect(res.ok()).toBe(true);
  return ((await res.json()) as FeedbackResponseList).feedbacks;
}

/** The video fixture this browser plays: Playwright's Chromium has no H.264. */
async function playableVideo(page: Page): Promise<{ path: string; name: string }> {
  const mp4 = await page.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"'));
  return mp4 ? { path: fixture("clip.mp4"), name: "clip.mp4" } : { path: fixture("clip.webm"), name: "clip.webm" };
}

async function openWidgetPage(page: Page, project: string): Promise<void> {
  await page.goto(`${ORIGIN}/?${new URLSearchParams({ project })}`);
  await page.waitForFunction(() => !!document.querySelector("siteping-widget")?.shadowRoot?.querySelector(".sp-fab"));
}

async function clickInShadow(page: Page, selector: string): Promise<void> {
  await page.waitForFunction(
    (sel) => !!document.querySelector("siteping-widget")?.shadowRoot?.querySelector(sel),
    selector,
  );
  await page.evaluate((sel) => {
    document.querySelector("siteping-widget")?.shadowRoot?.querySelector<HTMLElement>(sel)?.click();
  }, selector);
}

/** Whether the `<video>` matching `selector` (in the widget's shadow root, or the page) loaded its metadata. */
function videoLoaded(page: Page, selector: string, inShadow: boolean): Promise<boolean> {
  return page.evaluate(
    ({ sel, shadow }) => {
      const root = shadow ? document.querySelector("siteping-widget")?.shadowRoot : document;
      const video = root?.querySelector<HTMLVideoElement>(sel);
      return !!video && video.readyState >= HTMLMediaElement.HAVE_METADATA && video.duration > 0;
    },
    { sel: selector, shadow: inShadow },
  );
}

test.describe("Attachments", () => {
  test("the feedback form uploads an image and a video, and the panel shows and plays them", async ({
    page,
    request,
  }, testInfo) => {
    const project = projectFor(testInfo);
    await openWidgetPage(page, project);
    const video = await playableVideo(page);

    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="annotate"]');
    await page.waitForFunction(() => !!document.querySelector("div[style*='crosshair']"));
    const box = await page.locator("#target-element").boundingBox();
    if (!box) throw new Error("#target-element has no box");
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 210, box.y + 50, { steps: 5 });
    await page.mouse.up();

    // The form learned from the list that the server takes files.
    const attach = page.getByRole("button", { name: "Attach images or videos" });
    await expect(attach).toBeVisible();
    await page.click("button[data-type='bug']");
    await page.fill("textarea", "The hero overlaps the header");
    const uploads = page.waitForResponse(
      (r) => r.url().startsWith(API) && r.request().headers()["content-type"]?.startsWith("video/") === true,
    );
    await page.locator('input[type="file"]').setInputFiles([PNG, video.path]);
    expect((await uploads).status()).toBe(201);

    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled();
    const posted = page.waitForResponse(
      (r) =>
        r.url() === API &&
        r.request().method() === "POST" &&
        r.request().postData()?.includes('"annotations"') === true,
    );
    await send.click();
    const created = (await (await posted).json()) as FeedbackResponse;
    expect(created.attachments?.map((a) => [a.kind, a.name])).toEqual([
      ["image", "shot.png"],
      ["video", video.name],
    ]);

    const [stored] = await listFeedbacks(request, project);
    expect(stored?.attachments).toHaveLength(2);
    for (const attachment of stored?.attachments ?? []) {
      expect(attachment.url.startsWith(`${API}/media/siteping-media-`)).toBe(true);
    }

    // The panel's detail view: the image, and the video — which loads.
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="chat"]');
    await clickInShadow(page, ".sp-card");
    await page.waitForFunction(
      () => !!document.querySelector("siteping-widget")?.shadowRoot?.querySelector(".sp-detail .sp-attachment-image"),
    );
    await expect.poll(() => videoLoaded(page, ".sp-detail .sp-attachment-video", true), { timeout: 10_000 }).toBe(true);
    // The gallery's styles come with the panel, not the first-load stylesheet: they must still apply.
    const galleryDisplay = await page.evaluate(() => {
      const gallery = document
        .querySelector("siteping-widget")
        ?.shadowRoot?.querySelector(".sp-detail .sp-attachments");
      return gallery ? getComputedStyle(gallery).display : null;
    });
    expect(galleryDisplay).toBe("grid");
  });

  test("a reply can be a video alone, from the widget; the inbox shows it and answers with an image", async ({
    page,
    request,
  }, testInfo) => {
    const project = projectFor(testInfo);
    const seeded = await request.post(API, {
      data: {
        projectName: project,
        type: "question",
        message: "Which font size?",
        url: "/",
        viewport: "1280x720",
        userAgent: "e2e",
        authorName: "Seeder",
        authorEmail: "seed@example.com",
        annotations: [],
        clientId: `seed-${Math.random().toString(36).slice(2)}`,
      },
    });
    expect(seeded.status()).toBe(201);

    await openWidgetPage(page, project);
    const video = await playableVideo(page);
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="chat"]');
    await clickInShadow(page, ".sp-card");
    await page.waitForFunction(
      () => !!document.querySelector("siteping-widget")?.shadowRoot?.querySelector(".sp-detail textarea"),
    );
    // The reply box's file input lives in the shadow root, beside its tray.
    const uploaded = page.waitForResponse(
      (r) => r.url().startsWith(API) && r.request().headers()["content-type"]?.startsWith("video/") === true,
    );
    await page.locator("siteping-widget").locator('.sp-detail input[type="file"]').setInputFiles(video.path);
    expect((await uploaded).status()).toBe(201);
    const replied = page.waitForResponse(
      (r) =>
        r.url() === API && r.request().method() === "POST" && r.request().postData()?.includes("feedbackId") === true,
    );
    // Wait for the tile to settle, then send with no text at all.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            !!document
              .querySelector("siteping-widget")
              ?.shadowRoot?.querySelector<HTMLElement>(".sp-thread-tray [role='listitem']")
              ?.title.includes("KB"),
        ),
      )
      .toBe(true);
    await clickInShadow(page, ".sp-thread-foot .sp-btn-primary");
    expect((await replied).status()).toBe(201);
    await expect
      .poll(() => videoLoaded(page, ".sp-comment .sp-attachment-video", true), { timeout: 10_000 })
      .toBe(true);

    // The inbox: the reviewer's video in the thread, and a reply with an image.
    await page.goto(`${ORIGIN}/inbox?${new URLSearchParams({ project, author: "Studio" })}`);
    await page.locator(".spd-list").waitFor();
    await page.locator(".spd-list").focus();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("region", { name: /Feedback details/ });
    await expect
      .poll(() => videoLoaded(page, ".spd-comment .spd-attachment-video", false), { timeout: 10_000 })
      .toBe(true);

    await drawer.getByRole("textbox", { name: "Reply to the client…" }).fill("Like this?");
    const imageUpload = page.waitForResponse(
      (r) => r.url().startsWith(API) && r.request().headers()["content-type"] === "image/png",
    );
    await drawer.locator('input[type="file"]').setInputFiles(PNG);
    expect((await imageUpload).status()).toBe(201);
    await expect(drawer.locator(".spd-attach-tile[data-state='done']")).toHaveCount(1);
    const answered = page.waitForResponse(
      (r) =>
        r.url() === API && r.request().method() === "POST" && r.request().postData()?.includes("feedbackId") === true,
    );
    await drawer.getByRole("button", { name: "Send" }).click();
    expect((await answered).status()).toBe(201);
    await expect(drawer.locator(".spd-comment .spd-attachment-image")).toHaveCount(1);

    const [stored] = await listFeedbacks(request, project);
    const thread = stored?.comments?.map((c) => [c.body, c.attachments?.map((a: MediaAttachment) => a.kind)]);
    expect(thread).toEqual([
      ["", ["video"]],
      ["Like this?", ["image"]],
    ]);
  });

  test("with direct uploads, files go from the browser straight to the bucket, in the widget and the inbox", async ({
    page,
    request,
  }, testInfo) => {
    const project = projectFor(testInfo);
    const DIRECT_API = `${ORIGIN}/api/siteping-direct`;
    const BUCKET = "http://localhost:3997/media/";
    // Nothing but JSON may reach the endpoint: the files go to the bucket.
    const filesToEndpoint: string[] = [];
    page.on("request", (r) => {
      if (r.url().startsWith(DIRECT_API) && /^(image|video)\//.test(r.headers()["content-type"] ?? "")) {
        filesToEndpoint.push(r.url());
      }
    });
    const puts: number[] = [];
    page.on("response", (r) => {
      if (r.request().method() === "PUT" && r.url().startsWith(BUCKET)) puts.push(r.status());
    });

    await page.goto(`${ORIGIN}/?${new URLSearchParams({ project, endpoint: "/api/siteping-direct" })}`);
    await page.waitForFunction(() => !!document.querySelector("siteping-widget")?.shadowRoot?.querySelector(".sp-fab"));
    const video = await playableVideo(page);
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="annotate"]');
    await page.waitForFunction(() => !!document.querySelector("div[style*='crosshair']"));
    const box = await page.locator("#target-element").boundingBox();
    if (!box) throw new Error("#target-element has no box");
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 210, box.y + 50, { steps: 5 });
    await page.mouse.up();
    await page.click("button[data-type='bug']");
    await page.fill("textarea", "Recorded the glitch");
    await page.locator('input[type="file"]').setInputFiles([PNG, video.path]);
    // Both signed PUTs accepted by the bucket — CORS, signed type and size included.
    await expect.poll(() => puts, { timeout: 15_000 }).toEqual([200, 200]);

    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled();
    const posted = page.waitForResponse(
      (r) =>
        r.url() === DIRECT_API &&
        r.request().method() === "POST" &&
        r.request().postData()?.includes('"annotations"') === true,
    );
    await send.click();
    const created = (await (await posted).json()) as FeedbackResponse;
    expect(created.attachments?.map((a) => [a.kind, a.name, a.url.startsWith(BUCKET)])).toEqual([
      ["image", "shot.png", true],
      ["video", video.name, true],
    ]);
    expect(filesToEndpoint).toEqual([]);

    // The panel plays the video from the bucket.
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="chat"]');
    await clickInShadow(page, ".sp-card");
    await expect.poll(() => videoLoaded(page, ".sp-detail .sp-attachment-video", true), { timeout: 10_000 }).toBe(true);

    // The inbox replies with an image the same way.
    await page.goto(
      `${ORIGIN}/inbox?${new URLSearchParams({ project, author: "Studio", endpoint: "/api/siteping-direct" })}`,
    );
    await page.locator(".spd-list").waitFor();
    await page.locator(".spd-list").focus();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("region", { name: /Feedback details/ });
    await drawer.getByRole("textbox", { name: "Reply to the client…" }).fill("Fixed, see");
    await drawer.locator('input[type="file"]').setInputFiles(PNG);
    await expect(drawer.locator(".spd-attach-tile[data-state='done']")).toHaveCount(1, { timeout: 15_000 });
    expect(puts).toEqual([200, 200, 200]);
    await drawer.getByRole("button", { name: "Send" }).click();
    await expect(drawer.locator(".spd-comment .spd-attachment-image")).toHaveCount(1);
    expect(filesToEndpoint).toEqual([]);

    const [stored] = await (async () => {
      const res = await request.get(`${DIRECT_API}?projectName=${encodeURIComponent(project)}&limit=100`);
      return ((await res.json()) as FeedbackResponseList).feedbacks;
    })();
    expect(stored?.comments?.[0]?.attachments?.[0]?.url.startsWith(BUCKET)).toBe(true);
  });

  test("a visitor records the screen: the recording uploads as a video and plays in the panel", async ({
    page,
    browserName,
  }, testInfo) => {
    const project = projectFor(testInfo);
    // Headless WebKit on macOS shares a mock screen for real — and enforces
    // Safari's rule that a page asks for it from within the click. Chromium's and
    // Firefox's pickers cannot be driven: what they would share is an
    // animated canvas. MediaRecorder, the upload and playback are real.
    if (browserName !== "webkit") {
      await page.addInitScript(() => {
        navigator.mediaDevices.getDisplayMedia = async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 320;
          canvas.height = 240;
          const context = canvas.getContext("2d");
          let frame = 0;
          setInterval(() => {
            if (!context) return;
            frame += 12;
            context.fillStyle = `hsl(${frame % 360} 80% 50%)`;
            context.fillRect(0, 0, 320, 240);
          }, 33);
          return canvas.captureStream(30);
        };
      });
    }
    await openWidgetPage(page, project);
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="annotate"]');
    await page.waitForFunction(() => !!document.querySelector("div[style*='crosshair']"));
    const box = await page.locator("#target-element").boundingBox();
    if (!box) throw new Error("#target-element has no box");
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 210, box.y + 50, { steps: 5 });
    await page.mouse.up();
    await page.click("button[data-type='bug']");
    await page.fill("textarea", "Watch the menu flicker");

    // Serious and critical WCAG 2.1 A/AA findings on the form, Record and Stop included.
    const formViolations = async () => {
      // Every finite animation ended first, as a11y.spec.ts does: mid fade-in
      // (Send turning enabled), axe samples colours lighter than they rest.
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter((animation) => animation.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY)
            .map((animation) => animation.finished.catch(() => undefined)),
        ),
      );
      const { violations } = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .include('[data-siteping-ignore="true"]')
        .analyze();
      return violations
        .filter((v) => v.impact === "serious" || v.impact === "critical")
        .map((v) => ({ rule: v.id, targets: v.nodes.map((n) => `${n.target.join(",")} ${n.html}`) }));
    };
    const record = page.getByRole("button", { name: "Record the screen as a video" });
    // A browser that cannot record (Playwright's WebKit on Linux has no
    // MediaRecorder) gets no Record button, Attach only.
    if (!(await page.evaluate(() => typeof MediaRecorder === "function"))) {
      await expect(page.getByRole("button", { name: "Attach images or videos" })).toBeVisible();
      await expect(record).toHaveCount(0);
      return;
    }
    await expect(record).toBeVisible();
    expect(await formViolations()).toEqual([]);
    await record.click();
    const stop = page.getByRole("button", { name: "Stop recording" });
    await expect(stop).toBeVisible();
    await expect(stop).toHaveAttribute("aria-pressed", "true");
    expect(await formViolations()).toEqual([]);
    // Send waits while the recording runs.
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    // The running time, beside the button.
    await expect(page.locator('button[aria-label="Stop recording"] + span')).toHaveText("0:02", { timeout: 10_000 });
    const uploaded = page.waitForResponse(
      (r) => r.url().startsWith(API) && r.request().headers()["content-type"]?.startsWith("video/") === true,
    );
    await stop.click();
    expect((await uploaded).status()).toBe(201);
    await expect(page.getByRole("button", { name: "Record the screen as a video" })).toBeVisible();

    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled({ timeout: 10_000 });
    const posted = page.waitForResponse(
      (r) =>
        r.url() === API &&
        r.request().method() === "POST" &&
        r.request().postData()?.includes('"annotations"') === true,
    );
    await send.click();
    const created = (await (await posted).json()) as FeedbackResponse;
    const [recording] = created.attachments ?? [];
    expect(recording?.kind).toBe("video");
    expect(recording?.name).toMatch(/^screen-recording-\d{4}-\d{2}-\d{2}-\d{4}\.(mp4|webm)$/);
    expect(["video/mp4", "video/webm"]).toContain(recording?.mimeType);
    expect(recording?.size).toBeGreaterThan(1000);

    // It plays — with its length known, so it can be sought.
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="chat"]');
    await clickInShadow(page, ".sp-card");
    await expect.poll(() => videoLoaded(page, ".sp-detail .sp-attachment-video", true), { timeout: 10_000 }).toBe(true);
    const duration = await page.evaluate(
      () =>
        document
          .querySelector("siteping-widget")
          ?.shadowRoot?.querySelector<HTMLVideoElement>(".sp-detail .sp-attachment-video")?.duration,
    );
    expect(Number.isFinite(duration)).toBe(true);
  });

  test("the composers' buttons stay on one line in every locale, the recording timer included", async ({
    page,
    request,
    browserName,
  }, testInfo) => {
    // Layout, measured once: Chromium at the panel's width, as reviewers measure it.
    test.skip(browserName !== "chromium", "measured in Chromium");
    // What the browser would share: a canvas, so Record can start (see the recording test).
    await page.addInitScript(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.getContext("2d")?.fillRect(0, 0, 10, 10);
        return canvas.captureStream(5);
      };
    });
    /** The row's height, and how far a child sticks out of it. */
    const rowOf = (selector: string, inShadow: boolean) =>
      page.evaluate(
        ({ sel, shadow }) => {
          const root = shadow ? document.querySelector("siteping-widget")?.shadowRoot : document;
          const row = root?.querySelector(sel);
          if (!row) return null;
          const box = row.getBoundingClientRect();
          let overflow = 0;
          for (const child of row.querySelectorAll("*")) {
            const r = child.getBoundingClientRect();
            if (r.width > 0) overflow = Math.max(overflow, r.right - box.right, box.left - r.left);
          }
          return { height: Math.round(box.height), overflow: Math.round(overflow) };
        },
        { sel: selector, shadow: inShadow },
      );
    const oneLine = { height: expect.any(Number), overflow: 0 };
    for (const locale of ["en", "fr", "de", "es", "it", "pt", "ru", "ja", "ko"]) {
      const project = `${projectFor(testInfo)}-${locale}`;
      const seeded = await request.post(API, {
        data: {
          projectName: project,
          type: "question",
          message: "Which size?",
          url: "/",
          viewport: "1280x720",
          userAgent: "e2e",
          authorName: "Seeder",
          authorEmail: "seed@example.com",
          annotations: [],
          clientId: `seed-${Math.random().toString(36).slice(2)}`,
        },
      });
      expect(seeded.status()).toBe(201);
      await page.goto(`${ORIGIN}/?${new URLSearchParams({ project, locale })}`);
      await page.waitForFunction(
        () => !!document.querySelector("siteping-widget")?.shadowRoot?.querySelector(".sp-fab"),
      );
      await clickInShadow(page, ".sp-fab");
      await clickInShadow(page, '[data-item-id="chat"]');
      await clickInShadow(page, ".sp-card");
      await page.waitForFunction(
        () =>
          !!document
            .querySelector("siteping-widget")
            ?.shadowRoot?.querySelector(".sp-thread-foot button[aria-pressed]"),
      );
      const reply = await rowOf(".sp-thread-foot", true);
      expect(reply, `${locale}: reply footer`).toEqual(oneLine);
      expect(reply?.height, `${locale}: reply footer`).toBeLessThanOrEqual(36);
      // Recording: the running time joins the row.
      await clickInShadow(page, ".sp-thread-foot button[aria-pressed='false']");
      await page.waitForFunction(
        () =>
          !!document
            .querySelector("siteping-widget")
            ?.shadowRoot?.querySelector(".sp-thread-foot button[aria-pressed='true'] + span"),
      );
      const recording = await rowOf(".sp-thread-foot", true);
      expect(recording, `${locale}: reply footer while recording`).toEqual(oneLine);
      expect(recording?.height, `${locale}: reply footer while recording`).toBeLessThanOrEqual(36);

      await page.goto(`${ORIGIN}/inbox?${new URLSearchParams({ project, locale, author: "Studio" })}`);
      await page.locator(".spd-list").waitFor();
      await page.locator(".spd-list").focus();
      await page.keyboard.press("j");
      await page.keyboard.press("Enter");
      await page.locator(".spd-thread-actions").waitFor();
      const inbox = await rowOf(".spd-thread-actions", false);
      expect(inbox, `${locale}: inbox reply actions`).toEqual(oneLine);
      expect(inbox?.height, `${locale}: inbox reply actions`).toBeLessThanOrEqual(36);
    }
  });

  test("a phone video's location never leaves the browser", async ({ page, request }, testInfo) => {
    const project = projectFor(testInfo);
    // What the browser sends — the server strips too, so look before it does.
    // Chromium and WebKit do not hand a Blob body to Playwright: keep it here.
    await page.addInitScript(() => {
      const sent: Blob[] = [];
      (window as unknown as { __sentBlobs: Blob[] }).__sentBlobs = sent;
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (body) {
        if (body instanceof Blob) sent.push(body);
        return send.call(this, body);
      };
    });
    await openWidgetPage(page, project);
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="annotate"]');
    await page.waitForFunction(() => !!document.querySelector("div[style*='crosshair']"));
    const box = await page.locator("#target-element").boundingBox();
    if (!box) throw new Error("#target-element has no box");
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 210, box.y + 50, { steps: 5 });
    await page.mouse.up();
    await page.fill("textarea", "Filmed on my phone");
    const answered = page.waitForResponse(
      (r) => r.url().startsWith(API) && r.request().headers()["content-type"] === "video/quicktime",
    );
    await page.locator('input[type="file"]').setInputFiles(VIDEO_WITH_LOCATION);
    expect((await answered).status()).toBe(201);
    const attachment = (await (await answered).json()) as MediaAttachment;

    const { readFileSync } = await import("node:fs");
    const original = readFileSync(VIDEO_WITH_LOCATION);
    expect(original.includes(Buffer.from(VIDEO_LOCATION))).toBe(true);
    const body = Buffer.from(
      await page.evaluate(async () => {
        const [blob] = (window as unknown as { __sentBlobs: Blob[] }).__sentBlobs;
        return blob ? Array.from(new Uint8Array(await blob.arrayBuffer())) : [];
      }),
    );
    expect(body.length).toBe(original.length);
    expect(body.includes(Buffer.from(VIDEO_LOCATION))).toBe(false);
    expect(body.includes(Buffer.from("SitePingPhone"))).toBe(false);
    const stored = await (await request.get(attachment.url)).body();
    expect(stored.includes(Buffer.from(VIDEO_LOCATION))).toBe(false);
  });

  test("a video the browser cannot play offers its file instead, in the panel and in the inbox", async ({
    page,
    request,
  }, testInfo) => {
    const project = projectFor(testInfo);
    const clientId = `seed-${Math.random().toString(36).slice(2)}`;
    // An MP4 by its signature, nothing a decoder can read past it.
    const ftyp = Buffer.from([0, 0, 0, 0x18, ...Buffer.from("ftypisom"), 0, 0, 2, 0, ...Buffer.from("isommp41")]);
    const broken = Buffer.concat([ftyp, Buffer.alloc(4096, 0x5a)]);
    const upload = await request.post(
      `${API}?${new URLSearchParams({ projectName: project, clientId, name: "broken.mp4" })}`,
      { headers: { "Content-Type": "video/mp4" }, data: broken },
    );
    expect(upload.status()).toBe(201);
    const attachment = (await upload.json()) as MediaAttachment;
    const seeded = await request.post(API, {
      data: {
        projectName: project,
        type: "bug",
        message: "Recorded on my phone",
        url: "/",
        viewport: "1280x720",
        userAgent: "e2e",
        authorName: "Seeder",
        authorEmail: "seed@example.com",
        annotations: [],
        clientId,
        attachments: [attachment],
      },
    });
    expect(seeded.status()).toBe(201);

    await openWidgetPage(page, project);
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="chat"]');
    await clickInShadow(page, ".sp-card");
    const panelDownload = page.locator("siteping-widget").locator(".sp-detail .sp-attachment-unplayable a");
    await expect(panelDownload).toHaveText("Download", { timeout: 10_000 });
    await expect(panelDownload).toHaveAttribute("href", attachment.url);
    await expect(panelDownload).toHaveAccessibleName("Download broken.mp4");
    await expect(page.locator("siteping-widget").locator(".sp-detail video")).toHaveCount(0);

    await page.goto(`${ORIGIN}/inbox?${new URLSearchParams({ project })}`);
    await page.locator(".spd-list").waitFor();
    await page.locator(".spd-list").focus();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("region", { name: /Feedback details/ });
    const inboxDownload = drawer.getByRole("link", { name: "Download broken.mp4" });
    await expect(inboxDownload).toBeVisible({ timeout: 10_000 });
    await expect(inboxDownload).toHaveAttribute("href", attachment.url);
    await expect(drawer.locator("video")).toHaveCount(0);
  });

  test("a photo's EXIF never leaves the browser, and deleting the feedback deletes its files", async ({
    page,
    request,
  }, testInfo) => {
    const project = projectFor(testInfo);
    await openWidgetPage(page, project);
    await clickInShadow(page, ".sp-fab");
    await clickInShadow(page, '[data-item-id="annotate"]');
    await page.waitForFunction(() => !!document.querySelector("div[style*='crosshair']"));
    const box = await page.locator("#target-element").boundingBox();
    if (!box) throw new Error("#target-element has no box");
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 210, box.y + 50, { steps: 5 });
    await page.mouse.up();
    await page.fill("textarea", "Photo from my phone");
    const uploaded = page.waitForResponse(
      (r) => r.url().startsWith(API) && r.request().headers()["content-type"]?.startsWith("image/") === true,
    );
    await page.locator('input[type="file"]').setInputFiles(PHOTO_WITH_EXIF);
    expect((await uploaded).status()).toBe(201);
    const posted = page.waitForResponse(
      (r) =>
        r.url() === API &&
        r.request().method() === "POST" &&
        r.request().postData()?.includes('"annotations"') === true,
    );
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const created = (await (await posted).json()) as FeedbackResponse;
    const [photo] = created.attachments ?? [];
    if (!photo) throw new Error("no attachment stored");

    // What the server stored: a JPEG still, without the EXIF block.
    const stored = await request.get(photo.url);
    expect(stored.status()).toBe(200);
    const bytes = await stored.body();
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect(bytes.includes(Buffer.from(EXIF_MARKER))).toBe(false);
    // The fixture itself does carry it.
    expect((await import("node:fs")).readFileSync(PHOTO_WITH_EXIF).includes(Buffer.from(EXIF_MARKER))).toBe(true);

    // The inbox enlarges the photo in place; Escape shrinks it without closing the drawer.
    await page.goto(`${ORIGIN}/inbox?${new URLSearchParams({ project })}`);
    await page.locator(".spd-list").waitFor();
    await page.locator(".spd-list").focus();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("region", { name: /Feedback details/ });
    const enlarge = drawer.getByRole("button", { name: `Enlarge ${photo.name}` });
    await enlarge.click();
    await expect(enlarge).toHaveAttribute("aria-expanded", "true");
    await enlarge.press("Escape");
    await expect(enlarge).toHaveAttribute("aria-expanded", "false");
    await expect(drawer).toBeVisible();

    // Deleting the feedback deletes its file from storage.
    const deleted = await request.delete(API, { data: { projectName: project, id: created.id } });
    expect(deleted.status()).toBe(200);
    expect((await request.get(photo.url)).status()).toBe(404);
  });
});
