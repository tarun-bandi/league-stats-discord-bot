import { encodeIndexedPng } from "./lp-chart.js";
import { scorecardFont } from "./scorecard-font.js";

const W = 1000, left = 44, right = W - left;
const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York",
});
const faceCache = new Map();
const face = (bold, size) => {
  const key = `${bold ? "bold" : "regular"}${size}`;
  if (!faceCache.has(key)) {
    const { glyphs, masks } = scorecardFont[key];
    faceCache.set(key, { glyphs, bytes: Uint8Array.from(atob(masks), (c) => c.charCodeAt(0)) });
  }
  return faceCache.get(key);
};
const toRgb = (value) => [value >> 16, (value >> 8) & 255, value & 255];

function makeCanvas(height) {
  const pixels = new Uint8Array(W * height), palette = [], colors = new Map(), blends = new Map();
  const color = (value) => {
    if (!colors.has(value)) {
      colors.set(value, palette.length / 3);
      palette.push(...toRgb(value));
    }
    return colors.get(value);
  };
  function blend(background, ink, coverage) {
    const key = (background << 10) + (ink << 2) + coverage;
    if (!blends.has(key)) {
      let hex = 0;
      for (let c = 0; c < 3; c++) hex = (hex << 8) + Math.round((palette[background * 3 + c] * (3 - coverage) + palette[ink * 3 + c] * coverage) / 3);
      blends.set(key, color(hex));
    }
    return blends.get(key);
  }
  const fillRows = (x, y, w, h, index) => {
    if (w <= 0) return;
    for (let row = y; row < y + h; row++) pixels.fill(index, W * row + x, W * row + x + w);
  };
  const rect = (x, y, w, h, shade, radius = 0) => {
    const ink = color(shade);
    if (!radius) return fillRows(x, y, w, h, ink);
    fillRows(x, y + radius, w, h - 2 * radius, ink);
    for (let dy = 0; dy < radius; dy++) {
      const indent = Math.round(radius - Math.sqrt(radius * radius - (radius - dy - 0.5) ** 2));
      fillRows(x + indent, y + dy, w - 2 * indent, 1, ink);
      fillRows(x + indent, y + h - 1 - dy, w - 2 * indent, 1, ink);
    }
  };
  function text(value, x, y, size, shade, { bold = false, align = "left", max = right - left, fallback = "See standings" } = {}) {
    const { glyphs, bytes } = face(bold, size);
    let chars = Array.from(String(value).replace(/[\r\n\t]/g, " ").normalize("NFC"));
    if (!chars.every((char) => Object.hasOwn(glyphs, char))) chars = Array.from(fallback);
    const ink = color(shade);
    const width = (list) => list.reduce((n, c) => n + glyphs[c][5], 0) / 64;
    if (width(chars) > max) {
      while (chars.length && width(chars) + glyphs["…"][5] / 64 > max) chars.pop();
      chars.push("…");
    }
    let pen = x - width(chars) * (align === "center" ? 0.5 : align === "right" ? 1 : 0);
    for (const char of chars) {
      const [offset, bx, by, bw, bh, advance] = glyphs[char];
      const startX = Math.round(pen + bx), startY = y + by;
      for (let row = 0; row < bh; row++) {
        const py = startY + row;
        if (py < 0 || py >= height) continue;
        for (let col = 0; col < bw; col++) {
          const px = startX + col;
          if (px < 0 || px >= W) continue;
          const at = row * bw + col;
          const coverage = (bytes[offset + (at >> 2)] >> ((at & 3) * 2)) & 3;
          const i = py * W + px;
          if (coverage) pixels[i] = coverage === 3 ? ink : blend(pixels[i], ink, coverage);
        }
      }
      pen += advance / 64;
    }
  }
  return { rect, text, png: () => encodeIndexedPng(pixels, W, height, palette) };
}

