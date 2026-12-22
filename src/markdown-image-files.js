const DEFAULT_IMAGE_OPTIONS = {
  enabled: true,
  allowURL: true,
  allowBase64: true,
  dragDrop: true,
  paste: true,
  maxSize: 2 * 1024 * 1024,
  onInsert: null
};

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const EXTENSION_TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

export function normalizeImageOptions(images) {
  const options = { ...DEFAULT_IMAGE_OPTIONS, ...images };
  if (!Number.isSafeInteger(options.maxSize) || options.maxSize < 0) options.maxSize = DEFAULT_IMAGE_OPTIONS.maxSize;
  return options;
}

function imageType(file) {
  if (file?.type) return file.type.toLowerCase();
  const ext = /\.(jpe?g|png|gif|webp)$/i.exec((file?.name || "").split(/[?#]/)[0]);
  return ext ? EXTENSION_TYPES[ext[1].toLowerCase()] : "";
}

// Route unsupported image MIME types to file validation for a visible error.
export function imageFileCandidate(file) {
  return imageType(file).startsWith("image/");
}

function validateDataURL(value, maxSize) {
  const header = /^data:image\/(?:jpeg|png|gif|webp);base64,/i.exec(value);
  const invalid = "Use a base64 JPEG, PNG, GIF, or WebP image.";
  if (!header) throw new Error(invalid);

  // Check decoded size without allocating a second copy of the image.
  const length = value.length - header[0].length;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (Math.floor((length - padding) / 4 * 3) > maxSize) throw new Error("The base64 image is too large.");
  const remainder = (length - padding) % 4;
  if (!length || remainder === 1 || (padding && length % 4 !== 0) ||
      !/^[a-z0-9+/]+={0,2}$/i.test(value.slice(header[0].length))) throw new Error(invalid);
}

function validateDestination(value, options, document, fromFile) {
  if (!options.enabled) throw new Error("Image insertion is disabled.");
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value) || !(value = value.trim())) {
    throw new Error("Enter a valid image URL.");
  }
  if (/^data:/i.test(value)) {
    if (!options.allowBase64) throw new Error("Base64 images are disabled.");
    validateDataURL(value, options.maxSize);
    return value;
  }
  // Like the HTML editor, upload results still work when the URL tab is off.
  if (!fromFile && !options.allowURL) throw new Error("Image URL insertion is disabled.");
  let url;
  // Relative destinations are portable Markdown, including in a file:// editor.
  try { url = new URL(value, "https://example.invalid/"); } catch { throw new Error("Enter a valid image URL."); }
  if (url.protocol === "http:" || url.protocol === "https:") return value;
  const origin = document?.location?.origin;
  if (url.protocol === "blob:" && origin && origin !== "null" && url.origin === origin) return value;
  throw new Error("Use an HTTP(S), relative, or same-origin blob image URL.");
}

// Validate only; never fetch or decode an image or rewrite its destination.
export function validateImageDestination(value, options, document) {
  return validateDestination(value, normalizeImageOptions(options), document, false);
}

function readDataURL(file, document) {
  return new Promise((resolve, reject) => {
    const FileReader = document?.defaultView?.FileReader ?? globalThis.FileReader;
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = reject;
    reader.readAsDataURL(file);
  });
}

export async function resolveImageFile(file, options, document) {
  options = normalizeImageOptions(options);
  if (!options.enabled) throw new Error("Image insertion is disabled.");
  if (!(file instanceof (document.defaultView?.Blob || Blob)) || file.size <= 0) throw new Error("Choose a non-empty image file.");
  const type = imageType(file);
  if (!IMAGE_TYPES.has(type)) throw new Error("Choose a JPEG, PNG, GIF, or WebP image file.");
  if (file.size > options.maxSize) throw new Error("The image file is too large.");

  let value;
  if (typeof options.onInsert === "function") {
    try { value = await options.onInsert(file); } catch { throw new Error("Could not upload the image."); }
    if (typeof value !== "string" || !value.trim()) throw new Error("The image upload did not return a URL.");
  } else {
    if (!options.allowBase64) throw new Error("Image files require base64 images or an upload handler.");
    // Set the fallback MIME on a slice, not on the original File.
    try { value = await readDataURL(file.type ? file : file.slice(0, file.size, type), document); }
    catch { throw new Error("Could not read the image file."); }
  }
  return validateDestination(value, options, document, true);
}
