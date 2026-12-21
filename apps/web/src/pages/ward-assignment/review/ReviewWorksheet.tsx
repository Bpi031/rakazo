import { Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  Textarea,
} from "@rakazo/ui-web";
import { Check, CircleAlert, Ellipsis, Pencil } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSheetZoom } from "../../../lib/use-sheet-zoom";
import { DoctorCombobox } from "../../hospital/DoctorCombobox";
import { doctorChoiceLabel } from "../../hospital/doctor-search";
import type { WardMonth, WardSheet } from "../model";
import { nativeSheetViewportRanges } from "../sheet-viewport";
import { sourceCellStyle } from "../source-cell-style";
import { wardCalendarDayLabel } from "../ward-calendar";
import { createWardWorkbookPreview } from "../ward-workbook-preview";
import { excelColumnName } from "../ward-xlsx";
import {
  positionInView,
  reviewSheetLayout,
  sheetColumnHeaderHeight,
  sheetRowHeaderWidth,
} from "./review-sheet-layout";
import type {
  ReviewCell,
  ReviewDoctor,
  ReviewEditableName,
  ReviewPatch,
  ReviewRegion,
} from "./review-types";
import { reviewCellKey } from "./review-types";
import "./review-preview.css";

export type ReviewMarker = ReviewCell & { issueId: string };
export type ReviewFocus = ReviewCell & { request: number };

type Props = {
  workbook: WardMonth;
  month: string;
  sheetIndex: number;
  onSheetChange: (sheetIndex: number) => void;
  regions: readonly ReviewRegion[];
  markers: readonly ReviewMarker[];
  focus?: ReviewFocus | null;
  edits: readonly ReviewPatch[];
  editableNames: ReadonlyMap<string, ReviewEditableName>;
  doctors: readonly ReviewDoctor[];
  onNameEdit: (
    cell: ReviewCell,
    name: string,
    mode: "name" | "full",
    corpId?: string,
  ) => string | undefined;
  onIssueClick: (issueId: string) => void;
  onColumnMenu: (sheetIndex: number, column: number, anchor: { x: number; y: number }) => void;
};

type Preview = ReturnType<typeof createWardWorkbookPreview>;
type Scroll = { top: number; left: number };
type Viewport = Scroll & { height: number; width: number; scrolledHorizontally: boolean };
const scrollWindow = 72;

function viewportScroll({ top, left }: Scroll) {
  return {
    top: Math.floor(top / scrollWindow) * scrollWindow,
    left: Math.floor(left / scrollWindow) * scrollWindow,
    scrolledHorizontally: left > 0,
  };
}

function withReviewPatches(workbook: WardMonth, edits: readonly ReviewPatch[]) {
  if (!edits.length) return workbook;
  const bySheet = new Map<number, Map<number, ReviewPatch[]>>();
  for (const patch of edits) {
    const sheet = bySheet.get(patch.sheetIndex) ?? new Map<number, ReviewPatch[]>();
    const row = sheet.get(patch.row) ?? [];
    row.push(patch);
    sheet.set(patch.row, row);
    bySheet.set(patch.sheetIndex, sheet);
  }
  return {
    ...workbook,
    sheets: workbook.sheets.map((sheet) => {
      const native = sheet.source?.native;
      const patches = native && bySheet.get(native.index);
      if (!native || !patches) return sheet;
      const rows = sheet.rows.slice();
      for (const [index, changes] of patches) {
        const row = rows[index];
        if (!row) continue;
        const cells = { ...row.cells };
        for (const change of changes) {
          const key = native.columns[change.column]?.key;
          if (key) cells[key] = change.excel?.type === "number" ? change.excel.value : change.value;
        }
        rows[index] = { ...row, cells };
      }
      return { ...sheet, rows };
    }),
  };
}

