/**
 * The image on the clipboard of a paste, wherever it sits: as a file (a
 * screenshot, a file copied in Explorer), as an item only (some browsers'
 * "Copy image"), or not in the event at all, only on the system clipboard.
 */
export async function clipImage(event: ClipboardEvent): Promise<File | null> {
  const data = event.clipboardData;
  const fromFiles = Array.from(data?.files ?? []).find((f) => f.type.startsWith("image/"));
  if (fromFiles) return fromFiles;
  for (const item of Array.from(data?.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  // Text on the clipboard is a text paste: leave it alone.
  if (data && data.getData("text/plain")) return null;
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      const blob = await item.getType(type);
      return new File([blob], `image.${type.split("/")[1] || "png"}`, { type });
    }
  } catch {
    // no permission or nothing readable
  }
  return null;
}

/** Whether a paste may hold an image (decide before the event is gone). */
export function mayHoldImage(event: ClipboardEvent): boolean {
  const data = event.clipboardData;
  if (!data) return true;
  if (Array.from(data.items).some((i) => i.type.startsWith("image/"))) return true;
  if (Array.from(data.files).some((f) => f.type.startsWith("image/"))) return true;
  return !data.getData("text/plain");
}
