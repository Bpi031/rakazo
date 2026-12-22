import type { WardSourceCell } from "./model";

type SourceBorder = "solid" | "dashed" | "dotted" | "double";
const borderSides = { top: "Top", right: "Right", bottom: "Bottom", left: "Left" } as const;
type BorderEdge = `border${(typeof borderSides)[keyof typeof borderSides]}`;
type BorderFormat = Partial<
  Record<BorderEdge, SourceBorder | null> &
    Record<`${BorderEdge}Color`, string | undefined> &
    Record<`${BorderEdge}Width`, number | undefined>
>;

export type WardXlsxCellFormat = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string | null;
  backgroundColor?: string | null;
  fontSize?: number;
  align?: "general" | "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
} & BorderFormat;

const themeSlots = [
  "lt1",
  "dk1",
  "lt2",
  "dk2",
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
  "hlink",
  "folHlink",
];

const defaultIndexedColors = [
  "000000",
  "FFFFFF",
  "FF0000",
  "00FF00",
  "0000FF",
  "FFFF00",
  "FF00FF",
  "00FFFF",
  "000000",
  "FFFFFF",
  "FF0000",
  "00FF00",
  "0000FF",
  "FFFF00",
  "FF00FF",
  "00FFFF",
  "800000",
  "008000",
  "000080",
  "808000",
  "800080",
  "008080",
  "C0C0C0",
  "808080",
  "9999FF",
  "993366",
  "FFFFCC",
  "CCFFFF",
  "660066",
  "FF8080",
  "0066CC",
  "CCCCFF",
  "000080",
  "FF00FF",
  "FFFF00",
  "00FFFF",
  "800080",
  "800000",
  "008080",
  "0000FF",
  "00CCFF",
  "CCFFFF",
  "CCFFCC",
  "FFFF99",
  "99CCFF",
  "FF99CC",
  "CC99FF",
  "FFCC99",
  "3366FF",
  "33CCCC",
  "99CC00",
  "FFCC00",
  "FF9900",
  "FF6600",
  "666699",
  "969696",
  "003366",
  "339966",
  "003300",
  "333300",
  "993300",
  "993366",
  "333399",
  "333333",
  "000000",
  "FFFFFF",
];

export const wardFormatPickerDefaults = {
  color: `#${defaultIndexedColors[0]}`,
  backgroundColor: `#${defaultIndexedColors[5]}`,
};

function child(parent: Element | undefined, name: string) {
  return parent && Array.from(parent.children).find((node) => node.localName === name);
}

function collection(styles: Document | undefined, name: string) {
  return Array.from(child(styles?.documentElement, name)?.children ?? []);
}

function excelStyleFlag(element: Element | undefined): boolean {
  return !!element && !["0", "false", "none"].includes(element.getAttribute("val") ?? "");
}

function tintedExcelColor(hex: string, tint: number): string {
  // Excel rounds each conversion in its 0–240 HLS color space before converting back to RGB.
  const scale = 240;
  const sector = scale / 6;
  const [red, green, blue] = [0, 2, 4].map((index) =>
    Number.parseInt(hex.slice(index, index + 2), 16),
  );
  const light = Math.max(red!, green!, blue!);
  const dark = Math.min(red!, green!, blue!);
  const difference = light - dark;
  const sum = light + dark;
  const luminance = Math.round((sum * scale) / 510);
  const tinted = Math.round(
    tint < 0 ? luminance * (1 + tint) : luminance + tint * (scale - luminance),
  );
  if (difference === 0) {
    const gray = Math.round((tinted * 255) / scale)
      .toString(16)
      .padStart(2, "0");
    return gray.repeat(3).toUpperCase();
  }
  const saturation = Math.round((difference * scale) / (luminance <= scale / 2 ? sum : 510 - sum));
  const delta = (channel: number) => Math.round(((light - channel) * sector) / difference);
  const hue =
    light === red
      ? delta(blue!) - delta(green!)
      : light === green
        ? 2 * sector + delta(red!) - delta(blue!)
        : 4 * sector + delta(green!) - delta(red!);
  const upper =
    tinted <= scale / 2
      ? Math.round((tinted * (scale + saturation)) / scale)
      : tinted + saturation - Math.round((tinted * saturation) / scale);
  const lower = 2 * tinted - upper;
  function channel(position: number) {
    const phase = (position + scale) % scale;
    const hls =
      phase < sector
        ? lower + Math.round(((upper - lower) * phase) / sector)
        : phase < 3 * sector
          ? upper
          : phase < 4 * sector
            ? lower + Math.round(((upper - lower) * (4 * sector - phase)) / sector)
            : lower;
    return Math.round((hls * 255) / scale)
      .toString(16)
      .padStart(2, "0");
  }
  return [channel(hue + 2 * sector), channel(hue), channel(hue - 2 * sector)]
    .join("")
    .toUpperCase();
}

