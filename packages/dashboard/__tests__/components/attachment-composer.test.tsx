// @vitest-environment jsdom

import type { AttachmentCapabilities, MediaAttachment } from "@siteping/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AttachButton,
  type AttachmentPicker,
  AttachmentTiles,
  fileDropHandlers,
  useAttachmentPicker,
} from "../../src/components/attachments.js";
import type { InboxUploadOptions } from "../../src/types.js";
import { renderWithUi } from "../render.js";

const capabilities = (overrides: Partial<AttachmentCapabilities> = {}): AttachmentCapabilities => ({
  mimeTypes: ["image/png", "image/gif", "video/mp4"],
  maxImageBytes: 1024,
  maxVideoBytes: 4096,
  maxPerMessage: 2,
  ...overrides,
});

const gif = (name = "shot.gif", size = 10) => new File([new Uint8Array(size).fill(0x47)], name, { type: "image/gif" });
const attached = (name: string): MediaAttachment => ({
  url: `https://media.example.com/${name}`,
  mimeType: "image/gif",
  kind: "image",
  name,
  size: 10,
});

interface PendingUpload {
  file: File;
  options: InboxUploadOptions;
  resolve(attachment: MediaAttachment): void;
  reject(error: unknown): void;
}

/** The composer's attachment parts, wired as the drawer wires them. */
function Composer({
  caps,
  upload,
  disabled = false,
  expose,
}: {
  caps: AttachmentCapabilities | null;
  upload: (file: File, options: InboxUploadOptions) => Promise<MediaAttachment>;
  disabled?: boolean;
  expose: (picker: AttachmentPicker) => void;
}) {
  const picker = useAttachmentPicker(caps, upload, () => "reply-1");
  expose(picker);
  return (
    <div>
      <textarea aria-label="Reply" {...fileDropHandlers(picker, !disabled)} />
      {caps ? <AttachButton picker={picker} capabilities={caps} disabled={disabled} /> : null}
      <AttachmentTiles picker={picker} disabled={disabled} />
      <p role="status">{picker.status}</p>
    </div>
  );
}

function setup({
  caps = capabilities(),
  disabled = false,
}: {
  caps?: AttachmentCapabilities | null;
  disabled?: boolean;
} = {}) {
  const uploads: PendingUpload[] = [];
  const upload = vi.fn(
    (file: File, options: InboxUploadOptions) =>
      new Promise<MediaAttachment>((resolve, reject) => uploads.push({ file, options, resolve, reject })),
  );
  let picker: AttachmentPicker | undefined;
  const view = renderWithUi(
    <Composer caps={caps} upload={upload} disabled={disabled} expose={(current) => (picker = current)} />,
  );
  const pick = (...files: File[]) => {
    const input = view.container.querySelector<HTMLInputElement>("input[type='file']");
    if (!input) throw new Error("no file input");
    fireEvent.change(input, { target: { files } });
  };
  return { ...view, uploads, upload, pick, picker: () => picker as AttachmentPicker };
}

afterEach(cleanup);

describe("dashboard composer — picking", () => {
  it("offers the server's types to the picker", () => {
    const { container } = setup();
    expect(container.querySelector("input[type='file']")?.getAttribute("accept")).toBe("image/png,image/gif,video/mp4");
  });

  it("uploads a picked file for the reply's clientId", async () => {
    const { pick, upload } = setup();
    pick(gif());
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[1]).toMatchObject({ mimeType: "image/gif", clientId: "reply-1", direct: false });
  });

  it("asks for a direct upload when the server signs them", async () => {
    const { pick, upload } = setup({ caps: capabilities({ directUpload: true }) });
    pick(gif());
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0]?.[1]).toMatchObject({ direct: true });
  });

  it("refuses a type the server does not take", () => {
    const { pick, upload } = setup();
    pick(new File(["x"], "notes.txt", { type: "text/plain" }));
    expect(screen.getByRole("alert").textContent).toBe("notes.txt: this file type can't be attached.");
    expect(upload).not.toHaveBeenCalled();
  });

  it("refuses a file over the limit of its kind", () => {
    const { pick } = setup();
    pick(gif("big.gif", 4096));
    expect(screen.getByRole("alert").textContent).toBe("big.gif is too large (max 1 KB).");
  });

  it("stops at the files a reply carries, and drops the Attach button", async () => {
    const { pick, container } = setup();
    pick(gif("a.gif"), gif("b.gif"), gif("c.gif"));
    expect(screen.getByRole("alert").textContent).toBe("Up to 2 files per message.");
    expect(container.querySelectorAll(".spd-attach-tile")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Attach images or videos" })).toBeNull();
  });

  it("takes nothing without the capability", () => {
    const { picker, upload } = setup({ caps: null });
    act(() => picker().add([gif()]));
    expect(upload).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Attach images or videos" })).toBeNull();
  });
});

