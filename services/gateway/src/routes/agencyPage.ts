import { dateFieldsScript } from "./dateFields.js";
import { pageStyles } from "./pageStyles.js";

// Shared by the agency pages (Civil Registry, Immigration, Islander Status, NID, NIB, NHIP): layout, helpers, and
// approving or rejecting an application, including possible-duplicate review.
// Values from the database are only ever inserted with textContent.

/**
 * The page's script runs after the helpers, must define load(), and can use
 * api(path, body), act(fn), table(), button(), openApprove() and reject().
 * The body is the page's cards: four of equal size ("quarters"), or a form above
 * a list that fills the rest of the window ("stacked").
 */
export function agencyPage(page: {
  title: string;
  flow: string;
  apiBase: string;
  layout: "quarters" | "stacked";
  /** Column widths for the page's tables, from columnWidths(). */
  styles: string;
  body: string;
  /** Shown above the cards, such as what is waiting for a decision. */
  notice?: string;
  /** Pop-ups that must sit outside the cards, such as one that is printed. */
  dialogs?: string;
  script: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${page.title} — Island Exchange</title>
<style>
${pageStyles}
.quarters { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: repeat(2, minmax(0, 1fr)); }
.stacked { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
.tools { margin: 0 0 8px; }
form { display: grid; grid-template-columns: repeat(auto-fill, minmax(128px, 1fr)); gap: 6px 8px; align-items: end; }
.stacked form, dialog form { grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; }
form button { padding: 6px 8px; }
label { display: grid; gap: 2px; font-size: 11px; color: #475569; }
.wide { grid-column: span 2; }
td { white-space: pre-line; }
td button { margin: 1px 4px 1px 0; }
#banner.error { background: #fee2e2; color: #991b1b; }
dialog { border: 1px solid #cbd5e1; border-radius: 10px; padding: 20px; width: min(680px, 90vw); }
dialog h2 { margin: 0 0 12px; font-size: 16px; }
dialog input[type=checkbox] { width: auto; height: auto; }
.full { grid-column: 1 / -1; }
.full button { margin-right: 6px; }
.warn { color: #991b1b; font-size: 13px; }
[hidden] { display: none !important; }
nav a { margin-right: 12px; font-size: 13px; }
${page.styles}
/* Narrower than a laptop: one card per row, and the page itself scrolls. */
@media (max-width: 1099px) { .grid { flex: none; grid-template-columns: minmax(0, 1fr); } .quarters { grid-template-rows: none; grid-auto-rows: 340px; } .stacked { grid-template-rows: auto 400px; } }
</style>
</head>
<body>
<nav><a href="/npr">NPR</a><a href="/civil-registry">Civil Registry</a><a href="/immigration">Immigration</a><a href="/islander-status">Islander Status</a><a href="/nid">NID</a><a href="/nib">NIB</a><a href="/nhip">NHIP</a><a href="/portal">Public portal</a></nav>
<header>
  <h1>${page.title}</h1>
  <div class="sub">${page.flow}</div>
</header>
<div id="banner" role="status" hidden></div>
${page.notice ?? ""}

<main class="grid ${page.layout}">
${page.body}
</main>
${page.dialogs ?? ""}

<dialog id="approve-dialog">
  <h2 id="approve-title"></h2>
  <form id="approve-form">
    <label>Officer ID<input name="officerId" required /></label>
    <label class="new-only">ABIS search reference<input name="abisSearchRef" placeholder="Required from age 12" /></label>
    <label class="new-only">Existing UIN (if matched)<input name="matchedUin" /></label>
    <label id="relationship-proof">Marriage or birth certificate no.<input name="relationshipCertificateNo" placeholder="Proves the relationship" /></label>
    <div id="candidates" class="full" hidden></div>
    <p id="approve-error" class="warn full" hidden></p>
    <div class="full"><button>Approve</button><button type="button" class="secondary" data-close>Cancel</button></div>
  </form>
</dialog>

<script>
const API = "${page.apiBase}";
const $ = (id) => document.getElementById(id);

function banner(message, isError) {
  $("banner").textContent = message;
  $("banner").className = isError ? "error" : "";
  $("banner").hidden = false;
}
async function api(path, body) {
  const res = await fetch(path.startsWith("/") ? path : API + path, body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.code === "FST_ERR_VALIDATION" ? data.message : data.error), data.candidates ? { candidates: data.candidates } : {});
  return data;
}
${dateFieldsScript}
// Blank fields are left out of the request, and dates are sent as YYYY-MM-DD.
const values = (form) => Object.fromEntries([...new FormData(form)]
  .filter(([, v]) => String(v).trim() !== "")
  .map(([name, v]) => { const field = form.elements[name]; return [name, field.dataset?.date === undefined ? v : isoDate(field)]; }));

// Lets long codes such as PERMIT_GRANTED wrap after an underscore instead of inside a word.
const codeParts = (text) => (text.match(/[^_]*_|[^_]+/g) ?? []).flatMap((part, i) => i ? [document.createElement("wbr"), part] : [part]);
// Puts each part on its own line in one cell, leaving out empty ones.
const lines = (...parts) => parts.filter(Boolean).join("\\n") || "-";
function table(id, headings, rows) {
  const row = (tag, cells) => {
    const tr = document.createElement("tr");
    for (const cell of cells) {
      const el = document.createElement(tag);
      el.append(...(Array.isArray(cell) ? cell : codeParts(String(cell ?? "-"))));
      tr.append(el);
    }
    return tr;
  };
  $(id).replaceChildren(row("th", headings), ...rows.map((cells) => row("td", cells)));
}
function button(label, onClick, secondary) {
  const b = document.createElement("button");
  b.textContent = label;
  if (secondary) b.className = "secondary";
  b.onclick = onClick;
  return b;
}
async function act(fn) {
  try { banner(await fn()); } catch (e) { banner(e.message, true); }
  await load();
}
const nameOf = (r) => [r.first_name, r.middle_name, r.surname].filter(Boolean).join(" ");

let current;
function openApprove(a) {
  current = a;
  $("approve-title").textContent = "Approve " + a.application_no + " — " + nameOf(a);
  $("approve-form").reset();
  // A renewal or family grant already has its UIN, so it needs no identity check.
  document.querySelectorAll(".new-only").forEach((el) => { el.hidden = a.application_type === "RENEWAL" || a.qualifying_route === "GRANT"; });
  // Only an endorsee who is the sponsor's spouse or child has a relationship to prove.
  $("relationship-proof").hidden = a.sponsor_relationship !== "SPOUSE" && a.sponsor_relationship !== "CHILD";
  $("candidates").hidden = true; $("approve-error").hidden = true;
  $("approve-dialog").showModal();
}
function showCandidates(list, target = "candidates") {
  const items = list.map((c) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox"; box.name = "cleared"; box.value = c.uin;
    const line = document.createElement("span");
    line.append(box, " " + c.uin + ", " + c.full_name + ", born " + c.date_of_birth + ", " + c.life_status + ": a different person");
    label.append(line);
    return label;
  });
  $(target).replaceChildren(...items);
  $(target).hidden = false;
}
$("approve-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const body = values(ev.target);
  delete body.cleared;
  body.notDuplicateOf = new FormData(ev.target).getAll("cleared");
  try {
    const out = await api("applications/" + encodeURIComponent(current.application_no) + "/approve", body);
    $("approve-dialog").close();
    banner("Issued " + (out.permitNo || out.cardNo) + " to " + out.uin);
    await load();
  } catch (e) {
    $("approve-error").textContent = e.candidates
      ? "This person may already be registered. Enter the existing UIN above, or tick each one you have confirmed is a different person."
      : e.message;
    $("approve-error").hidden = false;
    if (e.candidates) showCandidates(e.candidates);
  }
};
function reject(a) {
  const officerId = prompt("Reject " + a.application_no + "? Enter your officer ID:");
  if (officerId) act(async () => { await api("applications/" + encodeURIComponent(a.application_no) + "/reject", { officerId }); return "Rejected " + a.application_no; });
}
${page.script}
document.querySelectorAll("[data-close]").forEach((b) => { b.onclick = () => b.closest("dialog").close(); });
load();
</script>
</body>
</html>`;
}