export function wardColorResolver(styles: Document | undefined, theme: Document | undefined) {
  const scheme = theme?.getElementsByTagNameNS("*", "clrScheme")[0];
  const colors = themeSlots.map((name) => {
    const entry = child(scheme, name)?.firstElementChild;
    return entry?.getAttribute("lastClr") || entry?.getAttribute("val") || undefined;
  });
  const palette = child(child(styles?.documentElement, "colors"), "indexedColors");
  const customColors = Array.from(palette?.children ?? [], (entry) => entry.getAttribute("rgb"));
  const cache = new Map<string, string>();
  return (element: Element | undefined) => {
    if (!element) return undefined;
    const themeIndex = element.getAttribute("theme");
    const indexed = element.getAttribute("indexed");
    const rgb =
      element.getAttribute("rgb") ??
      (themeIndex !== null
        ? (colors[Number(themeIndex)] ??
          (themeIndex === "0" ? "FFFFFF" : themeIndex === "1" ? "000000" : ""))
        : indexed !== null
          ? (customColors[Number(indexed)] ?? defaultIndexedColors[Number(indexed)] ?? "")
          : "");
    if (!/^(?:[a-f0-9]{2})?[a-f0-9]{6}$/i.test(rgb)) return undefined;
    const hex = rgb.slice(-6).toUpperCase();
    const tint = Number(element.getAttribute("tint"));
    if (!Number.isFinite(tint) || tint === 0 || tint < -1 || tint > 1) return `#${hex}`;
    const key = `${hex}:${tint}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const value = `#${tintedExcelColor(hex, tint)}`;
    cache.set(key, value);
    return value;
  };
}

export function readWardFontProperties(
  font: Element | undefined,
  color: ReturnType<typeof wardColorResolver>,
  partial = false,
): Pick<
  WardSourceCell,
  "color" | "bold" | "italic" | "underline" | "strike" | "fontSize" | "fontFamily"
> {
  if (!font) return {};
  const format: ReturnType<typeof readWardFontProperties> = {};
  for (const [tag, property] of fontFlags) {
    const value = child(font, tag);
    if (value || !partial) format[property] = excelStyleFlag(value);
  }
  const foreground = color(child(font, "color"));
  if (foreground !== undefined) format.color = foreground;
  const fontSize = Number(child(font, "sz")?.getAttribute("val"));
  if (fontSize > 0) format.fontSize = fontSize * (4 / 3);
  const name = child(font, "name")?.getAttribute("val");
  if (name) format.fontFamily = name;
  return format;
}

const fontFlags = [
  ["b", "bold"],
  ["i", "italic"],
  ["u", "underline"],
  ["strike", "strike"],
] as const;

function inheritedWardStyle(
  styles: Document | undefined,
  format: Element,
  component: string,
  apply: string,
) {
  const base = child(styles?.documentElement, "cellStyleXfs");
  const parent = base?.children[Number(format.getAttribute("xfId") ?? "0")];
  const own = format.getAttribute(component);
  return (
    (format.getAttribute(apply) === "0" || own === null ? parent?.getAttribute(component) : own) ??
    own ??
    "0"
  );
}

