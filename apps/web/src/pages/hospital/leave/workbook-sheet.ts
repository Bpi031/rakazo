import type { LeaveCalendar } from "./calendar";
import { leaveWeekday } from "./calendar";
import type { WorkbookLabel } from "./workbook-layout";
import { dayCellPoints, sideCellPoints, workbookLanes } from "./workbook-layout";

// The paper reference uses one real column per day. Do not merge date cells to draw leave:
// an Excel line can begin or end halfway through a cell without losing the Sunday/holiday fill.
export const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
export const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const drawingNs = "http://schemas.openxmlformats.org/drawingml/2006";
const dayWidth = 6.8515625;
const labelWidth = 8.76171875;
const continuationWidth = 15;
const emuPerPt = 12700;
const dayEmu = dayCellPoints * emuPerPt;
const labelEmu = sideCellPoints * emuPerPt;
const headerHeight = 18;
// Anonymous dimensions of the reference form, not headcounts or leave quotas.
// Each month had its own handwriting space and print fit. Expand rather than drop extra intervals.
const monthlyForm = [
  [9, 12, 8, 75],
  [8, 13, 8, 83],
  [9, 19, 9, 53],
  [12, 13, 8, 78],
  [8, 16, 8, 75],
  [9, 15, 8, 78],
  [10, 13, 8, 75],
  [9, 17, 9, 53],
  [9, 18, 9, 54],
  [11, 16, 8, 75],
  [8, 19, 8, 78],
  [9, 19, 8, 75],
] as const;

