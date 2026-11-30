// Images returned by MCP tools (for example a Blender viewport capture) so a vision-capable model can actually
// SEE its work. Pure helpers, no I/O: the provider loops in toolLoops.js call these.
//
// MCP image content item: { type: 'image', data: '<base64>', mimeType: 'image/png' }
// A request that fails while images are attached is retried once without them (text-only models reject images).

const MAX_IMAGES_KEPT = 4;          // older tool images are replaced by a text note so a long build stays affordable
const MAX_IMAGE_BYTES = 3_000_000;  // base64 length cap per image (the MCP server downsizes before this)
const OMITTED_NOTE = '[earlier image omitted to save space]';

/** Image items of a raw MCP tool result, with anything oversized or malformed dropped. */
export function extractImages(raw) {
  const items = Array.isArray(raw?.content) ? raw.content : [];
  return items
    .filter((c) => c?.type === 'image' && typeof c.data === 'string' && c.data.length > 0 && c.data.length <= MAX_IMAGE_BYTES)
    .map((c) => ({ mimeType: /^image\/(png|jpeg|webp|gif)$/.test(c.mimeType) ? c.mimeType : 'image/png', data: c.data }));
}

// ---- Claude: images go inside the tool_result content ----------------------------------------------------------

export function claudeToolResult(toolUseId, text, images, isError) {
  const content = images.length
    ? [{ type: 'text', text }, ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mimeType, data: im.data } }))]
    : text;
  return { type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) };
}

// ---- OpenAI-compatible: tool messages are text only, so the images follow as one user message -------------------

export function openAIImageMessage(images) {
  if (!images.length) return null;
  return {
    role: 'user',
    content: [
      { type: 'text', text: 'Images returned by the tool call(s) above (look at them to check your work):' },
      ...images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mimeType};base64,${im.data}` } }))
    ]
  };
}

// ---- Gemini: inlineData parts next to the functionResponse parts of the same turn -----------------------------

export function geminiImageParts(images) {
  if (!images.length) return [];
  return [{ text: 'Images returned by the tool call(s) above (look at them to check your work):' },
    ...images.map((im) => ({ inlineData: { mimeType: im.mimeType, data: im.data } }))];
}

// ---- keeping long conversations small -------------------------------------------------------------------------

function isImagePart(p) {
  return !!p && (p.type === 'image' || p.type === 'image_url' || p.inlineData);
}

/** Replace all but the newest `keep` images in a message list (any of the three API shapes) with a short note. Mutates. */
export function pruneOldImages(messages, keep = MAX_IMAGES_KEPT) {
  const holders = []; // { arr, index } for every image, in conversation order
  const visit = (arr) => {
    if (!Array.isArray(arr)) return;
    arr.forEach((p, index) => {
      if (isImagePart(p)) holders.push({ arr, index });
      else if (p?.type === 'tool_result') visit(p.content);
    });
  };
  for (const m of messages) visit(m.parts || (Array.isArray(m.content) ? m.content : null));
  const drop = holders.slice(0, Math.max(0, holders.length - keep));
  for (const { arr, index } of drop) arr[index] = { type: 'text', text: OMITTED_NOTE };
  return drop.length;
}

/** Remove every image (used for the one text-only retry). Mutates; returns how many were removed. */
export function stripAllImages(messages) {
  return pruneOldImages(messages, 0);
}

export const hasImages = (messages) => {
  const probe = (arr) => Array.isArray(arr) && arr.some((p) => isImagePart(p) || (p?.type === 'tool_result' && probe(p.content)));
  return messages.some((m) => probe(m.parts) || probe(m.content));
};