export function ReviewWorksheet(props: Props) {
  const { t } = useLingui();
  const previewId = useId();
  const {
    workbook,
    month,
    sheetIndex,
    onSheetChange,
    regions,
    markers,
    focus,
    edits,
    editableNames,
    doctors,
    onNameEdit,
    onIssueClick,
    onColumnMenu,
  } = props;
  const scrollBySheet = useMemo(() => new Map<number, Scroll>(), [workbook]);
  const [sweptWorkbook, setSweptWorkbook] = useState<WardMonth>();
  const { displayed, preview, changedCells } = useMemo(() => {
    const displayed = withReviewPatches(workbook, edits);
    const changedCells = new Map(edits.map((edit) => [reviewCellKey(edit), edit.value]));
    try {
      return {
        displayed,
        changedCells,
        preview: createWardWorkbookPreview(displayed, {}, month),
      };
    } catch {
      // An unsupported preview formula does not prevent review of the original cached values.
      return { displayed, changedCells, preview: undefined };
    }
  }, [workbook, edits, month]);
  const sheets = displayed.sheets.filter((sheet) => sheet.source?.native);
  const active = sheets.find((sheet) => sheet.source?.native?.index === sheetIndex) ?? sheets[0];
  const activeIndex = active?.source?.native?.index;
  const hasRegions = regions.some((region) => region.sheetIndex === activeIndex);
  const sweep = sweptWorkbook !== workbook && hasRegions;
  if (!active || activeIndex === undefined) return null;

  return (
    <section
      className="ward-review-preview"
      aria-label={t`Worksheet preview`}
      data-sweep={sweep || undefined}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && event.animationName === "ward-review-sweep-end")
          setSweptWorkbook(workbook);
      }}
    >
      <SheetFrame
        key={active.id}
        sheet={active}
        sheetIndex={activeIndex}
        panelId={`${previewId}-panel`}
        labelledBy={`${previewId}-sheet-${activeIndex}`}
        preview={preview}
        regions={regions}
        markers={markers}
        focus={focus?.sheetIndex === activeIndex ? focus : undefined}
        changedCells={changedCells}
        editableNames={editableNames}
        doctors={doctors}
        onNameEdit={onNameEdit}
        scrollBySheet={scrollBySheet}
        onIssueClick={onIssueClick}
        onColumnMenu={onColumnMenu}
      />
      <div className="ward-review-tabs" role="tablist" aria-label={t`Worksheets`}>
        {sheets.map((sheet, index) => {
          const id = sheet.source!.native!.index;
          return (
            <button
              key={sheet.id}
              type="button"
              role="tab"
              id={`${previewId}-sheet-${id}`}
              aria-controls={`${previewId}-panel`}
              aria-selected={id === activeIndex}
              tabIndex={id === activeIndex ? 0 : -1}
              onClick={() => onSheetChange(id)}
              onKeyDown={(event) => {
                const count = sheets.length;
                const next =
                  event.key === "ArrowRight"
                    ? (index + 1) % count
                    : event.key === "ArrowLeft"
                      ? (index + count - 1) % count
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? count - 1
                          : undefined;
                if (next === undefined) return;
                event.preventDefault();
                onSheetChange(sheets[next]!.source!.native!.index);
                event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
              }}
            >
              {sheet.name}
            </button>
          );
        })}
      </div>
    </section>
  );
}

type SheetFrameProps = Pick<
  Props,
  | "regions"
  | "markers"
  | "onIssueClick"
  | "onColumnMenu"
  | "editableNames"
  | "doctors"
  | "onNameEdit"
> & {
  sheet: WardSheet;
  sheetIndex: number;
  panelId: string;
  labelledBy: string;
  preview: Preview;
  focus?: ReviewFocus;
  changedCells: ReadonlyMap<string, string>;
  scrollBySheet: Map<number, Scroll>;
};

