import { dateFieldsScript } from "./dateFields.js";

// Shared by the agency pages (Immigration, Islander Status, NID, NIB): layout, helpers, and
// approving or rejecting an application, including possible-duplicate review.
// Values from the database are only ever inserted with textContent.

/**
 * The page's script runs after the helpers, must define load(), and can use
 * api(path, body), act(fn), table(), button(), openApprove() and reject().
 */
export function agencyPage(page: {
  title: string;
  flow: string;
  apiBase: string;
  body: string;
  script: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${page.title} — Island Exchange</title>
<style>
body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; background: #f8fafc; color: #0f172a; }
h1 { margin: 0 0 4px; font-size: 22px; }
.sub { color: #64748b; margin-bottom: 18px; font-size: 13px; }
.card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin-bottom: 16px; overflow-x: auto; }
.card h2 { margin: 0 0 12px; font-size: 16px; }
form, dialog form { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; align-items: end; }
label { display: grid; gap: 3px; font-size: 12px; color: #475569; }
input, select { font: inherit; font-size: 13px; padding: 6px; border: 1px solid #cbd5e1; border-radius: 6px; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #f1f5f9; }
button { background: #0f172a; color: #fff; border: 0; border-radius: 6px; padding: 7px 10px; cursor: pointer; font-size: 12px; margin-right: 4px; }
button.secondary { background: #475569; }
#banner { margin-bottom: 14px; padding: 10px 14px; border-radius: 8px; background: #e0f2fe; color: #0369a1; font-size: 13px; }
#banner.error { background: #fee2e2; color: #991b1b; }
dialog { border: 1px solid #cbd5e1; border-radius: 10px; padding: 20px; width: min(680px, 90vw); }
dialog h2 { margin: 0 0 12px; font-size: 16px; }
.full { grid-column: 1 / -1; }
.warn { color: #991b1b; font-size: 13px; }
[hidden] { display: none !important; }
nav a { margin-right: 12px; font-size: 13px; }
</style>
</head>
<body>
<nav><a href="/step2">Step 2</a><a href="/immigration">Immigration</a><a href="/islander-status">Islander Status</a><a href="/nid">NID</a><a href="/nib">NIB</a></nav>
<h1>${page.title}</h1>
<div class="sub">${page.flow}</div>
<div id="banner" role="status" hidden></div>

${page.body}

<dialog id="approve-dialog">
  <h2 id="approve-title"></h2>
  <form id="approve-form">
    <label>Officer ID<input name="officerId" required /></label>
    <label class="new-only">ABIS search reference<input name="abisSearchRef" placeholder="Required from age 12" /></label>
    <label class="new-only">Existing UIN (if matched)<input name="matchedUin" /></label>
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
  const res = await fetch(API + path, body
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

function table(id, headings, rows) {
  const row = (tag, cells) => {
    const tr = document.createElement("tr");
    for (const cell of cells) {
      const el = document.createElement(tag);
      if (Array.isArray(cell)) el.append(...cell); else el.textContent = cell ?? "-";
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
  $("candidates").hidden = true; $("approve-error").hidden = true;
  $("approve-dialog").showModal();
}
function showCandidates(list) {
  const items = list.map((c) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox"; box.name = "cleared"; box.value = c.uin;
    const line = document.createElement("span");
    line.append(box, " " + c.uin + ", " + c.full_name + ", born " + c.date_of_birth + ", " + c.life_status + ": a different person");
    label.append(line);
    return label;
  });
  $("candidates").replaceChildren(...items);
  $("candidates").hidden = false;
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