export async function renderScorecard(model) {
  const ranked = model.ranked.slice(0, 10), excluded = model.excluded.slice(0, 6);
  const extra = model.ranked.length - ranked.length + model.excluded.length - excluded.length;
  const rowsHeight = ranked.length ? ranked.length * 132 : 64;
  const start = model.warning ? 229 : 196;
  const below = excluded.length ? 46 + Math.ceil(excluded.length / 2) * 57 : 0;
  const footerY = start + rowsHeight + below + (extra ? 34 : 0) + 12;
  const height = footerY + 62;
  const { rect, text, png } = makeCanvas(height);
  const cream = 0xf8f5e9, dim = 0xb5c1d8, gold = 0xf9d18a, blue = 0x97c8fa, rule = 0x344159;
  const bold = { bold: true };
  // Exactly one background fill and one header tone keep the indexed palette
  // small and rendering cheap on the same Worker as the Discord response.
  rect(0, 0, W, height, 0x101620);
  rect(0, 0, W, 172, 0x161f2f);
  rect(0, 0, W, 3, 0xc89f61);
  rect(left, 34, 43, 43, 0x342b2a, 10);
  text("LS", left + 21, 63, 18, gold, { ...bold, align: "center" });
  text("LEAGUESTATS", left + 58, 52, 16, gold, bold);
  text("League of Legends", left + 58, 74, 17, dim);
  text(`${model.metricLabel} leaderboard`, left, 124, 47, cream, bold);
  text(`Last ${model.days} ${model.days === 1 ? "day" : "days"} · ${model.modeLabel} · NA`, left, 155, 21, dim, { max: 635, fallback: `Last ${model.days} days · NA` });
  text(dateFormat.format(new Date(model.endTime * 1000)), right, 155, 18, dim, { align: "right" });
  if (model.warning) text(model.warning, left, 203, 18, gold, { ...bold, max: right - left });

  if (!ranked.length) text("No entries qualify for this metric", left, start + 26, 23, cream, bold);
  for (const [i, row] of ranked.entries()) {
    const y = start + i * 132, first = row.position === 1, stem = first ? gold : blue;
    const height = 117;
    rect(left, y, right - left, height, first ? 0x6e583e : rule, 16);
    rect(left + 1, y + 1, right - left - 2, height - 2, first ? 0x242936 : 0x192233, 15);
    rect(left + 18, y + 21, 61, 61, first ? 0x3a3029 : 0x20314c, 14);
    text(String(row.position).padStart(2, "0"), left + 48, y + 62, 29, stem, { ...bold, align: "center" });
    text(row.name, left + 99, y + 50, 34, cream, { ...bold, max: 520, fallback: `Player #${row.position}` });
    text(row.detail, left + 100, y + 78, 19, dim, { max: 515, fallback: "See account breakdown" });
    text(row.metric, right - 22, y + 50, 37, stem, { ...bold, align: "right", max: 250 });
    text(row.record, right - 22, y + 78, 18, dim, { align: "right", max: 260 });
    if (model.metric === "winRate") {
      const width = right - left - 40, fill = Math.round(width * Math.min(100, Math.max(0, row.value)) / 100);
      rect(left + 20, y + 96, width, 6, 0x37445a, 3);
      if (fill > 0) rect(left + 20, y + 96, fill, 6, 0x8ebdef, Math.min(3, Math.floor(fill / 2)));
    }
  }

  if (excluded.length) {
    const y = start + rowsHeight;
    text("NOT QUALIFIED", left, y + 22, 15, dim, bold);
    rect(left, y + 34, right - left, 1, rule);
    for (const [i, row] of excluded.entries()) {
      const x = left + (i % 2) * 471, baseline = y + 71 + Math.floor(i / 2) * 57;
      text(row.name, x, baseline, 23, cream, { ...bold, max: 248, fallback: "See standings" });
      text(row.status, x + 437, baseline, 17, dim, { align: "right", max: 176 });
      text(row.detail, x, baseline + 22, 16, dim, { max: 420, fallback: "See account breakdown" });
    }
  }
  if (extra) text(`+${extra} more in Account breakdown`, left, footerY - 10, 17, dim);
  rect(left, footerY, right - left, 1, rule);
  text("Riot sample: up to 30 games per account", left, footerY + 32, 17, dim);
  text("Linked accounts rank together", right, footerY + 32, 17, dim, { align: "right" });
  return png();
}