describe("dashboard composer — uploading", () => {
  it("is busy while a file uploads, then holds its attachment", async () => {
    const { pick, uploads, picker } = setup();
    pick(gif());
    expect(picker().busy).toBe(true);
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]?.resolve(attached("shot.gif")));
    await waitFor(() => expect(picker().busy).toBe(false));
    expect(picker().attachments()).toEqual([attached("shot.gif")]);
    expect(screen.getByRole("status").textContent).toBe("shot.gif attached");
  });

  it("shows the upload's progress on its tile", async () => {
    const { pick, uploads, container } = setup();
    pick(gif());
    await waitFor(() => expect(uploads).toHaveLength(1));
    act(() => uploads[0]?.options.onProgress?.(0.5));
    expect(container.querySelector<HTMLElement>(".spd-attach-progress span")?.style.width).toBe("50%");
  });

  it("marks a failed upload, says so, and retries it from its tile", async () => {
    const { pick, uploads, picker } = setup();
    pick(gif());
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]?.reject(new Error("offline")));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("shot.gif could not be uploaded. Click it to retry."),
    );
    fireEvent.click(screen.getByRole("button", { name: "shot.gif — Upload failed, click to retry" }));
    await waitFor(() => expect(uploads).toHaveLength(2));
    await act(async () => uploads[1]?.resolve(attached("shot.gif")));
    await waitFor(() => expect(picker().attachments()).toHaveLength(1));
  });
});

describe("dashboard composer — removing", () => {
  it("aborts the upload of a removed file and announces it", async () => {
    const { pick, uploads, container } = setup();
    pick(gif());
    await waitFor(() => expect(uploads).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Remove shot.gif" }));
    expect(uploads[0]?.options.signal?.aborted).toBe(true);
    expect(container.querySelectorAll(".spd-attach-tile")).toHaveLength(0);
    expect(screen.getByRole("status").textContent).toBe("shot.gif removed");
  });

  it("numbers the remove buttons of several files", () => {
    const { pick } = setup();
    pick(gif("image.gif"), gif("image.gif"));
    expect(screen.getByRole("button", { name: "Remove image.gif (1 of 2)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove image.gif (2 of 2)" })).toBeTruthy();
  });

  it("clears every file after a send", async () => {
    const { pick, uploads, picker, container } = setup();
    pick(gif("a.gif"), gif("b.gif"));
    await waitFor(() => expect(uploads).toHaveLength(2));
    act(() => picker().clear());
    expect(container.querySelectorAll(".spd-attach-tile")).toHaveLength(0);
    expect(uploads.every((upload) => upload.options.signal?.aborted)).toBe(true);
  });

  it("stops the uploads when the drawer closes", async () => {
    const { pick, uploads, unmount } = setup();
    pick(gif());
    await waitFor(() => expect(uploads).toHaveLength(1));
    unmount();
    expect(uploads[0]?.options.signal?.aborted).toBe(true);
  });
});

describe("dashboard composer — paste and drop", () => {
  it("takes a pasted screenshot", async () => {
    const { upload } = setup();
    const pasted = fireEvent.paste(screen.getByRole("textbox", { name: "Reply" }), {
      clipboardData: { files: [gif()] },
    });
    expect(pasted).toBe(false); // default prevented
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("leaves a text paste to the field", () => {
    setup();
    const pasted = fireEvent.paste(screen.getByRole("textbox", { name: "Reply" }), { clipboardData: { files: [] } });
    expect(pasted).toBe(true);
  });

  it("takes dropped files, and accepts a drag that carries some", async () => {
    const { upload } = setup();
    const field = screen.getByRole("textbox", { name: "Reply" });
    expect(fireEvent.dragOver(field, { dataTransfer: { types: ["Files"], files: [] } })).toBe(false);
    expect(fireEvent.drop(field, { dataTransfer: { types: ["Files"], files: [gif()] } })).toBe(false);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("takes nothing while the reply is sent", () => {
    const { upload } = setup({ disabled: true });
    const field = screen.getByRole("textbox", { name: "Reply" });
    expect(fireEvent.drop(field, { dataTransfer: { types: ["Files"], files: [gif()] } })).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("dashboard composer — while the reply is sent", () => {
  it("marks Attach unavailable and does not open the picker", () => {
    const { container } = setup({ disabled: true });
    const attach = screen.getByRole("button", { name: "Attach images or videos" });
    expect(attach.getAttribute("aria-disabled")).toBe("true");
    const input = container.querySelector<HTMLInputElement>("input[type='file']") as HTMLInputElement;
    const click = vi.spyOn(input, "click");
    fireEvent.click(attach);
    expect(click).not.toHaveBeenCalled();
  });
});
