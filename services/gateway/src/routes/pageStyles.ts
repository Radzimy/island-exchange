/**
 * Styles shared by the NPR page and the agency pages. The cards fill a laptop
 * window, only the .scroll area inside each card scrolls (up and down), and tables
 * always fit their card. Each page sets its own grid rows and column widths.
 */
export const pageStyles = `* { box-sizing: border-box; }
body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 14px 18px; height: 100vh; display: flex; flex-direction: column; gap: 10px; background: #f8fafc; color: #0f172a; }
header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 14px; }
h1 { margin: 0; font-size: 20px; }
.sub { color: #475569; font-size: 13px; }
.grid { flex: 1; min-height: 512px; display: grid; gap: 12px; }
.card { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px; }
.card h2 { margin: 0 0 8px; font-size: 15px; }
.scroll { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; }
input, select { width: 100%; height: 25px; min-width: 0; font: inherit; font-size: 12px; padding: 4px 5px; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; color: inherit; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 11.5px; }
th, td { text-align: left; padding: 5px 4px; border-bottom: 1px solid #f1f5f9; overflow-wrap: anywhere; }
th { position: sticky; top: -1px; z-index: 1; padding-top: 6px; background: #fff; }
button { background: #0f172a; color: #fff; border: 0; border-radius: 6px; padding: 5px 8px; cursor: pointer; font-size: 11.5px; }
td button { padding: 5px; }
button.secondary { background: #475569; }
button:disabled { opacity: 0.45; cursor: not-allowed; }
#banner { padding: 8px 12px; border-radius: 8px; background: #e0f2fe; color: #0369a1; font-size: 13px; }
/* Smaller laptops: slightly smaller text, so words stay whole. */
@media (max-width: 1399px) { table, button { font-size: 10.5px; } }`;

/** Column widths in percent for the table inside (or with) the given id; the last column takes what is left. */
export function columnWidths(id: string, widths: number[]): string {
  return widths.map((width, i) => `#${id} th:nth-child(${i + 1}) { width: ${width}%; }`).join(" ");
}
