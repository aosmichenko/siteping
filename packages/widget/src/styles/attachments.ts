/**
 * Styles of attachments in the panel — the gallery under a message or a
 * reply, the reply box's tray. Only CSS variables, no theme interpolation:
 * the panel adds it to the shadow root once it loads (see `Panel`), so it
 * ships in the lazy panel chunk rather than in the first-load stylesheet.
 */
export const ATTACHMENTS_CSS = /* css */ `
  /* ---- Attachments: a feedback's under its message, a reply's under its body ---- */

  .sp-attachments {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
    gap: 8px;
    margin-top: 8px;
  }

  .sp-attachment {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  /* A video takes the row's whole width: controls need room. */
  .sp-attachment[data-kind="video"] {
    grid-column: 1 / -1;
  }

  .sp-attachment-link {
    display: block;
    width: 100%;
    padding: 0;
    border: none;
    border-radius: 10px;
    overflow: hidden;
    background: var(--sp-row);
    box-shadow: 0 0 0 0.5px var(--sp-separator);
    cursor: zoom-in;
  }

  /* Enlarged in place: the whole row, the whole image. */
  .sp-attachment[data-expanded] {
    grid-column: 1 / -1;
  }

  .sp-attachment[data-expanded] .sp-attachment-link {
    cursor: zoom-out;
  }

  .sp-attachment[data-expanded] .sp-attachment-image {
    aspect-ratio: auto;
    max-height: 70vh;
    object-fit: contain;
  }

  .sp-attachment-link:focus-visible {
    outline: 2px solid var(--sp-accent);
    outline-offset: 2px;
  }

  .sp-attachment-image {
    display: block;
    width: 100%;
    aspect-ratio: 1;
    object-fit: cover;
  }

  .sp-attachment-video {
    display: block;
    width: 100%;
    max-height: 320px;
    border-radius: 10px;
    background: #000;
  }

  /* In place of a video the browser cannot play. */
  .sp-attachment-unplayable {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 12px;
    border-radius: 10px;
    background: var(--sp-fill);
    font-size: 12px;
    color: var(--sp-text-secondary);
  }

  .sp-attachment-download {
    color: var(--sp-accent);
    font-weight: 600;
    text-decoration: none;
  }

  .sp-attachment-download:hover {
    text-decoration: underline;
  }

  .sp-attachment-name {
    overflow: hidden;
    font-size: 11px;
    color: var(--sp-text-secondary);
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sp-attachment-name:hover {
    text-decoration: underline;
  }

  /* The reply box's tray sits between the field and its buttons. */
  .sp-thread-tray:empty {
    display: none;
  }
`;