export function readWardWorkbookStyles(styles: Document | undefined, theme: Document | undefined) {
  const color = wardColorResolver(styles, theme);
  const fonts = collection(styles, "fonts");
  const fills = collection(styles, "fills");
  const borders = collection(styles, "borders");
  const styleXfs = collection(styles, "cellStyleXfs");
  const numberFormats = new Map(
    collection(styles, "numFmts").map((format) => [
      format.getAttribute("numFmtId"),
      (format.getAttribute("formatCode") ?? "").replace(/"[^"]*"|\\.|\[[^\]]*\]|[_*]./g, ""),
    ]),
  );
  return collection(styles, "cellXfs").map((format): WardSourceCell => {
    const font = fonts[Number(inheritedWardStyle(styles, format, "fontId", "applyFont"))];
    const fill = fills[Number(inheritedWardStyle(styles, format, "fillId", "applyFill"))];
    const border = borders[Number(inheritedWardStyle(styles, format, "borderId", "applyBorder"))];
    const pattern = child(fill, "patternFill");
    const parent = styleXfs[Number(format.getAttribute("xfId") ?? "0")];
    const own = child(format, "alignment");
    const alignment =
      format.getAttribute("applyAlignment") === "0"
        ? child(parent, "alignment")
        : (own ?? child(parent, "alignment"));
    const horizontal = alignment?.getAttribute("horizontal");
    const vertical = alignment?.getAttribute("vertical");
    const numberFormat = inheritedWardStyle(styles, format, "numFmtId", "applyNumberFormat");
    const builtIn = Number(numberFormat);
    const dateNumberFormat =
      (14 <= builtIn && builtIn <= 17) ||
      builtIn === 22 ||
      (27 <= builtIn && builtIn <= 36) ||
      (50 <= builtIn && builtIn <= 58) ||
      /[dy]/i.test(numberFormats.get(numberFormat) ?? "");
    const timeNumberFormat =
      (18 <= builtIn && builtIn <= 22) ||
      (45 <= builtIn && builtIn <= 47) ||
      /[hs]/i.test((numberFormats.get(numberFormat) ?? "").replace(/"[^"]*"|\\./g, ""));
    const formatting: WardSourceCell = {
      ...readWardFontProperties(font, color),
      backgroundColor:
        pattern?.getAttribute("patternType") === "solid"
          ? color(child(pattern, "fgColor"))
          : undefined,
      align:
        horizontal === "center" || horizontal === "right" || horizontal === "left"
          ? horizontal
          : undefined,
      wrapText: /^(1|true)$/.test(alignment?.getAttribute("wrapText") ?? ""),
      shrinkToFit: /^(1|true)$/.test(alignment?.getAttribute("shrinkToFit") ?? ""),
      dateNumberFormat,
      timeNumberFormat,
      verticalAlign:
        vertical === "center"
          ? "middle"
          : vertical === "top" || vertical === "bottom"
            ? vertical
            : undefined,
    };
    for (const [side, label] of Object.entries(borderSides)) {
      const edge = child(border, side);
      const kind = edge?.getAttribute("style");
      if (!kind || kind === "none") continue;
      const key = `border${label}` as const;
      formatting[key] =
        kind === "double"
          ? "double"
          : kind === "dotted"
            ? "dotted"
            : /dash/i.test(kind)
              ? "dashed"
              : "solid";
      formatting[`${key}Color`] = color(child(edge, "color"));
      formatting[`${key}Width`] =
        kind === "double" || kind === "thick" ? 3 : /^medium/i.test(kind) ? 2 : 1;
    }
    return formatting;
  });
}

export function portableWardCellFormat(cell: WardSourceCell | undefined): WardXlsxCellFormat {
  const style = cell?.nativeFormat ? { ...cell, ...cell.nativeFormat } : cell;
  const format: WardXlsxCellFormat = {
    bold: style?.bold ?? false,
    italic: style?.italic ?? false,
    underline: style?.underline ?? false,
    strike: style?.strike ?? false,
    color: style?.color ?? null,
    backgroundColor: style?.backgroundColor ?? null,
    fontSize: style?.fontSize,
    align: style?.align ?? "general",
    verticalAlign: style?.verticalAlign ?? "bottom",
  };
  for (const label of Object.values(borderSides)) {
    const key = `border${label}` as const;
    format[key] = style?.[key] ?? null;
    format[`${key}Width`] = style?.[`${key}Width`];
    format[`${key}Color`] = style?.[`${key}Color`];
  }
  return format;
}

export function createDefaultWardStyles() {
  return new DOMParser().parseFromString(
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      "</styleSheet>",
    "application/xml",
  );
}

export function createWardXlsxStyles(styles: Document) {
  const namespace = styles.documentElement.namespaceURI;
  const cache = new Map<string, string>();
  const serializer = new XMLSerializer();
  let updated = false;

  function element(name: string) {
    return styles.createElementNS(namespace, name);
  }

  function child(parent: Element | undefined, name: string) {
    return (
      parent &&
      Array.from(parent.children).find(
        (node) => node.namespaceURI === namespace && node.localName === name,
      )
    );
  }

  function collection(name: string) {
    const result = child(styles.documentElement, name);
    if (!result) throw new Error(`Excel formatting is missing ${name}.`);
    return result;
  }

  function indexed(collection: Element, id: string) {
    const node = /^\d+$/.test(id || "0") ? collection.children[Number(id) || 0] : undefined;
    if (!node) throw new Error("The selected cell has an invalid Excel format.");
    return node;
  }

  function append(collection: Element, node: Element) {
    const signature = serializer.serializeToString(node);
    const existingIndex = Array.from(collection.children).findIndex(
      (candidate) => serializer.serializeToString(candidate) === signature,
    );
    if (existingIndex !== -1) return String(existingIndex);
    const id = collection.children.length;
    collection.append(node);
    collection.setAttribute("count", String(id + 1));
    updated = true;
    return String(id);
  }

  function color(rgb: string | null | undefined) {
    if (rgb == null) return rgb;
    if (!/^#[A-F\d]{6}$/i.test(rgb)) throw new Error("Choose a valid Excel cell color.");
    return `FF${rgb.slice(1).toUpperCase()}`;
  }

  function points(pixels: number | undefined) {
    if (pixels === undefined) return;
    const size = Math.round(pixels * 750) / 1000;
    if (!Number.isFinite(size) || size < 1 || size > 409)
      throw new Error("Choose a valid Excel font size.");
    return size;
  }

  function setFontProperty(font: Element, property: string, attribute?: string, value?: string) {
    const previous = child(font, property);
    const next = element(property);
    if (attribute && value !== undefined) next.setAttribute(attribute, value);
    if (previous) previous.replaceWith(next);
    else font.append(next);
  }

  function styleId(baseId: string, change: WardXlsxCellFormat): string {
    const { align, verticalAlign, bold, italic, underline, strike } = change;
    const rgb = color(change.color);
    const background = color(change.backgroundColor);
    const size = points(change.fontSize);
    if (align !== undefined && !["general", "left", "center", "right"].includes(align))
      throw new Error("Choose a valid Excel cell alignment.");
    if (verticalAlign !== undefined && !["top", "middle", "bottom"].includes(verticalAlign))
      throw new Error("Choose a valid Excel cell alignment.");
    const nextVertical = verticalAlign === "middle" ? "center" : verticalAlign;
    const edges = Object.entries(borderSides).flatMap(([side, label]) => {
      const key = `border${label}` as const;
      const stroke = change[key];
      if (stroke === undefined) return [];
      const width = change[`${key}Width`] ?? 1;
      const kind =
        stroke === null
          ? null
          : stroke === "double" || stroke === "dotted"
            ? stroke
            : stroke === "dashed"
              ? width >= 2
                ? "mediumDashed"
                : "dashed"
              : width >= 3
                ? "thick"
                : width >= 2
                  ? "medium"
                  : "thin";
      return [{ side, kind, rgb: color(change[`${key}Color`]) }];
    });
    const editsFont =
      fontFlags.some(([, property]) => change[property] !== undefined) ||
      rgb !== undefined ||
      size !== undefined;
    if (
      !editsFont &&
      background === undefined &&
      align === undefined &&
      nextVertical === undefined &&
      !edges.length
    )
      return baseId;

    const key = JSON.stringify({
      baseId,
      bold,
      italic,
      underline,
      strike,
      rgb,
      background,
      size,
      align,
      nextVertical,
      edges,
    });
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const formats = collection("cellXfs");
    const original = indexed(formats, baseId);
    const format = original.cloneNode(true) as Element;
    const fonts = editsFont ? collection("fonts") : undefined;
    const fills = background !== undefined ? collection("fills") : undefined;
    const fontId = inheritedWardStyle(styles, original, "fontId", "applyFont");
    const fillId = inheritedWardStyle(styles, original, "fillId", "applyFill");
    const currentFont = fonts && indexed(fonts, fontId);
    const currentFill = fills && indexed(fills, fillId);
    let result = baseId;
    let didChange = false;
    if (fonts && currentFont) {
      const changedFlags = fontFlags.filter(([tag, property]) => {
        const next = change[property];
        return next !== undefined && next !== excelStyleFlag(child(currentFont, tag));
      });
      const currentColor = child(currentFont, "color");
      const colorChanged =
        rgb !== undefined &&
        (rgb === null
          ? currentColor && !["1", "true"].includes(currentColor.getAttribute("auto") ?? "")
          : currentColor?.getAttribute("rgb")?.toUpperCase() !== rgb);
      const sizeChanged =
        size !== undefined && Number(child(currentFont, "sz")?.getAttribute("val")) !== size;
      if (changedFlags.length || colorChanged || sizeChanged) {
        const font = currentFont.cloneNode(true) as Element;
        for (const [tag, property] of changedFlags) {
          if (change[property]) setFontProperty(font, tag);
          else child(font, tag)?.remove();
        }
        if (colorChanged) {
          if (rgb === null) setFontProperty(font, "color", "auto", "1");
          else setFontProperty(font, "color", "rgb", rgb);
        }
        if (sizeChanged) setFontProperty(font, "sz", "val", String(size));
        format.setAttribute("fontId", append(fonts, font));
        format.setAttribute("applyFont", "1");
        didChange = true;
      }
    }
    if (fills && currentFill && background !== undefined) {
      const pattern = child(currentFill, "patternFill");
      const kind = pattern?.getAttribute("patternType");
      if (
        background === null
          ? kind !== "none"
          : kind !== "solid" ||
            child(pattern, "fgColor")?.getAttribute("rgb")?.toUpperCase() !== background
      ) {
        const fill = element("fill");
        const next = element("patternFill");
        next.setAttribute("patternType", background === null ? "none" : "solid");
        if (background !== null) {
          const foreground = element("fgColor");
          foreground.setAttribute("rgb", background);
          const back = element("bgColor");
          back.setAttribute("indexed", "64");
          next.append(foreground, back);
        }
        fill.append(next);
        format.setAttribute("fillId", append(fills, fill));
        format.setAttribute("applyFill", "1");
        didChange = true;
      }
    }
    if (edges.length) {
      const borders = collection("borders");
      const currentBorder = indexed(
        borders,
        inheritedWardStyle(styles, original, "borderId", "applyBorder"),
      );
      const border = currentBorder.cloneNode(true) as Element;
      let changed = false;
      for (const { side, kind, rgb } of edges) {
        const previous = child(border, side);
        const oldKind = previous?.getAttribute("style") ?? null;
        const oldColor = child(previous, "color");
        if (
          oldKind === kind &&
          (kind === null ||
            ((oldColor?.getAttribute("rgb")?.toUpperCase() ?? undefined) === rgb &&
              (!oldColor || rgb)))
        )
          continue;
        const next = element(side);
        if (kind) next.setAttribute("style", kind);
        if (kind && rgb) {
          const foreground = element("color");
          foreground.setAttribute("rgb", rgb);
          next.append(foreground);
        }
        if (previous) previous.replaceWith(next);
        else {
          const order = ["left", "right", "top", "bottom", "diagonal", "vertical", "horizontal"];
          const position = order.indexOf(side);
          const following = Array.from(border.children).find(
            (node) => order.indexOf(node.localName) > position,
          );
          border.insertBefore(next, following ?? null);
        }
        changed = true;
      }
      if (changed) {
        format.setAttribute("borderId", append(borders, border));
        format.setAttribute("applyBorder", "1");
        didChange = true;
      }
    }
    if (align !== undefined || nextVertical !== undefined) {
      const own = child(format, "alignment");
      const styleXfs = child(styles.documentElement, "cellStyleXfs");
      const base = child(
        styleXfs?.children[Number(original.getAttribute("xfId") ?? "0")],
        "alignment",
      );
      const inherited = original.getAttribute("applyAlignment") === "0" ? base : (own ?? base);
      const horizontalChanged =
        align !== undefined && (inherited?.getAttribute("horizontal") ?? "general") !== align;
      const verticalChanged =
        nextVertical !== undefined &&
        (inherited?.getAttribute("vertical") ?? "bottom") !== nextVertical;
      if (horizontalChanged || verticalChanged) {
        const alignment = inherited ? (inherited.cloneNode(true) as Element) : element("alignment");
        if (align !== undefined) alignment.setAttribute("horizontal", align);
        if (nextVertical !== undefined) alignment.setAttribute("vertical", nextVertical);
        if (own) own.replaceWith(alignment);
        else
          format.insertBefore(
            alignment,
            child(format, "protection") ?? child(format, "extLst") ?? null,
          );
        format.setAttribute("applyAlignment", "1");
        didChange = true;
      }
    }
    if (didChange) result = append(formats, format);
    cache.set(key, result);
    return result;
  }

  return { styleId, changed: () => updated };
}
