import type { JSONContent } from "@tiptap/core";
import { convertFileSrc } from "@tauri-apps/api/core";

const ASSETS_PREFIX = "assets/";
export const ORIGINAL_IMAGE_SRC_ATTR = "slyOriginalSrc";

function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

function stripTrailingSeparators(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

function joinNotesFolderPath(notesFolder: string, relativePath: string): string {
  const trimmedRoot = stripTrailingSeparators(notesFolder);
  if (trimmedRoot.includes("\\")) {
    return `${trimmedRoot}\\${relativePath.replace(/\//g, "\\")}`;
  }

  return `${trimmedRoot}/${relativePath}`;
}

function getDirectoryPath(path: string): string {
  const normalized = stripTrailingSeparators(path);
  const separatorIndex = Math.max(
    normalized.lastIndexOf("/"),
    normalized.lastIndexOf("\\"),
  );

  if (separatorIndex <= 0) {
    return "";
  }

  return normalized.slice(0, separatorIndex);
}

function normalizePosixAbsolutePath(path: string): string | null {
  const normalized = toPosixPath(path);
  const prefixMatch = normalized.match(/^[A-Za-z]:/);
  const prefix = prefixMatch ? prefixMatch[0] : normalized.startsWith("/") ? "/" : "";
  if (!prefix) {
    return null;
  }

  const remainder = normalized.slice(prefix.length);
  const parts: string[] = [];
  for (const part of remainder.split("/")) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
      continue;
    }
    parts.push(part);
  }

  if (prefix === "/") {
    return `/${parts.join("/")}`;
  }

  return parts.length > 0 ? `${prefix}/${parts.join("/")}` : `${prefix}/`;
}

function isPathInsideRoot(path: string, root: string): boolean {
  const normalizedPath = normalizePosixAbsolutePath(path);
  const normalizedRoot = normalizePosixAbsolutePath(root);
  if (!normalizedPath || !normalizedRoot) {
    return false;
  }

  const comparablePath = normalizedPath.toLowerCase();
  const comparableRoot = stripTrailingSeparators(normalizedRoot).toLowerCase();
  return comparablePath === comparableRoot || comparablePath.startsWith(`${comparableRoot}/`);
}

