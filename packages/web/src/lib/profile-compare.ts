// Lazy-loaded inline comparison renderer for ProfileCompare.astro. Keeping @ymmv/shared's diff
// (and its tools catalog) + pairCells in this dynamically imported chunk keeps initial JS on
// profile pages tiny and eliminates it completely on the landing page.
import { diff, type Profile } from "@ymmv/shared";
import { pairCells } from "./diff-cells.ts";

function cell(c: ReturnType<typeof pairCells>[number], cls?: string): HTMLTableCellElement {
  const td = document.createElement("td");
  if (cls) td.className = cls;
  if (!c) {
    td.textContent = "—";
    td.classList.add("stack-missing");
    return td;
  }
  const span = document.createElement("span");
  if (c.title) span.title = c.title;
  c.segments.forEach((part, i) => {
    if (i > 0) span.appendChild(document.createElement("wbr"));
    span.appendChild(document.createTextNode(part));
  });
  td.appendChild(span);
  return td;
}

function arrow(): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({
    class: "arrow",
    width: "13",
    height: "13",
    viewBox: "0 0 18 18",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.7",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  })) {
    svg.setAttribute(k, v);
  }
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", "M2.5 9h12M10 4.5 14.5 9 10 13.5");
  svg.appendChild(path);
  return svg;
}

export interface CompareEls {
  table: HTMLElement;
  body: HTMLElement;
  youHead: HTMLElement;
  status: HTMLElement;
  clear: HTMLButtonElement;
  say: (text: string, kind: "ok" | "error" | "miss" | "fail" | "") => void;
}

export function renderComparison(mine: Profile, theirsProfile: Profile, els: CompareEls): void {
  const result = diff(mine, theirsProfile);
  const rows = result.rows.filter((r) => r.theirs !== null || r.mine !== null);
  els.body.replaceChildren(
    ...rows.map((r) => {
      const [t, m] = pairCells(r.theirs, r.mine, r.status !== "same");
      const tr = document.createElement("tr");
      tr.className = r.status === "changed" ? "d" : r.status === "same" ? "s" : "o";
      const th = document.createElement("th");
      th.scope = "row";
      const dot = document.createElement("span");
      dot.className = "stack-dot";
      dot.setAttribute("aria-hidden", "true");
      const sr = document.createElement("span");
      sr.className = "sr-only";
      sr.textContent =
        r.status === "changed"
          ? "differs: "
          : r.status === "same"
            ? "same: "
            : `only ${r.status === "only_theirs" ? theirsProfile.handle : mine.handle}: `;
      th.appendChild(dot);
      th.appendChild(sr);
      th.appendChild(document.createTextNode(r.label));
      tr.appendChild(th);
      tr.appendChild(cell(t));
      tr.appendChild(cell(m, "stack-you"));
      return tr;
    }),
  );
  els.youHead.textContent = mine.handle;
  els.youHead.title = mine.handle;
  els.youHead.hidden = false;
  els.table.classList.add("is-compared");
  const parts = [`${result.differ} differ`, `${result.shared} shared`];
  if (result.onlyTheirs) parts.push(`${result.onlyTheirs} only ${theirsProfile.handle}`);
  if (result.onlyMine) parts.push(`${result.onlyMine} only ${mine.handle}`);
  els.status.replaceChildren(
    ...parts.map((p) => {
      const s = document.createElement("span");
      const [n, ...rest] = p.split(" ");
      const b = document.createElement("b");
      b.textContent = n ?? "";
      s.appendChild(b);
      s.appendChild(document.createTextNode(` ${rest.join(" ")}`));
      return s;
    }),
  );
  const link = document.createElement("a");
  link.href = `/${encodeURIComponent(theirsProfile.handle)}/vs/${encodeURIComponent(mine.handle)}`;
  link.appendChild(document.createTextNode("Open the full diff"));
  link.appendChild(arrow());
  els.status.appendChild(link);
  els.status.hidden = false;
  els.clear.hidden = false;
  els.say(`Compared with ${mine.handle}: ${parts.join(", ")}.`, "ok");
}
