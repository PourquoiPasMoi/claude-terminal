/**
 * The little pixel Claude shown while a session is working: it walks
 * (legs take turns), bobs, and blinks now and then. Pure SVG + CSS.
 */

// "#" body, "a"/"b" the two pairs of legs, "e" an eye (left empty).
const ART = [
  ".#########.",
  ".##e###e##.",
  "###########",
  ".#########.",
  ".a.b...a.b.",
];

const NS = "http://www.w3.org/2000/svg";

export function mascot(className = ""): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${ART[0].length} ${ART.length + 1}`);
  svg.setAttribute("class", `mascot ${className}`.trim());
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("shape-rendering", "crispEdges");

  const body = document.createElementNS(NS, "g");
  body.setAttribute("class", "mascot-body");
  const rect = (x: number, y: number, cls: string, parent: Element) => {
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", String(x));
    r.setAttribute("y", String(y));
    r.setAttribute("width", "1");
    r.setAttribute("height", "1");
    if (cls) r.setAttribute("class", cls);
    parent.append(r);
  };

  ART.forEach((row, y) => {
    [...row].forEach((c, x) => {
      if (c === "#") rect(x, y, "", body);
      else if (c === "e") rect(x, y, "mascot-lid", body);
      else if (c === "a" || c === "b") rect(x, y, `mascot-leg ${c}`, svg);
    });
  });
  svg.prepend(body);
  return svg;
}
