import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { toast } from "sonner";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { markNoteOpenTiming } from "../../lib/noteOpenTiming";
import {
  deriveNoteTitleFromMarkdown,
  isDefaultPlaceholderNoteId,
  isDefaultPlaceholderTitle,
} from "../../lib/noteIdentity";
import {
  toDisplayDocumentAssetPaths,
  toStoredDocumentAssetPaths,
} from "../../lib/assetPaths";
import type { MarkdownSourceEditorHandle } from "./MarkdownSourceEditor";

interface DocumentNote {
  id: string;
  title: string;
  content: string;
  path: string;
  modified: number;
}

interface UseEditorDocumentLifecycleOptions {
  consumePendingNewNote?: (id: string) => boolean;
  consumePendingDailyNoteBodyFocus?: (id: string) => boolean;
  currentNote: DocumentNote | null;
  currentNoteIdRef: MutableRefObject<string | null>;
  onDocumentTitleChange?: (title: string) => void;
  onDirtyStateChange?: (noteId: string | null, isDirty: boolean) => void;
  editorReady: boolean;
  editorRef: MutableRefObject<TiptapEditor | null>;
  focusAndSelectTitle: (editor: TiptapEditor) => boolean;
  onRegisterFlushPendingSave?: (
    flushPendingSave: (() => Promise<void>) | null,
  ) => void;
  onSourceModeChange?: (sourceMode: boolean) => void;
  printMode: boolean;
  reloadVersion: number;
  renameNote?: (noteId: string, newName: string) => Promise<{ id: string }>;
  saveNote: (content: string, noteId?: string) => Promise<void>;
  notesFolder: string | null;
  scrollContainerRef: MutableRefObject<HTMLDivElement | null>;
  sourceEditorRef: MutableRefObject<MarkdownSourceEditorHandle | null>;
}

function isDuplicateDraftTitle(title: string): boolean {
  return title.trimEnd().endsWith(" (Copy)");
}

export function getMarkdownBlockOffsets(md: string): number[] {
  const offsets: number[] = [];
  const lines = md.split("\n");
  let pos = 0;
  let prevBlank = true;
  let inCodeFence = false;

  for (const line of lines) {
    const trimmed = line.trimStart();

    if (inCodeFence) {
      if (trimmed.startsWith("```")) {
        inCodeFence = false;
      }
    } else if (trimmed.startsWith("```")) {
      offsets.push(pos);
      inCodeFence = true;
      prevBlank = false;
    } else {
      const isBlank = trimmed === "";
      if (!isBlank && (prevBlank || trimmed.startsWith("#"))) {
        offsets.push(pos);
      }
      prevBlank = isBlank;
    }

    pos += line.length + 1;
  }

  return offsets;
}

export function blockIndexToPos(
  doc: { childCount: number; child: (i: number) => { nodeSize: number } },
  blockIndex: number,
): number {
  const idx = Math.max(0, Math.min(blockIndex, doc.childCount - 1));
  let pos = 1;

  for (let i = 0; i < idx; i++) {
    pos += doc.child(i).nodeSize;
  }

  return pos;
}

function focusFirstBodyLine(editor: TiptapEditor): boolean {
  const doc = editor.state.doc;
  let headingEnd: number | null = null;

  doc.descendants((node, pos) => {
    if (pos === 0 && node.type.name === "heading" && node.attrs.level === 1) {
      headingEnd = pos + node.nodeSize;
    }
    return headingEnd === null;
  });

  if (headingEnd === null) {
    editor.commands.focus("end");
    return false;
  }

  if (headingEnd >= doc.content.size) {
    editor
      .chain()
      .focus()
      .insertContentAt(headingEnd, { type: "paragraph" })
      .setTextSelection(headingEnd + 1)
      .run();
    return true;
  }

  editor
    .chain()
    .focus()
    .setTextSelection(Math.min(headingEnd + 1, doc.content.size))
    .run();
  return true;
}