function SheetFrame({
  sheet,
  sheetIndex,
  panelId,
  labelledBy,
  preview,
  regions,
  markers,
  focus,
  changedCells,
  editableNames,
  doctors,
  onNameEdit,
  scrollBySheet,
  onIssueClick,
  onColumnMenu,
}: SheetFrameProps) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<{ key: string; mode: "name" | "full" }>();
  const [menuTarget, setMenuTarget] = useState<string>();
  const native = sheet.source!.native!;
  const format = preview?.worksheetLayout(sheetIndex);
  const layout = useMemo(() => reviewSheetLayout(sheet, format, focus), [sheet, format, focus])!;
  const { rows, columns, rowOffsets, colOffsets, frozenRows } = layout;
  const { attach, viewport: scroll, scale, onKeyDown } = useSheetZoom<HTMLDivElement>();
  const focusedPoint = focus ? layout.visiblePosition(focus) : undefined;
  const [screen, setViewport] = useState<Viewport>(() => ({
    ...viewportScroll(scrollBySheet.get(sheetIndex) ?? { left: 0, top: 0 }),
    height: 480,
    width: 820,
  }));
  // The scroll box uses physical pixels; the workbook grid and its virtual window use sheet pixels.
  const viewport = {
    top: screen.top / scale,
    left: screen.left / scale,
    width: screen.width / scale,
    height: screen.height / scale,
    scrolledHorizontally: screen.scrolledHorizontally,
  };
  let frozenColumns = layout.frozenColumns;
  const scrollableWidth = Math.min(130, viewport.width / 3);
  while (frozenColumns > 0 && colOffsets[frozenColumns]! + scrollableWidth > viewport.width)
    frozenColumns--;
  const frozenHeight = rowOffsets[frozenRows]!;
  const frozenWidth = colOffsets[frozenColumns]!;
  const restoredScroll = useRef(scrollBySheet.get(sheetIndex));

  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    if (restoredScroll.current) {
      const { top, left } = restoredScroll.current;
      box.scrollTo(left, top);
    }
    function measure() {
      if (!box) return;
      const width = box.clientWidth;
      const height = box.clientHeight;
      setViewport((old) =>
        old.width === width && old.height === height ? old : { ...old, width, height },
      );
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const focusRow = focusedPoint?.row;
  const focusColumn = focusedPoint?.column;
  const focusEndRow = focusedPoint?.merged?.lastRow ?? focusRow;
  const focusEndColumn = focusedPoint?.merged?.lastColumn ?? focusColumn;
  useLayoutEffect(() => {
    const box = scroll.current;
    if (
      !box ||
      !screen.width ||
      !screen.height ||
      focusRow === undefined ||
      focusEndRow === undefined ||
      focusColumn === undefined ||
      focusEndColumn === undefined
    )
      return;
    const sheetScale = Number(box.dataset.sheetZoom) || 1;
    const viewHeight = box.clientHeight / sheetScale;
    const viewWidth = box.clientWidth / sheetScale;
    const top =
      focusEndRow < frozenRows
        ? box.scrollTop / sheetScale
        : positionInView(
            rowOffsets[focusRow]! + sheetColumnHeaderHeight,
            rowOffsets[focusEndRow + 1]! + sheetColumnHeaderHeight,
            box.scrollTop / sheetScale,
            viewHeight,
            Math.min(frozenHeight + sheetColumnHeaderHeight, Math.max(0, viewHeight - 20)),
          );
    const left =
      focusEndColumn < frozenColumns
        ? box.scrollLeft / sheetScale
        : positionInView(
            colOffsets[focusColumn]!,
            colOffsets[focusEndColumn + 1]!,
            box.scrollLeft / sheetScale,
            viewWidth,
            Math.min(frozenWidth, Math.max(0, viewWidth - 20)),
          );
    box.scrollTo({ top: top * sheetScale, left: left * sheetScale });
  }, [
    focus?.request,
    focusRow,
    focusColumn,
    focusEndRow,
    focusEndColumn,
    rowOffsets,
    colOffsets,
    frozenRows,
    frozenColumns,
    frozenHeight,
    frozenWidth,
    screen.height,
    screen.width,
    scroll,
  ]);

  const byColumn = useMemo(() => {
    const byColumn = new Map<number, ReviewRegion[]>();
    for (const region of regions) {
      if (region.sheetIndex !== sheetIndex) continue;
      for (let column = region.startColumn; column <= region.endColumn; column++) {
        const entries = byColumn.get(column);
        if (entries) entries.push(region);
        else byColumn.set(column, [region]);
      }
    }
    return byColumn;
  }, [regions, sheetIndex]);
  const issues = useMemo(() => {
    const markersAt = new Map<string, ReviewMarker>();
    for (const marker of markers) {
      if (marker.sheetIndex !== sheetIndex) continue;
      const point = layout.visiblePosition(marker);
      if (point) markersAt.set(`${point.row}:${point.column}`, marker);
    }
    return markersAt;
  }, [markers, layout, sheetIndex]);

  const ranges = nativeSheetViewportRanges(
    rowOffsets,
    viewport.top,
    viewport.height + scrollWindow,
    frozenRows,
    layout.verticalRanges,
    focusRow,
  );
  function menuAt(event: React.MouseEvent<HTMLButtonElement>, column: number) {
    event.preventDefault();
    const target = event.currentTarget;
    const rect = target.getBoundingClientRect();
    onColumnMenu(
      sheetIndex,
      column,
      event.type === "contextmenu"
        ? { x: event.clientX, y: event.clientY }
        : { x: rect.left, y: rect.bottom },
    );
  }

  const renderedRows = [];
  let previous = 0;
  for (const { start, end } of ranges) {
    if (start > previous)
      renderedRows.push(
        <Spacer
          key={`gap-${previous}`}
          height={rowOffsets[start]! - rowOffsets[previous]!}
          columns={columns.length}
        />,
      );
    for (let visibleRow = start; visibleRow < end; visibleRow++) {
      const { row, height, physical } = rows[visibleRow]!;
      const rowTop = sheetColumnHeaderHeight + rowOffsets[visibleRow]!;
      renderedRows.push(
        <tr key={row.id} style={{ height }} aria-rowindex={physical + 2}>
          <th
            scope="row"
            className="ward-review-row-number"
            style={visibleRow < frozenRows ? { top: rowTop } : undefined}
            data-frozen-row={visibleRow < frozenRows || undefined}
            data-focus-axis={focus?.row === physical || undefined}
          >
            {physical + 1}
          </th>
          {columns.map((column, visibleColumn) => {
            const merged = layout.mergedCell(visibleRow, visibleColumn);
            if (merged && (merged.firstRow !== visibleRow || merged.firstColumn !== visibleColumn))
              return null;
            const lastRow = merged?.lastRow ?? visibleRow;
            const lastColumn = merged?.lastColumn ?? visibleColumn;
            const sourceRow = merged?.originalRow ?? physical;
            const sourceColumn = merged?.originalColumn ?? column.physical;
            const cell = { sheetIndex, row: sourceRow, column: sourceColumn };
            const sourceKey = native.columns[sourceColumn]!.key;
            const source = sheet.rows[sourceRow];
            const original = source?.sourceCells?.[sourceKey];
            const rowSpan = lastRow - visibleRow + 1;
            const colSpan = lastColumn - visibleColumn + 1;
            const pinTop = lastRow < frozenRows;
            const pinLeft = lastColumn < frozenColumns;
            const marker = issues.get(`${visibleRow}:${visibleColumn}`);
            const active = focusRow === visibleRow && focusColumn === visibleColumn;
            const windowLeft = viewport.left - 120;
            const windowRight = viewport.left + viewport.width + 120 + scrollWindow;
            const outside =
              colOffsets[lastColumn + 1]! < windowLeft || colOffsets[visibleColumn]! > windowRight;
            if (!active && !pinLeft && !merged && outside)
              return <td key={column.key} aria-hidden="true" />;

            const conditional = preview?.conditionalStyle(sheetIndex, sourceRow, sourceKey);
            const base = original?.nativeFormat
              ? { ...original, ...original.nativeFormat }
              : original;
            const styled = conditional ? { ...base, ...conditional } : base;
            const changed = changedCells.get(reviewCellKey(cell));
            const raw = source?.cells[sourceKey] ?? "";
            const calculated = preview?.calculated(sheetIndex, sourceRow, sourceKey)?.text;
            const day =
              sourceRow === native.calendarHeader && native.dailyColumns.includes(sourceKey)
                ? wardCalendarDayLabel(raw, native.calendarDate1904 === true)
                : undefined;
            const text = changed ?? day ?? calculated ?? original?.text ?? raw;
            const region = byColumn
              .get(sourceColumn)
              ?.find(
                ({ startRow, endRow }) =>
                  sourceRow <= endRow && rows[lastRow]!.physical >= startRow,
              );
            const edges = region && {
              top: sourceRow <= region.startRow,
              bottom: rows[lastRow]!.physical >= region.endRow,
              left: sourceColumn <= region.startColumn,
              right: columns[lastColumn]!.physical >= region.endColumn,
            };
            let overflow = 0;
            if (
              !merged &&
              text &&
              !styled?.wrapText &&
              !styled?.shrinkToFit &&
              styled?.align !== "center" &&
              styled?.align !== "right" &&
              !text.includes("\n") &&
              !/^[-+]?\d+(?:\.\d+)?$/.test(text)
            ) {
              for (let neighbor = visibleColumn + 1; neighbor < columns.length; neighbor++) {
                // Keep a frozen label within the frozen pane when the rest of the row has scrolled.
                if (pinLeft && viewport.scrolledHorizontally && neighbor >= frozenColumns) break;
                if (
                  row.cells[columns[neighbor]!.key] ||
                  preview?.formula(sheetIndex, physical, columns[neighbor]!.key) ||
                  layout.mergedCell(visibleRow, neighbor) ||
                  issues.has(`${visibleRow}:${neighbor}`) ||
                  byColumn
                    .get(columns[neighbor]!.physical)
                    ?.some(({ startRow, endRow }) => physical >= startRow && physical <= endRow)
                )
                  break;
                overflow += columns[neighbor]!.width;
              }
            }
            const address = `${excelColumnName(sourceColumn)}${sourceRow + 1}`;
            const cellKey = reviewCellKey(cell);
            const editable = editableNames.get(cellKey);
            const showEditor = editable && editing?.key === cellKey;
            return (
              <td
                key={column.key}
                rowSpan={rowSpan > 1 ? rowSpan : undefined}
                colSpan={colSpan > 1 ? colSpan : undefined}
                data-ward-cell={cellKey}
                data-editable-name={editable ? true : undefined}
                data-name-editor-open={showEditor || undefined}
                tabIndex={editable ? 0 : undefined}
                aria-colindex={sourceColumn + 2}
                data-frozen-row={pinTop || undefined}
                data-frozen-column={pinLeft || undefined}
                data-review-region={region?.kind}
                data-region-tone={region ? region.group % 5 : undefined}
                data-edge-top={edges?.top || undefined}
                data-edge-bottom={edges?.bottom || undefined}
                data-edge-left={edges?.left || undefined}
                data-edge-right={edges?.right || undefined}
                data-review-issue={marker ? true : undefined}
                data-review-focus={active || undefined}
                data-review-changed={changed !== undefined || undefined}
                data-ward-spill={overflow > 0 || undefined}
                data-number={
                  ((!styled?.align || styled.align === "general") &&
                    /^[-+]?\d+(?:\.\d+)?$/.test(text)) ||
                  undefined
                }
                style={{
                  ...sourceCellStyle(styled),
                  top: pinTop ? rowTop : undefined,
                  left: pinLeft ? colOffsets[visibleColumn] : undefined,
                }}
                title={editable ? t`${text} (double-click to edit name)` : text || undefined}
                onDoubleClick={
                  editable
                    ? (event) => {
                        if (event.target === event.currentTarget)
                          setEditing({ key: cellKey, mode: "name" });
                      }
                    : undefined
                }
                onKeyDown={
                  editable
                    ? (event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === "F2") {
                          event.preventDefault();
                          setEditing({ key: cellKey, mode: "name" });
                        }
                      }
                    : undefined
                }
              >
                <div
                  className="ward-review-cell-line"
                  data-wrap={styled?.wrapText || text.includes("\n") || undefined}
                  data-vertical-align={styled?.verticalAlign}
                  style={overflow ? { width: column.width + overflow - 1 } : undefined}
                >
                  <span>{text}</span>
                </div>
                {showEditor && (
                  <NameCellEditor
                    key={`${cellKey}:${editing.mode}`}
                    address={address}
                    mode={editing.mode}
                    name={
                      editing.mode === "full"
                        ? editable.raw
                        : editable.raw.slice(editable.start, editable.end)
                    }
                    onCancel={() => setEditing(undefined)}
                    doctors={doctors}
                    onSave={(value, corpId) => onNameEdit(cell, value, editing.mode, corpId)}
                  />
                )}
                {marker && !showEditor && (
                  <button
                    type="button"
                    aria-label={t`Review ${address}`}
                    className="ward-review-cell-issue"
                    onClick={() => onIssueClick(marker.issueId)}
                  >
                    <CircleAlert size={13} aria-hidden="true" />
                  </button>
                )}
              </td>
            );
          })}
        </tr>,
      );
    }
    previous = end;
  }
  if (previous < rows.length)
    renderedRows.push(
      <Spacer
        key={`gap-${previous}`}
        height={rowOffsets[rows.length]! - rowOffsets[previous]!}
        columns={columns.length}
      />,
    );

  return (
    <div
      ref={attach}
      id={panelId}
      role="tabpanel"
      aria-labelledby={labelledBy}
      className="ward-review-sheet-scroll [touch-action:pan-x_pan-y]"
      data-sheet-zoom={scale}
      aria-keyshortcuts="Control+= Control+- Control+0"
      onKeyDown={onKeyDown}
      data-no-gridlines={!layout.showGridLines || undefined}
      onScroll={(event) => {
        const { scrollLeft: left, scrollTop: top } = event.currentTarget;
        scrollBySheet.set(sheetIndex, { left: left / scale, top: top / scale });
        const next = viewportScroll({ left, top });
        setViewport((old) =>
          old.left === next.left &&
          old.top === next.top &&
          old.scrolledHorizontally === next.scrolledHorizontally
            ? old
            : { ...old, ...next },
        );
      }}
    >
      <ContextMenu>
        <ContextMenuTrigger
          render={<table />}
          className="ward-review-sheet select-text"
          aria-label={sheet.name}
          aria-rowcount={sheet.rows.length + 1}
          aria-colcount={native.columns.length + 1}
          style={{ width: colOffsets[columns.length], zoom: scale }}
          onContextMenu={(event) => {
            const cell =
              event.target instanceof Element
                ? event.target.closest<HTMLElement>("td[data-editable-name]")
                : null;
            if (event.defaultPrevented || !cell?.dataset.wardCell || cell.dataset.nameEditorOpen) {
              event.preventBaseUIHandler();
              return;
            }
            setMenuTarget(cell.dataset.wardCell);
          }}
        >
          <colgroup>
            <col style={{ width: sheetRowHeaderWidth }} />
            {columns.map(({ key, width }) => (
              <col key={key} style={{ width }} />
            ))}
          </colgroup>
          <thead>
            <tr aria-rowindex={1}>
              <th className="ward-review-sheet-corner" aria-label={t`Row number`} />
              {columns.map(({ key, physical }, visible) => {
                const letter = excelColumnName(physical);
                const region = byColumn.get(physical)?.[0];
                const owner = region && excelColumnName(region.group);
                const label =
                  region?.kind === "doctor" ? t`Doctors` : (region?.label ?? t`Attribute`);
                const title = region
                  ? region.kind === "doctor"
                    ? t`Column ${letter}, ${label}. Review column options.`
                    : t`Column ${letter}, ${label} for doctors in column ${owner}. Review column options.`
                  : t`Column ${letter}. Review column options.`;
                return (
                  <th
                    key={key}
                    scope="col"
                    data-frozen-column={visible < frozenColumns || undefined}
                    data-focus-axis={focus?.column === physical || undefined}
                    data-region-tone={region ? region.group % 5 : undefined}
                    style={{
                      left: visible < frozenColumns ? colOffsets[visible] : undefined,
                    }}
                  >
                    <button
                      type="button"
                      title={title}
                      aria-label={title}
                      onClick={(event) => menuAt(event, physical)}
                      onContextMenu={(event) => menuAt(event, physical)}
                    >
                      <span>{letter}</span>
                      {region && (
                        <span className="ward-review-region-label" data-kind={region.kind}>
                          {region.kind === "attribute" && <b>{owner}</b>}
                          <span>{label}</span>
                        </span>
                      )}
                      <Ellipsis size={13} aria-hidden="true" />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>{renderedRows}</tbody>
        </ContextMenuTrigger>
        <ContextMenuContent className="data-closed:animate-none">
          <ContextMenuItem
            onClick={() => {
              if (menuTarget) setEditing({ key: menuTarget, mode: "full" });
            }}
          >
            <Pencil aria-hidden="true" />
            <Trans>Edit full cell</Trans>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {!rows.length && (
        <p className="ward-review-empty-sheet">
          <Trans>This worksheet has no visible rows.</Trans>
        </p>
      )}
    </div>
  );
}

function NameCellEditor({
  address,
  name,
  mode,
  doctors,
  onSave,
  onCancel,
}: {
  address: string;
  name: string;
  mode: "name" | "full";
  doctors: readonly ReviewDoctor[];
  onSave: (name: string, corpId?: string) => string | undefined;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const form = useRef<HTMLFormElement>(null);
  const [value, setValue] = useState(name);
  const [picked, setPicked] = useState<ReviewDoctor | null>(null);
  const [error, setError] = useState<string>();
  const errorId = useId();

  useLayoutEffect(() => {
    const input = form.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      "input, textarea",
    );
    input?.focus({ preventScroll: true });
    input?.select();
  }, []);

  function close() {
    const cell = form.current?.closest("td");
    onCancel();
    cell?.focus({ preventScroll: true });
  }

  function editText(text: string) {
    setValue(text);
    setPicked(null);
    setError(undefined);
  }
  const errorProps = {
    "aria-invalid": !!error || undefined,
    "aria-describedby": error ? errorId : undefined,
  };
  return (
    <form
      ref={form}
      className="ward-review-name-editor"
      data-full-cell={mode === "full" || undefined}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        } else if (
          mode === "full" &&
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing &&
          event.target instanceof HTMLTextAreaElement
        ) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const problem = onSave(value, picked?.corpId);
        if (problem) setError(problem);
        else close();
      }}
    >
      {mode === "full" ? (
        <Textarea
          aria-label={t`Cell text in ${address}`}
          rows={2}
          value={value}
          onChange={(event) => editText(event.target.value)}
          {...errorProps}
        />
      ) : (
        <DoctorCombobox
          size="sm"
          className="flex-1"
          aria-label={t`Doctor name in ${address}`}
          doctors={doctors}
          value={picked}
          onValueChange={(doctor) => {
            editText(doctor?.name ?? "");
            setPicked(doctor);
          }}
          text={{
            value: picked ? doctorChoiceLabel(picked) : value,
            onChange: editText,
            showAll: !picked && value === name,
          }}
          {...errorProps}
        />
      )}
      <Button
        type="submit"
        size="icon-sm"
        aria-label={mode === "full" ? t`Save cell` : t`Save name`}
      >
        <Check aria-hidden="true" />
      </Button>
      {error && (
        <span id={errorId} role="alert" className="ward-review-name-error">
          {error}
        </span>
      )}
    </form>
  );
}

function Spacer({ columns, height }: { columns: number; height: number }) {
  return (
    <tr inert className="ward-review-spacer" style={{ height }}>
      <td colSpan={columns + 1} />
    </tr>
  );
}
