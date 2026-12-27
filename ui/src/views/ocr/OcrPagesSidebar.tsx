/**
 * Virtualized / lazy-loading left **PDF Pages** thumbnail sidebar for Manual OCR Editor mode
 * (feature 025, T027 & T035; FR-004, FR-014, FR-019).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Renders only the
 * visible viewport window (+ small overscan) so 200–500 page scanned PDFs never eagerly mount or
 * request every thumbnail image at once.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { PopupMenu, type PopupMenuItem } from '@/app/PopupMenu';
import { useAppServices, useCommandContext } from '@/app/services';
import { tip } from '@/app/tooltips';
import { ocrRenderUrl } from '@/features/ocr/ocrPreviewUrls';
import { isPageFullCover } from '@/features/ocr/workspace/ocrAreaGeometry';
import { computeRelativeMoveSlot } from '@/features/ocr/workspace/ocrPageSpine';
import {
  autoDeskewPages,
  clearAreasForPageIds,
  copyPageToClipboard,
  deletePages,
  extractPageToPng,
  insertPageFromClipboard,
  markPageAsImage,
  movePagesRelative,
  movePagesRelativeToPageNumber,
  openAddPagesDialog,
  recognizePages,
  reorderPages,
  replacePageImage,
  resetPagesTransforms,
  rotatePages,
  runAnalyzeLayoutCommand,
  selectPage,
  setPageAsCover,
  splitPage,
  toggleIgnorePages,
  unsetCover,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { isRunLocked, useAppState } from '@/model/store';

import './ocrWorkspace.css';

const PAGE_ROW_HEIGHT = 136;
const OVERSCAN_ROWS = 2;

export function OcrPagesSidebar() {
  const { t } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  const runLocked = useAppState(isRunLocked, services.store);

  const listRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [contextMenu, setContextMenu] = useState<{
    pageId: string;
    x: number;
    y: number;
  } | null>(null);
  const [draggingIds, setDraggingIds] = useState<string[] | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);

  const pages = useMemo(() => ocrState?.project.pages ?? [], [ocrState]);
  const activePageId = ocrState?.activePageId ?? '';
  const selectedSet = useMemo(
    () => new Set(ocrState?.selectedPageIds ?? []),
    [ocrState?.selectedPageIds],
  );
  const cover = ocrState?.project.cover ?? null;
  const activeIndex = useMemo(
    () =>
      Math.max(
        0,
        pages.findIndex((p) => p.id === activePageId),
      ),
    [pages, activePageId],
  );

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const measure = () => setViewportHeight(el.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Keep the active page visible when navigated via toolbar buttons or keyboard shortcuts.
  useEffect(() => {
    const el = listRef.current;
    if (!el || pages.length === 0) return;
    const top = activeIndex * PAGE_ROW_HEIGHT;
    const bottom = top + PAGE_ROW_HEIGHT;
    const viewH = el.clientHeight;
    if (viewH <= 0) return;
    if (top < el.scrollTop) {
      el.scrollTop = top;
      setScrollTop(top);
    } else if (bottom > el.scrollTop + viewH) {
      el.scrollTop = bottom - viewH;
      setScrollTop(bottom - viewH);
    }
  }, [activeIndex, pages.length, viewportHeight]);

  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : PAGE_ROW_HEIGHT * 8;
  const startIndex = Math.max(0, Math.floor(scrollTop / PAGE_ROW_HEIGHT) - OVERSCAN_ROWS);
  const endIndex = Math.min(
    pages.length,
    Math.ceil((scrollTop + effectiveViewportHeight) / PAGE_ROW_HEIGHT) + OVERSCAN_ROWS,
  );
  const visiblePages = pages.slice(startIndex, endIndex);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (runLocked || pages.length === 0) return;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        const targetIds =
          selectedSet.size > 0
            ? pages.filter((p) => selectedSet.has(p.id)).map((p) => p.id)
            : activePageId
              ? [activePageId]
              : [];
        if (targetIds.length > 0 && pages.length - targetIds.length >= 1) {
          event.preventDefault();
          void deletePages(ctx, targetIds);
        }
        return;
      }
      let nextIdx: number | null = null;
      if (event.key === 'ArrowDown') {
        nextIdx = Math.min(pages.length - 1, activeIndex + 1);
      } else if (event.key === 'ArrowUp') {
        nextIdx = Math.max(0, activeIndex - 1);
      } else if (event.key === 'Home') {
        nextIdx = 0;
      } else if (event.key === 'End') {
        nextIdx = pages.length - 1;
      }
      if (nextIdx === null) return;
      event.preventDefault();
      const target = pages[nextIdx];
      if (target) {
        selectPage(services.store, target.id, { range: event.shiftKey });
      }
    },
    [activeIndex, activePageId, ctx, pages, runLocked, selectedSet, services.store],
  );

  const handleDragStart = useCallback(
    (event: ReactDragEvent<HTMLDivElement>, pageId: string) => {
      if (runLocked || pages.length <= 1) {
        event.preventDefault();
        return;
      }
      const dragIds = selectedSet.has(pageId)
        ? pages.filter((p) => selectedSet.has(p.id)).map((p) => p.id)
        : [pageId];
      if (!selectedSet.has(pageId)) {
        selectPage(services.store, pageId);
      }
      setDraggingIds(dragIds);
      event.dataTransfer.effectAllowed = 'move';
      try {
        event.dataTransfer.setData('application/x-mfbe-ocr-pages', JSON.stringify(dragIds));
        event.dataTransfer.setData('text/plain', dragIds.join(','));
      } catch {
        // Synthetic DragEvent in unit/headless tests may omit dataTransfer storage.
      }
    },
    [pages, runLocked, selectedSet, services.store],
  );

  const handleDragOverRow = useCallback(
    (event: ReactDragEvent<HTMLDivElement>, rowIndex: number) => {
      if (
        runLocked ||
        (!draggingIds && !event.dataTransfer.types.includes('application/x-mfbe-ocr-pages'))
      ) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const rect = event.currentTarget.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      setDropSlot(before ? rowIndex : rowIndex + 1);
    },
    [draggingIds, runLocked],
  );

  const handleDropRow = useCallback(
    (event: ReactDragEvent<HTMLDivElement>, rowIndex: number) => {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      const slot = before ? rowIndex : rowIndex + 1;
      let ids = draggingIds;
      if (!ids || ids.length === 0) {
        try {
          const raw = event.dataTransfer.getData('application/x-mfbe-ocr-pages');
          if (raw) {
            const parsed = JSON.parse(raw) as unknown;
            if (Array.isArray(parsed))
              ids = parsed.filter((x): x is string => typeof x === 'string');
          }
        } catch {
          ids = null;
        }
      }
      setDraggingIds(null);
      setDropSlot(null);
      if (ids && ids.length > 0 && !runLocked) {
        void reorderPages(ctx, ids, slot, { confirm: true });
      }
    },
    [ctx, draggingIds, runLocked],
  );

  const handleDragEnd = useCallback(() => {
    setDraggingIds(null);
    setDropSlot(null);
  }, []);

  const handleRowClick = useCallback(
    (event: ReactMouseEvent, pageId: string) => {
      if (runLocked) return;
      selectPage(services.store, pageId, {
        toggle: event.ctrlKey || event.metaKey,
        range: event.shiftKey,
      });
    },
    [runLocked, services.store],
  );

  const handleRowDoubleClick = useCallback(
    (pageId: string) => {
      if (runLocked) return;
      selectPage(services.store, pageId);
      if (services.store.getState().activeView !== 'page') {
        void services.commands.execute('view.page', ctx);
      }
    },
    [ctx, runLocked, services.commands, services.store],
  );

  const menuPage = contextMenu ? (pages.find((p) => p.id === contextMenu.pageId) ?? null) : null;
  const menuItems = useMemo<PopupMenuItem[]>(() => {
    if (!menuPage || !ocrState) return [];
    const targetIds = selectedSet.has(menuPage.id)
      ? pages.filter((p) => selectedSet.has(p.id)).map((p) => p.id)
      : [menuPage.id];
    const allIgnored = targetIds.every((id) => pages.find((p) => p.id === id)?.ignored === true);
    const isFullCover = isPageFullCover(menuPage, cover);
    const pageHasAreas = menuPage.areas.length > 0;
    const canDelete = pages.length - targetIds.length >= 1;
    const canMoveUp = computeRelativeMoveSlot(pages, targetIds, 'up') !== null;
    const canMoveDown = computeRelativeMoveSlot(pages, targetIds, 'down') !== null;
    const canMoveFirst = computeRelativeMoveSlot(pages, targetIds, 'first') !== null;
    const canMoveLast = computeRelativeMoveSlot(pages, targetIds, 'last') !== null;

    const menuPageIndex = pages.findIndex((p) => p.id === menuPage.id);
    const menuPageNumber = menuPageIndex >= 0 ? menuPageIndex + 1 : 1;

    const items: PopupMenuItem[] = [
      {
        id: 'insertSubmenu',
        label: t('ocrEditor.pages.context.insertSubmenu'),
        enabled: !runLocked,
        run: () => undefined,
        items: [
          {
            id: 'insertBefore',
            label: t('ocrEditor.pages.context.insertBefore'),
            enabled: !runLocked,
            run: () => void openAddPagesDialog(ctx, { kind: 'before', pageNumber: menuPageNumber }),
          },
          {
            id: 'insertAfter',
            label: t('ocrEditor.pages.context.insertAfter'),
            enabled: !runLocked,
            run: () => void openAddPagesDialog(ctx, { kind: 'after', pageNumber: menuPageNumber }),
          },
          'separator',
          {
            id: 'pasteBefore',
            label: t('ocrEditor.pages.context.pasteBefore'),
            enabled: !runLocked,
            run: () => void insertPageFromClipboard(ctx, menuPage.id, 'before'),
          },
          {
            id: 'pasteAfter',
            label: t('ocrEditor.pages.context.pasteAfter'),
            enabled: !runLocked,
            run: () => void insertPageFromClipboard(ctx, menuPage.id, 'after'),
          },
        ],
      },
      {
        id: 'replacePage',
        label: t('ocrEditor.pages.context.replacePage'),
        enabled: !runLocked,
        run: () => void replacePageImage(ctx, menuPage.id),
      },
      {
        id: 'extractPage',
        label: t('ocrEditor.pages.context.extractPage'),
        enabled: !runLocked,
        run: () => void extractPageToPng(ctx, menuPage.id),
      },
      {
        id: 'copyPage',
        label: t('ocrEditor.pages.context.copyPage'),
        enabled: !runLocked,
        run: () => void copyPageToClipboard(ctx, menuPage.id),
      },
      {
        id: 'reorderSubmenu',
        label: t('ocrEditor.pages.context.reorderSubmenu'),
        enabled: !runLocked && pages.length > 1,
        run: () => undefined,
        items: [
          {
            id: 'moveUp',
            label: t('ocrEditor.pages.context.moveUp'),
            enabled: !runLocked && canMoveUp,
            run: () => void movePagesRelative(ctx, targetIds, 'up'),
          },
          {
            id: 'moveDown',
            label: t('ocrEditor.pages.context.moveDown'),
            enabled: !runLocked && canMoveDown,
            run: () => void movePagesRelative(ctx, targetIds, 'down'),
          },
          {
            id: 'moveFirst',
            label: t('ocrEditor.pages.context.moveFirst'),
            enabled: !runLocked && canMoveFirst,
            run: () => void movePagesRelative(ctx, targetIds, 'first'),
          },
          {
            id: 'moveLast',
            label: t('ocrEditor.pages.context.moveLast'),
            enabled: !runLocked && canMoveLast,
            run: () => void movePagesRelative(ctx, targetIds, 'last'),
          },
          'separator',
          {
            id: 'moveBeforePage',
            label: t('ocrEditor.pages.context.moveBeforePage'),
            enabled: !runLocked && pages.length > 1,
            run: () => void movePagesRelativeToPageNumber(ctx, targetIds, 'before'),
          },
          {
            id: 'moveAfterPage',
            label: t('ocrEditor.pages.context.moveAfterPage'),
            enabled: !runLocked && pages.length > 1,
            run: () => void movePagesRelativeToPageNumber(ctx, targetIds, 'after'),
          },
        ],
      },
      {
        id: 'deletePages',
        label: t('ocrEditor.pages.context.deletePages'),
        enabled: !runLocked && canDelete,
        run: () => void deletePages(ctx, targetIds),
      },
      'separator',
      {
        id: 'cover',
        label: t(
          isFullCover ? 'ocrEditor.pages.context.unsetCover' : 'ocrEditor.pages.context.setCover',
        ),
        enabled: !runLocked,
        run: () => {
          if (isFullCover) void unsetCover(ctx);
          else void setPageAsCover(ctx, menuPage.id);
        },
      },
    ];
    if (!isFullCover) {
      items.push({
        id: 'markAsImage',
        label: t('ocrEditor.pages.context.markAsImage'),
        enabled: !runLocked,
        run: () => void markPageAsImage(ctx, menuPage.id),
      });
    }
    const targetPages = pages.filter((p) => targetIds.includes(p.id));
    const analyzablePages = targetPages.filter((p) => !p.ignored && !isPageFullCover(p, cover));
    const anyHasAreas = targetPages.some((p) => p.areas.length > 0);
    items.push(
      'separator',
      {
        id: 'ignore',
        label: t(
          allIgnored ? 'ocrEditor.pages.context.unignore' : 'ocrEditor.pages.context.ignore',
        ),
        enabled: !runLocked,
        run: () => toggleIgnorePages(ctx, targetIds, !allIgnored),
      },
      'separator',
      {
        id: 'analyzePage',
        label: t('ocrEditor.pages.context.analyzePage'),
        enabled: !runLocked && analyzablePages.length > 0,
        run: () => {
          if (targetIds.length === 1 && ocrState.activePageId !== menuPage.id) {
            selectPage(services.store, menuPage.id);
          }
          void runAnalyzeLayoutCommand(ctx, {
            defaultKind: targetIds.length > 1 ? 'selected' : 'current',
          });
        },
      },
      {
        id: 'recognizePage',
        label: t('ocrEditor.pages.context.recognizePage'),
        enabled: !runLocked && analyzablePages.length > 0 && anyHasAreas,
        run: () => void recognizePages(ctx, targetIds, false),
      },
      'separator',
      {
        id: 'rotateCw',
        label: t('ocrEditor.pages.context.rotateCw'),
        enabled: !runLocked,
        run: () => void rotatePages(ctx, targetIds, 90),
      },
      {
        id: 'rotateCcw',
        label: t('ocrEditor.pages.context.rotateCcw'),
        enabled: !runLocked,
        run: () => void rotatePages(ctx, targetIds, 270),
      },
      {
        id: 'autoDeskew',
        label: t('ocrEditor.pages.context.autoDeskew'),
        enabled: !runLocked,
        run: () => void autoDeskewPages(ctx, targetIds),
      },
      {
        id: 'splitVerticalLr',
        label: t('ocrEditor.pages.context.splitVerticalLr'),
        enabled: !runLocked && !pageHasAreas,
        run: () => void splitPage(ctx, menuPage.id, 'verticalLr'),
      },
      {
        id: 'splitVerticalRl',
        label: t('ocrEditor.pages.context.splitVerticalRl'),
        enabled: !runLocked && !pageHasAreas,
        run: () => void splitPage(ctx, menuPage.id, 'verticalRl'),
      },
      {
        id: 'splitHorizontal',
        label: t('ocrEditor.pages.context.splitHorizontal'),
        enabled: !runLocked && !pageHasAreas,
        run: () => void splitPage(ctx, menuPage.id, 'horizontal'),
      },
      {
        id: 'resetTransforms',
        label: t('ocrEditor.pages.context.resetTransforms'),
        enabled: !runLocked,
        run: () => void resetPagesTransforms(ctx, targetIds),
      },
      'separator',
      {
        id: 'clearPageAreas',
        label: t('ocrEditor.pages.context.clearPageAreas'),
        enabled: !runLocked && anyHasAreas,
        run: () => void clearAreasForPageIds(ctx, targetIds),
      },
    );
    return items;
  }, [cover, ctx, menuPage, ocrState, pages, runLocked, selectedSet, services.store, t]);

  if (!ocrState) {
    return <div className="mfbe-ocr-sidebar" data-testid="ocr-pages-sidebar" />;
  }

  return (
    <div className="mfbe-ocr-sidebar" data-testid="ocr-pages-sidebar">
      <div className="mfbe-ocr-sidebar-header">
        <span className="mfbe-ocr-sidebar-title">{t('ocrEditor.pages.title')}</span>
        <span className="mfbe-ocr-sidebar-count" data-testid="ocr-pages-count">
          {t('ocrEditor.toolbar.pageOf', {
            current: pages.length > 0 ? activeIndex + 1 : 0,
            total: pages.length,
          })}
        </span>
      </div>

      <div
        ref={listRef}
        className="mfbe-ocr-pages-list"
        role="listbox"
        aria-label={t('ocrEditor.pages.title')}
        aria-multiselectable="true"
        tabIndex={0}
        data-testid="ocr-pages-list"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        onKeyDown={handleKeyDown}
      >
        {pages.length === 0 ? (
          <div className="mfbe-ocr-sidebar-empty" data-testid="ocr-pages-empty">
            {t('ocrEditor.emptyState.sidebarHint')}
          </div>
        ) : (
          <div
            className="mfbe-ocr-pages-spacer"
            style={{ height: `${pages.length * PAGE_ROW_HEIGHT}px` }}
          >
            <div
              className="mfbe-ocr-pages-window"
              style={{ transform: `translateY(${startIndex * PAGE_ROW_HEIGHT}px)` }}
            >
              {visiblePages.map((page, offset) => {
                const index = startIndex + offset;
                const isActive = page.id === activePageId;
                const isSelected = selectedSet.has(page.id);
                const isCover = cover?.pageId === page.id;
                const isDragging = draggingIds?.includes(page.id) ?? false;
                const showDropBefore = dropSlot === index;
                const showDropAfter = dropSlot === index + 1 && index === pages.length - 1;
                const hasTransform =
                  page.transform.rotationCw !== 0 ||
                  Math.abs(page.transform.skewDeg) >= 0.1 ||
                  page.transform.crop.left > 0 ||
                  page.transform.crop.top > 0 ||
                  page.transform.crop.right > 0 ||
                  page.transform.crop.bottom > 0;
                const recognizedCount = page.areas.filter((a) => a.recognition !== null).length;
                const editedCount = page.areas.filter((a) => a.recognition?.userEdited).length;
                const rev = ocrState.renderRevisionByPage[page.id] ?? 0;
                const thumbUrl = ocrRenderUrl(ocrState.sessionId, page.id, 'thumb', rev, {
                  cleanup: true,
                });
                const pageLabel = t('ocrEditor.pages.pageLabel', { num: index + 1 });

                return (
                  <div
                    key={page.id}
                    role="option"
                    aria-selected={isSelected}
                    draggable={!runLocked && pages.length > 1}
                    {...tip(t('tip.ocrEditor.pageThumbnail'))}
                    className={[
                      'mfbe-ocr-page-row',
                      isActive ? 'mfbe-ocr-page-row-active' : '',
                      isSelected ? 'mfbe-ocr-page-row-selected' : '',
                      page.ignored ? 'mfbe-ocr-page-row-ignored' : '',
                      isDragging ? 'mfbe-ocr-page-row-dragging' : '',
                      showDropBefore ? 'mfbe-ocr-page-row-drop-before' : '',
                      showDropAfter ? 'mfbe-ocr-page-row-drop-after' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ height: `${PAGE_ROW_HEIGHT}px` }}
                    data-testid={`ocr-page-item-${page.id}`}
                    data-page-id={page.id}
                    data-page-index={index + 1}
                    data-active={isActive ? 'true' : 'false'}
                    data-selected={isSelected ? 'true' : 'false'}
                    data-ignored={page.ignored ? 'true' : 'false'}
                    data-cover={isCover ? 'true' : 'false'}
                    onClick={(event) => handleRowClick(event, page.id)}
                    onDoubleClick={() => handleRowDoubleClick(page.id)}
                    onDragStart={(event) => handleDragStart(event, page.id)}
                    onDragOver={(event) => handleDragOverRow(event, index)}
                    onDrop={(event) => handleDropRow(event, index)}
                    onDragEnd={handleDragEnd}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      if (runLocked) return;
                      if (!selectedSet.has(page.id)) {
                        selectPage(services.store, page.id);
                      }
                      setContextMenu({
                        pageId: page.id,
                        x: Math.round(event.clientX),
                        y: Math.round(event.clientY),
                      });
                    }}
                  >
                    <div className="mfbe-ocr-page-thumb-frame">
                      <img
                        className="mfbe-ocr-page-thumb-img"
                        src={thumbUrl}
                        alt={pageLabel}
                        loading="lazy"
                        decoding="async"
                        fetchPriority="low"
                        draggable={false}
                        data-testid={`ocr-page-thumb-${page.id}`}
                      />
                    </div>
                    <div className="mfbe-ocr-page-meta">
                      <div className="mfbe-ocr-page-heading">
                        <span className="mfbe-ocr-page-num">{pageLabel}</span>
                      </div>
                      <div className="mfbe-ocr-page-badges">
                        {isCover ? (
                          <span
                            className="mfbe-ocr-pill mfbe-ocr-pill-cover"
                            data-testid={`ocr-page-cover-badge-${page.id}`}
                          >
                            {`\u2605 ${t('ocrEditor.pages.coverBadge')}`}
                          </span>
                        ) : null}
                        {page.ignored ? (
                          <span
                            className="mfbe-ocr-pill mfbe-ocr-pill-ignored"
                            data-testid={`ocr-page-ignored-badge-${page.id}`}
                          >
                            {t('ocrEditor.pages.ignoredBadge')}
                          </span>
                        ) : null}
                        {page.areas.length > 0 ? (
                          <span
                            className="mfbe-ocr-pill mfbe-ocr-pill-areas"
                            data-testid={`ocr-page-areas-badge-${page.id}`}
                          >
                            {t('ocrEditor.pages.areasCount', { count: page.areas.length })}
                          </span>
                        ) : null}
                        {editedCount > 0 ? (
                          <span className="mfbe-ocr-pill mfbe-ocr-pill-edited">
                            {t('ocrEditor.pages.editedBadge')}
                          </span>
                        ) : recognizedCount > 0 ? (
                          <span className="mfbe-ocr-pill mfbe-ocr-pill-ocr">
                            {`${t('ocrEditor.pages.recognizedBadge')} ${recognizedCount}`}
                          </span>
                        ) : null}
                        {hasTransform && page.transform.rotationCw !== 0 ? (
                          <span className="mfbe-ocr-pill mfbe-ocr-pill-transform">
                            {`${page.transform.rotationCw}\u00B0`}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {contextMenu && menuPage ? (
        <PopupMenu
          testId="ocr-page-context-menu"
          ariaLabel={t('ocrEditor.pages.title')}
          position={{ x: contextMenu.x, y: contextMenu.y }}
          onClose={() => setContextMenu(null)}
          items={menuItems}
        />
      ) : null}
    </div>
  );
}

export default OcrPagesSidebar;