export function useEditorDocumentLifecycle({
  consumePendingNewNote,
  consumePendingDailyNoteBodyFocus,
  currentNote,
  currentNoteIdRef,
  onDocumentTitleChange,
  onDirtyStateChange,
  editorReady,
  editorRef,
  focusAndSelectTitle,
  onRegisterFlushPendingSave,
  onSourceModeChange,
  printMode,
  reloadVersion,
  renameNote,
  saveNote,
  notesFolder,
  scrollContainerRef,
  sourceEditorRef,
}: UseEditorDocumentLifecycleOptions) {
  const [isSaving, setIsSaving] = useState(false);
  const [sourceMode, setSourceMode] = useState(false);
  const effectiveSourceMode = printMode ? false : sourceMode;
  const [sourceContent, setSourceContent] = useState("");
  const sourceTimeoutRef = useRef<number | null>(null);
  const saveTimeoutRef = useRef<number | null>(null);
  const isLoadingRef = useRef(false);
  const needsSaveRef = useRef(false);
  const provisionalFilenameNoteIdRef = useRef<string | null>(null);
  const committingFilenameNoteIdRef = useRef<string | null>(null);
  const loadedNoteIdRef = useRef<string | null>(null);
  const loadedModifiedRef = useRef<number | null>(null);
  const lastSaveRef = useRef<{ noteId: string; content: string } | null>(null);
  const lastReloadVersionRef = useRef(0);
  const dirtyVersionRef = useRef(0);
  const sourceModeTransitionRef = useRef<{
    topBlockIndex: number;
    cursorBlockIndex: number;
    md?: string;
  } | null>(null);

  const getMarkdown = useCallback((editorInstance: TiptapEditor | null) => {
    if (!editorInstance) return "";
    const manager = editorInstance.storage.markdown?.manager;
    if (manager) {
      const storedDocument = toStoredDocumentAssetPaths(
        editorInstance.getJSON(),
        notesFolder,
        currentNote?.path ?? null,
      );
      let markdown = manager.serialize(storedDocument);
      markdown = markdown.replace(/&nbsp;|&#160;/g, " ");
      return markdown;
    }

    return editorInstance.getText();
  }, [currentNote?.path, notesFolder]);

  const setDocumentDirty = useCallback(
    (noteId: string | null, isDirty: boolean) => {
      onDirtyStateChange?.(noteId, isDirty);
    },
    [onDirtyStateChange],
  );

  const markDocumentDirty = useCallback(
    (noteId: string | null) => {
      dirtyVersionRef.current += 1;
      setDocumentDirty(noteId, true);
      return dirtyVersionRef.current;
    },
    [setDocumentDirty],
  );

  const clearDocumentDirty = useCallback(
    (noteId: string | null, dirtyVersion?: number) => {
      if (dirtyVersion !== undefined && dirtyVersion !== dirtyVersionRef.current) {
        return;
      }
      setDocumentDirty(noteId, false);
    },
    [setDocumentDirty],
  );

  const parseEditorContent = useCallback(
    (editorInstance: TiptapEditor, markdown: string) => {
      const manager = editorInstance.storage.markdown?.manager;
      if (manager) {
        const parsed = manager.parse(markdown);
        return toDisplayDocumentAssetPaths(
          parsed,
          notesFolder,
          currentNote?.path ?? null,
        );
      }

      return markdown;
    },
    [currentNote?.path, notesFolder],
  );

  const saveImmediately = useCallback(
    async (noteId: string, content: string) => {
      setIsSaving(true);
      try {
        lastSaveRef.current = { noteId, content };
        await saveNote(content, noteId);
      } finally {
        setIsSaving(false);
      }
    },
    [saveNote],
  );

  const flushPendingSave = useCallback(async () => {
    const sourceNoteId =
      currentNoteIdRef.current ?? currentNote?.id ?? loadedNoteIdRef.current;
    if (sourceTimeoutRef.current && sourceNoteId) {
      clearTimeout(sourceTimeoutRef.current);
      sourceTimeoutRef.current = null;
      setIsSaving(true);
      try {
        lastSaveRef.current = { noteId: sourceNoteId, content: sourceContent };
        await saveNote(sourceContent, sourceNoteId);
        clearDocumentDirty(sourceNoteId);
      } finally {
        setIsSaving(false);
      }
    }

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    if (needsSaveRef.current && editorRef.current && loadedNoteIdRef.current) {
      needsSaveRef.current = false;
      const markdown = getMarkdown(editorRef.current);
      await saveImmediately(loadedNoteIdRef.current, markdown);
      clearDocumentDirty(loadedNoteIdRef.current);
    }
  }, [
    clearDocumentDirty,
    currentNote?.id,
    currentNoteIdRef,
    editorRef,
    getMarkdown,
    saveImmediately,
    saveNote,
    sourceContent,
  ]);

  const finalizeProvisionalFilename = useCallback(async () => {
    const noteId = provisionalFilenameNoteIdRef.current;
    const currentEditor = editorRef.current;
    if (
      !noteId ||
      !currentEditor ||
      !renameNote ||
      currentNoteIdRef.current !== noteId ||
      committingFilenameNoteIdRef.current === noteId
    ) {
      return;
    }

    committingFilenameNoteIdRef.current = noteId;

    try {
      const markdown = getMarkdown(currentEditor);
      const derivedTitle = deriveNoteTitleFromMarkdown(markdown);
      if (!derivedTitle.trim() || isDefaultPlaceholderTitle(derivedTitle)) {
        return;
      }

      await flushPendingSave();
      const renamedNote = await renameNote(noteId, derivedTitle);
      if (renamedNote.id !== noteId) {
        currentNoteIdRef.current = renamedNote.id;
        loadedNoteIdRef.current = renamedNote.id;
        if (lastSaveRef.current?.noteId === noteId) {
          lastSaveRef.current = {
            ...lastSaveRef.current,
            noteId: renamedNote.id,
          };
        }
      }
    } catch (error) {
      console.error("Failed to commit provisional filename:", error);
      toast.error("Failed to rename file");
    } finally {
      if (provisionalFilenameNoteIdRef.current === noteId) {
        provisionalFilenameNoteIdRef.current = null;
      }
      if (committingFilenameNoteIdRef.current === noteId) {
        committingFilenameNoteIdRef.current = null;
      }
    }
  }, [currentNoteIdRef, editorRef, flushPendingSave, getMarkdown, renameNote]);

  const scheduleSave = useCallback(() => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    const savingNoteId = currentNoteIdRef.current ?? currentNote?.id;
    if (!savingNoteId) return;

    needsSaveRef.current = true;
    const dirtyVersion = markDocumentDirty(savingNoteId);

    saveTimeoutRef.current = window.setTimeout(async () => {
      if (currentNoteIdRef.current !== savingNoteId || !needsSaveRef.current) {
        return;
      }

      if (editorRef.current) {
        needsSaveRef.current = false;
        const markdown = getMarkdown(editorRef.current);
        await saveImmediately(savingNoteId, markdown);
        clearDocumentDirty(savingNoteId, dirtyVersion);
      }
    }, 500);
  }, [
    clearDocumentDirty,
    currentNote?.id,
    currentNoteIdRef,
    editorRef,
    getMarkdown,
    markDocumentDirty,
    saveImmediately,
  ]);

  const toggleSourceMode = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;
    const container = scrollContainerRef.current;

    if (!effectiveSourceMode) {
      const md = getMarkdown(currentEditor);

      let topBlockIndex = 0;
      if (container) {
        const rect = container.getBoundingClientRect();
        try {
          const topPos = currentEditor.view.posAtCoords({
            left: rect.left + rect.width / 2,
            top: rect.top + 10,
          });
          if (topPos) {
            const resolved = currentEditor.state.doc.resolve(
              Math.min(topPos.pos, currentEditor.state.doc.content.size),
            );
            topBlockIndex = resolved.index(0);
          }
        } catch {
          // posAtCoords can fail near the viewport edge.
        }
      }

      let cursorBlockIndex = 0;
      try {
        const { from } = currentEditor.state.selection;
        const resolved = currentEditor.state.doc.resolve(
          Math.min(from, currentEditor.state.doc.content.size),
        );
        cursorBlockIndex = resolved.index(0);
      } catch {
        // resolve can fail near the viewport edge.
      }

      sourceModeTransitionRef.current = { topBlockIndex, cursorBlockIndex, md };
      setSourceContent(md);
      setSourceMode(true);
      return;
    }

    let topBlockIndex = 0;
    let cursorBlockIndex = 0;
    const sourceEditor = sourceEditorRef.current;

    if (sourceEditor) {
      const blockOffsets = getMarkdownBlockOffsets(sourceContent);
      const lineHeight = sourceEditor.getLineHeight();
      const topLine = Math.floor((container?.scrollTop ?? 0) / lineHeight);
      const lines = sourceContent.split("\n");
      let charOffset = 0;

      for (let i = 0; i < Math.min(topLine, lines.length); i++) {
        charOffset += lines[i].length + 1;
      }

      for (let i = 0; i < blockOffsets.length; i++) {
        if (blockOffsets[i] <= charOffset) topBlockIndex = i;
        if (blockOffsets[i] <= sourceEditor.getSelectionStart()) {
          cursorBlockIndex = i;
        }
      }
    }

    sourceModeTransitionRef.current = { topBlockIndex, cursorBlockIndex };

    const manager = currentEditor.storage.markdown?.manager;
    if (manager) {
      try {
        const parsed = parseEditorContent(currentEditor, sourceContent);
        currentEditor.commands.setContent(parsed);
      } catch {
        currentEditor.commands.setContent(sourceContent);
      }
    } else {
      currentEditor.commands.setContent(sourceContent);
    }
    setSourceMode(false);
  }, [
    editorRef,
    effectiveSourceMode,
    getMarkdown,
    parseEditorContent,
    scrollContainerRef,
    sourceContent,
    sourceEditorRef,
  ]);

  const handleSourceChange = useCallback(
    (value: string) => {
      setSourceContent(value);
      onDocumentTitleChange?.(deriveNoteTitleFromMarkdown(value));
      const editingNoteId = currentNoteIdRef.current ?? currentNote?.id;
      const dirtyVersion = markDocumentDirty(editingNoteId ?? null);
      if (sourceTimeoutRef.current) {
        clearTimeout(sourceTimeoutRef.current);
      }
      sourceTimeoutRef.current = window.setTimeout(async () => {
        const savingNoteId = currentNoteIdRef.current ?? currentNote?.id;
        if (savingNoteId) {
          setIsSaving(true);
          try {
            lastSaveRef.current = { noteId: savingNoteId, content: value };
            await saveNote(value, savingNoteId);
            clearDocumentDirty(savingNoteId, dirtyVersion);
          } catch (error) {
            console.error("Failed to save note:", error);
            toast.error("Failed to save note");
          } finally {
            setIsSaving(false);
          }
        }
      }, 300);
    },
    [
      clearDocumentDirty,
      currentNote,
      currentNoteIdRef,
      markDocumentDirty,
      onDocumentTitleChange,
      saveNote,
    ],
  );

  useEffect(() => {
    onRegisterFlushPendingSave?.(flushPendingSave);
    return () => {
      onRegisterFlushPendingSave?.(null);
    };
  }, [flushPendingSave, onRegisterFlushPendingSave]);

  useEffect(() => {
    onSourceModeChange?.(effectiveSourceMode);
  }, [effectiveSourceMode, onSourceModeChange]);

  useLayoutEffect(() => {
    let rafId: number | undefined;
    const transition = sourceModeTransitionRef.current;
    if (!transition) {
      return () => {};
    }
    sourceModeTransitionRef.current = null;

    const currentEditor = editorRef.current;
    const container = scrollContainerRef.current;

    if (sourceMode) {
      const sourceEditor = sourceEditorRef.current;
      if (!sourceEditor || !container) return () => {};

      const md = transition.md ?? "";
      const blockOffsets = getMarkdownBlockOffsets(md);
      const cursorPos =
        transition.cursorBlockIndex < blockOffsets.length
          ? blockOffsets[transition.cursorBlockIndex]
          : md.length;

      sourceEditor.setSelectionStart(cursorPos);
      sourceEditor.focus();

      if (transition.topBlockIndex < blockOffsets.length) {
        const charOffset = blockOffsets[transition.topBlockIndex];
        const linesBefore = md.slice(0, charOffset).split("\n").length - 1;
        container.scrollTop = linesBefore * sourceEditor.getLineHeight();
      }
    } else if (currentEditor) {
      rafId = requestAnimationFrame(() => {
        if (!currentEditor.view?.dom?.isConnected) return;

        const doc = currentEditor.state.doc;
        currentEditor.commands.focus(
          blockIndexToPos(doc, transition.cursorBlockIndex),
        );

        const scrollElement = scrollContainerRef.current;
        if (scrollElement) {
          try {
            scrollElement.scrollTop = 0;
            const coords = currentEditor.view.coordsAtPos(
              blockIndexToPos(doc, transition.topBlockIndex),
            );
            const containerRect = scrollElement.getBoundingClientRect();
            scrollElement.scrollTop = coords.top - containerRect.top;
          } catch {
            // coordsAtPos can fail while the view is still settling.
          }
        }
      });
    }

    return () => {
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [
    editorRef,
    scrollContainerRef,
    sourceMode,
    sourceEditorRef,
  ]);

  useEffect(() => {
    if (!editorReady || !currentNote) {
      return;
    }

    onDocumentTitleChange?.(currentNote.title);

    const currentEditor = editorRef.current;
    if (!currentEditor) {
      return;
    }

    const isSameNote = currentNote.id === loadedNoteIdRef.current;
    const isRenameTransition =
      !isSameNote &&
      committingFilenameNoteIdRef.current !== null &&
      loadedNoteIdRef.current === committingFilenameNoteIdRef.current;

    if (isRenameTransition) {
      const previousId = loadedNoteIdRef.current;
      loadedNoteIdRef.current = currentNote.id;
      currentNoteIdRef.current = currentNote.id;
      loadedModifiedRef.current = currentNote.modified;
      if (lastSaveRef.current?.noteId === previousId) {
        lastSaveRef.current = {
          ...lastSaveRef.current,
          noteId: currentNote.id,
        };
      }
      return;
    }

    if (!isSameNote) {
      const lastSave = lastSaveRef.current;
      if (
        lastSave?.noteId === loadedNoteIdRef.current &&
        lastSave?.content === currentNote.content
      ) {
        currentNoteIdRef.current = currentNote.id;
        loadedNoteIdRef.current = currentNote.id;
        loadedModifiedRef.current = currentNote.modified;
        lastSaveRef.current = null;
        if (needsSaveRef.current) {
          void flushPendingSave();
        }
        return;
      }
    }

    if (!isSameNote && needsSaveRef.current) {
      void flushPendingSave();
    }

    if (!isSameNote) {
      setSourceMode(false);
      if (sourceTimeoutRef.current) {
        clearTimeout(sourceTimeoutRef.current);
        sourceTimeoutRef.current = null;
      }
    }

    const isManualReload = reloadVersion !== lastReloadVersionRef.current;

    if (isSameNote) {
      if (isManualReload) {
        lastReloadVersionRef.current = reloadVersion;
        loadedModifiedRef.current = currentNote.modified;
        clearDocumentDirty(currentNote.id);
        isLoadingRef.current = true;
        try {
          const parsed = parseEditorContent(currentEditor, currentNote.content);
          currentEditor.commands.setContent(parsed);
        } catch {
          currentEditor.commands.setContent(currentNote.content);
        }
        markNoteOpenTiming(currentNote.id, "editor content set");
        isLoadingRef.current = false;
        return;
      }

      loadedModifiedRef.current = currentNote.modified;
      return;
    }

    const isNewNote = loadedNoteIdRef.current === null;
    const wasEmpty = !isNewNote && currentNote.content.trim() === "";
    const loadingNoteId = currentNote.id;

    loadedNoteIdRef.current = loadingNoteId;
    loadedModifiedRef.current = currentNote.modified;
    clearDocumentDirty(loadingNoteId);
    isLoadingRef.current = true;

    currentEditor.commands.blur();

    try {
      const parsed = parseEditorContent(currentEditor, currentNote.content);
      currentEditor.commands.setContent(parsed);
    } catch {
      currentEditor.commands.setContent(currentNote.content);
    }
    markNoteOpenTiming(currentNote.id, "editor content set");

    scrollContainerRef.current?.scrollTo(0, 0);

    requestAnimationFrame(() => {
      if (loadedNoteIdRef.current !== loadingNoteId) {
        return;
      }

      scrollContainerRef.current?.scrollTo(0, 0);
      markNoteOpenTiming(loadingNoteId, "editor paint");

      isLoadingRef.current = false;

      if (consumePendingDailyNoteBodyFocus?.(loadingNoteId)) {
        provisionalFilenameNoteIdRef.current = null;
        focusFirstBodyLine(currentEditor);
        return;
      }

      if (consumePendingNewNote?.(loadingNoteId)) {
        provisionalFilenameNoteIdRef.current =
          isDefaultPlaceholderNoteId(loadingNoteId) ||
          isDuplicateDraftTitle(currentNote.title)
            ? loadingNoteId
            : null;
        if (!focusAndSelectTitle(currentEditor)) {
          currentEditor.commands.focus("start");
        }
        return;
      }

      provisionalFilenameNoteIdRef.current = null;

      if ((isNewNote || wasEmpty) && currentNote.content.trim() === "") {
        const noteListFocused =
          document.activeElement?.closest("[data-note-list]");
        if (!noteListFocused) {
          currentEditor.commands.focus("start");
          currentEditor.commands.selectAll();
        }
      }
    });
  }, [
    consumePendingDailyNoteBodyFocus,
    consumePendingNewNote,
    currentNote,
    currentNoteIdRef,
    editorReady,
    editorRef,
    flushPendingSave,
    focusAndSelectTitle,
    onDocumentTitleChange,
    parseEditorContent,
    reloadVersion,
    scrollContainerRef,
    clearDocumentDirty,
  ]);

  useEffect(() => {
    scrollContainerRef.current?.scrollTo(0, 0);
  }, [scrollContainerRef]);

  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
      if (sourceTimeoutRef.current) {
        clearTimeout(sourceTimeoutRef.current);
      }
      if (needsSaveRef.current) {
        void flushPendingSave();
      }
    };
  }, [flushPendingSave]);

  return {
    effectiveSourceMode,
    finalizeProvisionalFilename,
    flushPendingSave,
    getMarkdown,
    handleSourceChange,
    isLoadingRef,
    isSaving,
    provisionalFilenameNoteIdRef,
    scheduleSave,
    sourceContent,
    toggleSourceMode,
  };
}