function isExternalOrAbsolutePath(src: string): boolean {
  const trimmed = src.trim();
  return (
    trimmed === "" ||
    trimmed.includes("://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("mailto:") ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  );
}

function isRelativeMarkdownImagePath(src: string): boolean {
  return !isStoredAssetPath(src) && !isExternalOrAbsolutePath(src);
}

function resolveNoteRelativePath(
  src: string,
  notesFolder: string,
  notePath: string,
): string | null {
  if (!isRelativeMarkdownImagePath(src)) {
    return null;
  }

  const noteDirectory = getDirectoryPath(notePath);
  if (!noteDirectory) {
    return null;
  }

  const resolved = normalizePosixAbsolutePath(`${toPosixPath(noteDirectory)}/${src}`);
  if (!resolved || !isPathInsideRoot(resolved, notesFolder)) {
    return null;
  }

  return resolved;
}

function toPathStyle(path: string, referencePath: string): string {
  if (referencePath.includes("\\")) {
    return path.replace(/\//g, "\\");
  }

  return path;
}

function relativePathBetween(fromDirectory: string, toPath: string): string | null {
  const normalizedFrom = normalizePosixAbsolutePath(fromDirectory);
  const normalizedTo = normalizePosixAbsolutePath(toPath);
  if (!normalizedFrom || !normalizedTo) {
    return null;
  }

  const fromParts = stripTrailingSeparators(normalizedFrom).split("/").filter(Boolean);
  const toParts = normalizedTo.split("/").filter(Boolean);
  let shared = 0;

  while (
    shared < fromParts.length &&
    shared < toParts.length &&
    fromParts[shared].toLowerCase() === toParts[shared].toLowerCase()
  ) {
    shared += 1;
  }

  const upParts = fromParts.slice(shared).map(() => "..");
  const downParts = toParts.slice(shared);
  const relative = [...upParts, ...downParts].join("/");
  return relative || ".";
}

function extractAbsolutePathFromAssetUrl(src: string): string | null {
  try {
    const parsed = new URL(src);
    const isAssetProtocol =
      parsed.protocol === "asset:" || parsed.hostname === "asset.localhost";

    if (!isAssetProtocol) {
      return null;
    }

    let decodedPath = decodeURIComponent(parsed.pathname);
    decodedPath = decodedPath.replace(/^\/{2,}/, "/");
    if (/^\/[A-Za-z]:\//.test(decodedPath)) {
      decodedPath = decodedPath.slice(1);
    }

    return decodedPath;
  } catch {
    return null;
  }
}

export function isStoredAssetPath(src: string): boolean {
  const trimmed = src.trim();
  return (
    trimmed.startsWith(ASSETS_PREFIX) &&
    !trimmed.includes("://") &&
    !trimmed.startsWith("/") &&
    !/^[A-Za-z]:[\\/]/.test(trimmed)
  );
}

export function toDisplayImageSrc(
  src: string,
  notesFolder: string | null,
  notePath?: string | null,
): string {
  if (!notesFolder || !isStoredAssetPath(src)) {
    if (!notesFolder || !notePath) {
      return src;
    }

    const noteRelativePath = resolveNoteRelativePath(src, notesFolder, notePath);
    if (!noteRelativePath) {
      return src;
    }

    return convertFileSrc(toPathStyle(noteRelativePath, notesFolder));
  }

  if (!notesFolder) {
    return src;
  }

  return convertFileSrc(joinNotesFolderPath(notesFolder, src));
}

export function toStoredImageSrc(
  src: string,
  notesFolder: string | null,
  notePath?: string | null,
): string {
  if (!notesFolder || isStoredAssetPath(src)) {
    return src;
  }

  const absolutePath = extractAbsolutePathFromAssetUrl(src);
  if (!absolutePath) {
    return src;
  }

  const normalizedRoot = stripTrailingSeparators(toPosixPath(notesFolder));
  const normalizedAbsolute = toPosixPath(absolutePath);

  if (!normalizedAbsolute.startsWith(`${normalizedRoot}/`)) {
    return src;
  }

  const relativePath = normalizedAbsolute.slice(normalizedRoot.length + 1);
  if (relativePath.startsWith(ASSETS_PREFIX)) {
    return relativePath;
  }

  if (!notePath) {
    return src;
  }

  const noteDirectory = getDirectoryPath(notePath);
  if (!noteDirectory) {
    return src;
  }

  const noteRelativePath = relativePathBetween(noteDirectory, absolutePath);
  return noteRelativePath ?? src;
}

function toDisplayImageAttrs(
  attrs: Record<string, unknown>,
  notesFolder: string,
  notePath?: string | null,
): Record<string, unknown> {
  const src = attrs.src;
  if (typeof src !== "string") {
    return attrs;
  }

  const displaySrc = toDisplayImageSrc(src, notesFolder, notePath);
  if (displaySrc === src) {
    return attrs;
  }

  const nextAttrs: Record<string, unknown> = {
    ...attrs,
    src: displaySrc,
  };

  if (notePath && isRelativeMarkdownImagePath(src)) {
    nextAttrs[ORIGINAL_IMAGE_SRC_ATTR] = src;
  }

  return nextAttrs;
}

function toStoredImageAttrs(
  attrs: Record<string, unknown>,
  notesFolder: string,
  notePath?: string | null,
): Record<string, unknown> {
  const { [ORIGINAL_IMAGE_SRC_ATTR]: originalSrc, ...storedAttrs } = attrs;
  const src = attrs.src;
  if (typeof src !== "string") {
    return storedAttrs;
  }

  if (
    typeof originalSrc === "string" &&
    notePath &&
    isRelativeMarkdownImagePath(originalSrc)
  ) {
    const originalAbsolutePath = resolveNoteRelativePath(
      originalSrc,
      notesFolder,
      notePath,
    );
    const currentAbsolutePath = extractAbsolutePathFromAssetUrl(src);

    if (
      originalAbsolutePath &&
      currentAbsolutePath &&
      normalizePosixAbsolutePath(originalAbsolutePath) ===
        normalizePosixAbsolutePath(currentAbsolutePath)
    ) {
      return {
        ...storedAttrs,
        src: originalSrc,
      };
    }
  }

  return {
    ...storedAttrs,
    src: toStoredImageSrc(src, notesFolder, notePath),
  };
}

function mapImageNodeAttrs(
  node: JSONContent,
  transform: (attrs: Record<string, unknown>) => Record<string, unknown>,
): JSONContent {
  const nextNode: JSONContent = { ...node };

  if (node.type === "image" && node.attrs) {
    nextNode.attrs = transform(node.attrs);
  }

  if (node.content) {
    nextNode.content = node.content.map((child) => mapImageNodeAttrs(child, transform));
  }

  return nextNode;
}

export function toDisplayDocumentAssetPaths(
  document: JSONContent,
  notesFolder: string | null,
  notePath?: string | null,
): JSONContent {
  if (!notesFolder) {
    return document;
  }

  return mapImageNodeAttrs(document, (attrs) =>
    toDisplayImageAttrs(attrs, notesFolder, notePath),
  );
}

export function toStoredDocumentAssetPaths(
  document: JSONContent,
  notesFolder: string | null,
  notePath?: string | null,
): JSONContent {
  if (!notesFolder) {
    return document;
  }

  return mapImageNodeAttrs(document, (attrs) =>
    toStoredImageAttrs(attrs, notesFolder, notePath),
  );
}
