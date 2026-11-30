// The type to give a shared file's blob URL. A blob URL belongs to the app's
// origin, so a file typed as HTML, SVG or XML that is opened in a tab (for
// example with "Open link in new tab") would run as part of the app, with
// access to the user's token and keys. Only types the chat previews inline,
// and that a browser can only display, keep their type; everything else is
// typed so that the browser saves it instead of rendering it.
const PREVIEWABLE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "video/mp4",
  "video/webm",
  "video/ogg",
]);

export const DOWNLOAD_ONLY_TYPE = "application/octet-stream";

export const safeBlobType = (mimeType) => {
  if (typeof mimeType !== "string") return DOWNLOAD_ONLY_TYPE;
  const type = mimeType.split(";")[0].trim().toLowerCase();
  return PREVIEWABLE_TYPES.has(type) ? type : DOWNLOAD_ONLY_TYPE;
};