export function column(n: number): string {
  return (
    (n > 26 ? column(Math.floor((n - 1) / 26)) : "") + String.fromCharCode(65 + ((n - 1) % 26))
  );
}
function xml(value: string) {
  return value
    .replace(/[^\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
export function textCell(address: string, value: string, style = 0) {
  // Inline strings remain text even if a doctor's display name begins with "=".
  return `<c r="${address}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
}
function numberCell(address: string, n: number, style: number) {
  return `<c r="${address}" s="${style}"><v>${n}</v></c>`;
}
const emptyCell = (address: string, style: number) => `<c r="${address}" s="${style}"/>`;
const rowXml = (row: number, ht: number, cells: string[]) =>
  `<row r="${row}" ht="${ht}" customHeight="1">${cells.join("")}</row>`;

// Date fills: weekdays, Sundays, configured holidays. Keep the original cyan month, blue
// grade and peach Misc fields. No doctor's colour is inferred from an unlabelled source style.
const fillColours = ["BFBFBF", "FFFF00", "CCFFFF", "B8CCE4", "FDE9D9"];
const solid = (rgb: string) =>
  `<fill><patternFill patternType="solid"><fgColor rgb="FF${rgb}"/><bgColor indexed="64"/></patternFill></fill>`;
const borderSide = (name: string, weight?: string) =>
  weight ? `<${name} style="${weight}"><color rgb="FF000000"/></${name}>` : `<${name}/>`;
const border = (edge?: string, bottom?: string) =>
  `<border>${borderSide("left", "thin")}${borderSide("right", "thin")}${borderSide("top", edge)}${borderSide("bottom", bottom)}<diagonal/></border>`;
const font = (name: string, pt: number, bold = false) =>
  `<font>${bold ? "<b/>" : ""}<sz val="${pt}"/><name val="${name}"/></font>`;
const xf = (
  fontId: number,
  fillId: number,
  borderId: number,
  alignment: string = 'horizontal="center" vertical="center"',
) =>
  `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${alignment}/></xf>`;
const defaultXf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>';
const normalStyleXf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>';
const fills = [0, 2, 3];
const cellXfs = [
  defaultXf,
  xf(2, 4, 2),
  xf(3, 5, 3, 'horizontal="center" vertical="center" textRotation="90"'),
  xf(1, 6, 2),
  ...fills.map((fill) => xf(1, fill, 2)), // 4..6 weekday title row
  ...fills.map((fill) => xf(1, fill, 5)), // 7..9 day number row
  ...fills.map((fill) => xf(0, fill, 1)), // 10..12 body
  ...fills.map((fill) => xf(0, fill, 3)), // 13..15 section starts
  xf(0, 0, 1, 'horizontal="left" vertical="center" wrapText="1"'), // detail row: 16
  ...fills.map((fill) => xf(0, fill, 4)), // 17..19: bottom edge of the planner
  xf(3, 5, 4),
  xf(1, 6, 4), // 21: bottom Misc
  xf(1, 6, 1), // 22: full peach identity column
  xf(1, 6, 6), // 23: second grade opens with a heavy rule
  xf(3, 5, 6, 'horizontal="center" vertical="center" textRotation="90"'), // 24
  ...fills.map((fill) => xf(0, fill, 6)), // 25..27 heavy second-grade divider
  ...fills.map((fill) => xf(0, fill, 2)), // 28..30 fine Misc divider
  xf(2, 4, 4), // 31: year above medium rule
  xf(1, 6, 3), // 32: first regular grade / identity column
  xf(4, 0, 0, 'horizontal="left" vertical="center"'), // 33: till notes outside the date grid
];
export const workbookStyles = `<styleSheet xmlns="${sheetNs}"><fonts count="5">${font("Arial", 12)}${font("Times New Roman", 12, true)}${font("Times New Roman", 14, true)}${font("Times New Roman", 16, true)}${font("Times New Roman", 12)}</fonts><fills count="7"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fillColours.map(solid).join("")}</fills><borders count="7"><border/>${border()}${border("thin")}${border("medium")}${border(undefined, "thin")}${border("medium", "medium")}${border("thick")}</borders><cellStyleXfs count="1">${normalStyleXf}</cellStyleXfs><cellXfs count="${cellXfs.length}">${cellXfs.join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

type Track = { labels: WorkbookLabel[]; height: number; labelDepth: number };
const textLineHeight = 11;
function trackFor(labels: WorkbookLabel[]): Track {
  const nameLines = Math.max(1, ...labels.map((l) => l.nameLines.length));
  const noteLines = Math.max(0, ...labels.map((l) => l.noteLines.length));
  const labelDepth = 12 + (nameLines - 1) * textLineHeight;
  return {
    labels,
    labelDepth,
    height: Math.max(24, labelDepth + 1 + noteLines * textLineHeight),
  };
}

type Box = readonly [fromDay: number, toDay: number, topPt: number, bottomPt: number];
function drawTrack(track: Track, row: number, precedingHeight: number, shapes: string[]) {
  let id = shapes.length + 1;
  function shape(box: Box, kind: string, drawing: string, paragraph?: string) {
    const [left, right, top, bottom] = box;
    const marker = (tag: string, day: number, pt: number) => {
      const col = Math.floor(day);
      return `<xdr:${tag}><xdr:col>${col + 2}</xdr:col><xdr:colOff>${Math.round((day - col) * dayEmu)}</xdr:colOff><xdr:row>${row - 1}</xdr:row><xdr:rowOff>${Math.round(pt * emuPerPt)}</xdr:rowOff></xdr:${tag}>`;
    };
    const xfrm = `<a:xfrm><a:off x="${Math.round(2 * labelEmu + left * dayEmu)}" y="${Math.round((precedingHeight + top) * emuPerPt)}"/><a:ext cx="${Math.round((right - left) * dayEmu)}" cy="${Math.round((bottom - top) * emuPerPt)}"/></a:xfrm>`;
    shapes.push(
      `<xdr:twoCellAnchor>${marker("from", left, top)}${marker("to", right, bottom)}<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="${id}" name="${kind} ${id}"/><xdr:cNvSpPr${paragraph ? ' txBox="1"' : ""}/></xdr:nvSpPr><xdr:spPr>${xfrm}${drawing}</xdr:spPr>${paragraph || ""}</xdr:sp><xdr:clientData/></xdr:twoCellAnchor>`,
    );
    id++;
  }
  const textbox = (value: string[], box: Box, above: boolean) => {
    const geom =
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln>';
    const paragraphs = value.map(
      (line) =>
        `<a:p><a:pPr algn="ctr"><a:lnSpc><a:spcPts val="1100"/></a:lnSpc></a:pPr><a:r><a:rPr sz="1000"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>${xml(line)}</a:t></a:r></a:p>`,
    );
    const content = `<xdr:txBody><a:bodyPr wrap="none" lIns="0" rIns="0" tIns="0" bIns="0" anchor="${above ? "b" : "t"}"/><a:lstStyle/>${paragraphs.join("")}</xdr:txBody>`;
    shape(box, above ? "Doctor" : "Leave type", geom, content);
  };
  for (const {
    interval,
    nameLines,
    noteLines,
    captionFrom,
    captionTo,
    noteFrom,
    noteTo,
  } of track.labels) {
    const depth = track.labelDepth;
    const y = depth + 0.75;
    textbox(nameLines, [captionFrom, captionTo, 0, depth], true);
    const start = interval.continuesFrom ? "none" : "triangle";
    const end = interval.continuesTo ? "none" : "triangle";
    // Use the source's short dashed stroke for an explicit half-day. Leave other
    // strokes black/solid: the workbook does not define what its extra colours mean.
    const halfDay = interval.lineEnd - interval.lineStart === 0.5;
    const dash = halfDay ? '<a:prstDash val="lgDash"/>' : "";
    const line = `<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill>${dash}<a:headEnd type="${start}" w="med" len="med"/><a:tailEnd type="${end}" w="med" len="med"/></a:ln>`;
    shape([interval.lineStart, interval.lineEnd, y, y], "Leave span", line);
    if (noteLines.length) textbox(noteLines, [noteFrom, noteTo, depth + 1, track.height], false);
  }
}

function tillLabel(end: string) {
  const [date, half] = end.split(" ");
  const [year, month, day] = date!.split("-");
  return (
    "till " + Number(day) + "." + Number(month) + "." + year!.slice(2) + (half ? " " + half : "")
  );
}

export function monthSheet(calendar: LeaveCalendar, holidays: readonly string[] = []) {
  const { month, dates, bands, scope } = calendar;
  const monthName = new Intl.DateTimeFormat("en", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${month}-01T00:00:00Z`));
  const year = Number(month.slice(0, 4));
  const title = `${monthName} ${year}`;
  const index = Number(month.slice(5)) - 1;
  const [seniorTracks, juniorTracks, paper, referenceScale] = monthlyForm[index]!;
  // The reference's February has 28 days; keep leap day on the same printed page.
  const scale =
    index === 1 && dates.length === 29 ? Math.floor((referenceScale * 28) / 29) : referenceScale;
  const holidaySet = new Set(holidays);
  const shades = dates.map((d) => (holidaySet.has(d) ? 2 : leaveWeekday(d) === "Sun" ? 1 : 0));
  const header = (n: number) =>
    rowXml(n, headerHeight, [
      n === 1 ? textCell("A1", monthName, 1) : numberCell("A2", year, 31),
      emptyCell(`B${n}`, n === 1 ? 1 : 31),
      ...dates.map((d, i) =>
        n === 1
          ? textCell(`${column(i + 3)}1`, leaveWeekday(d), 4 + shades[i]!)
          : numberCell(`${column(i + 3)}2`, Number(d.slice(-2)), 7 + shades[i]!),
      ),
    ]);
  const rows = [header(1), header(2)];
  const rightColumn = 3 + dates.length;
  let hasContinuation = false;
  const merges = ["A1:B1", "A2:B2"];
  const shapes: string[] = [];
  let totalHeight = 2 * headerHeight;
  for (let i = 0; i < bands.length; i += 2) {
    const grade = bands[i]!,
      misc = bands[i + 1]!;
    const tracks = (band: typeof grade, min: number) => {
      const lanes = workbookLanes(band, dates.length);
      return Array.from({ length: Math.max(min, lanes.length) }, (_, idx) =>
        trackFor(lanes[idx] ?? []),
      );
    };
    // Preserve the two hand-writable grade sections even in a quiet month. Like the
    // reference, their heights expand independently; the last two lines are for Misc.
    const mainTracks = tracks(grade, i === 0 ? seniorTracks : juniorTracks),
      miscTracks = tracks(misc, 2);
    const firstRow = rows.length + 1,
      miscRow = firstRow + mainTracks.length;
    const lastRow = miscRow + miscTracks.length - 1;
    merges.push(`A${firstRow}:A${lastRow}`, `B${miscRow}:B${lastRow}`);
    for (const track of [...mainTracks, ...miscTracks]) {
      const r = rows.length + 1;
      const bottom = i === bands.length - 2 && r === lastRow;
      const gradeStart = r === firstRow,
        miscStart = r === miscRow;
      const dayStyle = bottom ? 17 : gradeStart ? (i === 0 ? 13 : 25) : miscStart ? 28 : 10;
      const cells = [
        r === firstRow
          ? textCell(`A${r}`, grade.title, i === 0 ? 2 : 24)
          : emptyCell(`A${r}`, bottom ? 20 : 2),
        r === miscRow
          ? textCell(`B${r}`, misc.title, 3)
          : emptyCell(`B${r}`, bottom ? 21 : gradeStart ? (i === 0 ? 32 : 23) : 22),
        ...shades.map((shade, j) => emptyCell(`${column(j + 3)}${r}`, dayStyle + shade)),
      ];
      // The reference puts its handwritten "till" notes in a normal cell immediately
      // outside the final date. Use only the exportable segment's existing end date.
      const nextMonth = track.labels.find(({ interval }) => interval.continuesTo);
      if (nextMonth) {
        hasContinuation = true;
        cells.push(textCell(column(rightColumn) + r, tillLabel(nextMonth.interval.to), 33));
      }
      rows.push(rowXml(r, track.height, cells));
      drawTrack(track, r, totalHeight, shapes);
      totalHeight += track.height;
    }
  }
  const last = column(hasContinuation ? rightColumn : rightColumn - 1);
  const gutter = hasContinuation
    ? '<col min="' +
      rightColumn +
      '" max="' +
      rightColumn +
      '" width="' +
      continuationWidth +
      '" customWidth="1"/>'
    : "";
  const printArea = `'${title}'!$A$1:$${last}$${rows.length}`;
  const sheet = `<worksheet xmlns="${sheetNs}" xmlns:r="${relNs}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${last}${rows.length}"/><sheetViews><sheetView workbookViewId="0" showGridLines="1" zoomScale="85" zoomScaleNormal="85"><pane xSplit="2" ySplit="2" topLeftCell="C3" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="C3" sqref="C3"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="24"/><cols><col min="1" max="2" width="${labelWidth}" customWidth="1"/><col min="3" max="${dates.length + 2}" width="${dayWidth}" customWidth="1"/>${gutter}</cols><sheetData>${rows.join("")}</sheetData><mergeCells count="${merges.length}">${merges.map((range) => `<mergeCell ref="${range}"/>`).join("")}</mergeCells><printOptions horizontalCentered="1" verticalCentered="1"/><pageMargins left="0" right="0" top="0" bottom="0" header="0.31496063" footer="0.31496063"/><pageSetup paperSize="${paper}" scale="${scale}" orientation="landscape"/>${scope === "annual" ? "<headerFooter><oddFooter>&amp;LAnnual leave only</oddFooter></headerFooter>" : ""}${shapes.length ? '<drawing r:id="rId1"/>' : ""}</worksheet>`;
  const drawing = shapes.length
    ? `<xdr:wsDr xmlns:xdr="${drawingNs}/spreadsheetDrawing" xmlns:a="${drawingNs}/main">${shapes.join("")}</xdr:wsDr>`
    : undefined;
  return { sheet, drawing, title, printArea };
}
