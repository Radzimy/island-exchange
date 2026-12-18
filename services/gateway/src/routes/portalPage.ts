import { MIN_PASSWORD_LENGTH } from "../services/portalAccounts.js";
import { dateFieldsScript } from "./dateFields.js";

// The public portal, for couples, marriage officers and registrars. No NID card reader is
// connected, so tapping the card is simulated by typing the numbers it would send.
// Values from the server are only ever inserted with textContent.

const party = (n: 1 | 2) => `<fieldset class="party" id="party-${n}">
  <legend>${n === 1 ? "First" : "Second"} person</legend>
  <label class="officer-only">Identity check<select name="method">
    <option value="DIGITAL_ID">NID card and digital ID</option>
    <option value="VISITOR">I checked their passport: visitor</option>
    <option value="RESIDENT">I checked their document: has a UIN</option>
  </select></label>
  <div class="fields" data-for="DIGITAL_ID">
    <label>NID card number<input name="cardNo" required autocomplete="off" placeholder="NID-2026-00001" /></label>
    <label>Digital ID<input name="digitalId" required autocomplete="off" placeholder="DID-…" /></label>
  </div>
  <div class="fields" data-for="VISITOR RESIDENT">
    <label>Passport or document number<input name="identityDocumentNo" required autocomplete="off" /></label>
    <label>Date of birth<input name="dateOfBirth" data-date required /></label>
  </div>
  <div class="fields" data-for="RESIDENT">
    <label>UIN<input name="uin" required autocomplete="off" /></label>
  </div>
  <div class="fields" data-for="VISITOR">
    <label>First name<input name="firstName" required /></label>
    <label>Middle name<input name="middleName" /></label>
    <label>Surname<input name="surname" required /></label>
    <label>Sex<select name="sex"><option>F</option><option>M</option><option>U</option></select></label>
    <label>Nationality<input name="nationality" required /></label>
    <label>Marital status<select name="maritalStatus"><option value="SINGLE">Single</option><option value="DIVORCED">Divorced</option><option value="WIDOWED">Widowed</option></select></label>
    <label>Proof they are free to marry (document no.)<input name="freeToMarryDocNo" required /></label>
  </div>
</fieldset>`;

export const portalPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Civil Registry Portal — Turks and Caicos Islands</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; background: #f8fafc; color: #0f172a; font-family: system-ui, -apple-system, sans-serif; font-size: 15px; line-height: 1.45; }
.top { background: #0f172a; color: #fff; }
.top div { max-width: 880px; margin: 0 auto; padding: 14px 20px; display: flex; flex-wrap: wrap; gap: 6px 16px; justify-content: space-between; align-items: center; }
h1 { margin: 0; font-size: 19px; }
main { max-width: 880px; margin: 0 auto; padding: 20px; display: grid; gap: 16px; }
section { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px 20px; }
h2 { margin: 0 0 4px; font-size: 17px; }
section > p { margin: 0 0 14px; color: #475569; }
.two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
form, .fields { display: grid; gap: 12px; }
.fields, .row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
label { display: grid; gap: 4px; align-content: start; font-size: 13px; color: #334155; }
input, select { width: 100%; min-width: 0; height: 38px; padding: 7px 10px; border: 1px solid #94a3b8; border-radius: 6px; background: #fff; color: inherit; font: inherit; font-size: 15px; }
button { justify-self: start; min-height: 38px; padding: 8px 16px; border: 0; border-radius: 6px; background: #0f172a; color: #fff; font: inherit; cursor: pointer; }
button.secondary { background: #475569; }
button:disabled { opacity: 0.5; }
:focus-visible { outline: 3px solid #38bdf8; outline-offset: 1px; }
.party { display: grid; gap: 12px; margin: 0; padding: 14px; border: 1px solid #cbd5e1; border-radius: 8px; min-width: 0; }
legend { padding: 0 6px; font-weight: 600; }
#message { padding: 10px 14px; border-radius: 8px; background: #e0f2fe; color: #075985; }
#message.error { background: #fee2e2; color: #991b1b; }
.item { display: flex; flex-wrap: wrap; gap: 8px 16px; justify-content: space-between; align-items: center; padding: 12px 0; border-top: 1px solid #e2e8f0; }
.item p { margin: 0; overflow-wrap: anywhere; }
.item .small { font-size: 13px; color: #475569; }
[hidden] { display: none !important; }
@media (max-width: 640px) { .two, .fields, .row { grid-template-columns: minmax(0, 1fr); } }
</style>
</head>
<body>
<header class="top"><div>
  <h1>Civil Registry Portal</h1>
  <span id="who" hidden><span id="who-name"></span> <button id="logout" class="secondary">Log out</button></span>
</div></header>
<main>
<div id="message" role="status" hidden></div>

<div class="two" id="signed-out" hidden>
  <section>
    <h2>Log in</h2>
    <p>Apply for a marriage licence or follow an application.</p>
    <form id="login-form">
      <label>Email<input name="email" type="email" required autocomplete="username" /></label>
      <label>Password<input name="password" type="password" required autocomplete="current-password" /></label>
      <button>Log in</button>
    </form>
  </section>
  <section>
    <h2>Create an account</h2>
    <p>For couples, marriage officers and registrars.</p>
    <form id="account-form">
      <label>I am<select name="accountType"><option value="COUPLE">Getting married</option><option value="MARRIAGE_OFFICER">A marriage officer</option><option value="REGISTRAR">A registrar</option></select></label>
      <label id="authorisation" hidden>Authorisation number<input name="authorisationNo" /></label>
      <label>Full name<input name="fullName" required autocomplete="name" /></label>
      <label>Email<input name="email" type="email" required autocomplete="username" /></label>
      <label>Password, at least ${MIN_PASSWORD_LENGTH} characters<input name="password" type="password" minlength="${MIN_PASSWORD_LENGTH}" required autocomplete="new-password" /></label>
      <button>Create account</button>
    </form>
  </section>
</div>

<section id="pending" hidden><h2>Waiting for approval</h2><p>The Registrar General's office checks the authorisation number before you can use this account.</p></section>

<section id="mine" hidden><h2>Your applications</h2><div id="applications"></div></section>

<section id="ceremony" hidden>
  <h2>Record a marriage</h2>
  <p>Check the couple's licence before the ceremony, then send the marriage record.</p>
  <form id="licence-form">
    <label>Licence number<input name="licenceNo" required autocomplete="off" placeholder="ML-2026-…" /></label>
    <button>Check licence</button>
  </form>
  <form id="ceremony-form" hidden>
    <p id="licence-found"></p>
    <div class="row">
      <label>Date of marriage<input name="marriageDate" data-date required /></label>
      <label>Place of marriage<input name="marriagePlace" required /></label>
      <label>First witness<input name="witnessOne" required /></label>
      <label>Second witness<input name="witnessTwo" required /></label>
    </div>
    <button>Send marriage record</button>
  </form>
</section>

<section id="apply" hidden>
  <h2>Apply for a marriage licence</h2>
  <p id="apply-help"></p>
  <form id="apply-form">
    ${party(1)}
    ${party(2)}
    <label>Couple's email, for the certificate code<input name="contactEmail" type="email" /></label>
    <button>Apply</button>
  </form>
</section>

<section>
  <h2>Download a certificate</h2>
  <p>Use the certificate number and once-off code from your email. The code works once, so save the file.</p>
  <form id="download-form">
    <div class="row">
      <label>Certificate number<input name="certificateNo" required autocomplete="off" /></label>
      <label>Once-off code<input name="code" required autocomplete="off" /></label>
    </div>
    <button>Download</button>
  </form>
</section>
</main>
<script>
const API = "/api/v1/portal/";
const $ = (id) => document.getElementById(id);
const STAGES = { SUBMITTED: "With the Registrar General's office", REJECTED: "Refused", LICENSED: "Licence issued", SOLEMNIZED: "Marriage record being checked", REGISTERED: "Marriage registered" };
let account = null;

function message(text, isError) {
  $("message").textContent = text;
  $("message").className = isError ? "error" : "";
  $("message").hidden = !text;
  if (text) $("message").scrollIntoView({ block: "nearest" });
}
async function request(path, body) {
  const res = await fetch(API + path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
  if (res.ok) return res;
  const data = await res.json();
  throw Object.assign(new Error(data.code === "FST_ERR_VALIDATION" ? data.message : data.error), { status: res.status });
}
const api = async (path, body) => (await request(path, body)).json();
${dateFieldsScript}
// Reads the enabled fields inside an element, leaving out blank ones.
function read(root) {
  const fields = [...root.querySelectorAll("input, select")].filter((f) => !f.matches(":disabled") && f.value.trim());
  return Object.fromEntries(fields.map((f) => [f.name, f.dataset.date === undefined ? f.value.trim() : isoDate(f)]));
}
function onSubmit(id, run) {
  $(id).onsubmit = async (ev) => {
    ev.preventDefault();
    const submit = ev.target.querySelector("button");
    submit.disabled = true;
    try { message(await run(ev.target)); } catch (e) {
      if (e.status === 401 && account) await load();
      message(e.message, true);
    }
    submit.disabled = false;
  };
}
async function save(res, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(await res.blob());
  link.download = name + ".html";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// Shows the fields for the chosen way of checking someone's identity.
function showMethod(root) {
  const method = root.querySelector("[name=method]").value;
  for (const group of root.querySelectorAll("[data-for]")) {
    group.hidden = !group.dataset.for.split(" ").includes(method);
    for (const field of group.querySelectorAll("input, select")) field.disabled = group.hidden;
  }
}
const partyForms = [$("party-1"), $("party-2")];
for (const root of partyForms) root.querySelector("[name=method]").onchange = () => showMethod(root);

function text(tag, value, className) {
  const el = document.createElement(tag);
  el.textContent = value;
  if (className) el.className = className;
  return el;
}
function showApplications(list) {
  $("applications").replaceChildren(...(list.length ? list.map((a) => {
    const row = text("div", "", "item");
    const about = document.createElement("div");
    about.append(text("p", a.parties.join(" and ")), text("p", [
      STAGES[a.status], a.applicationNo, a.licenceNo && "Licence " + a.licenceNo + ", valid until " + a.validUntil,
      a.certificateNo && "Certificate " + a.certificateNo + ": the code was emailed to the couple", a.reason && "Reason: " + a.reason,
    ].filter(Boolean).join(" · "), "small"));
    row.append(about);
    if (a.licenceNo) {
      const b = text("button", "Download licence", "secondary");
      b.onclick = async () => { try { await save(await request("licences/" + a.licenceNo + "/document"), a.licenceNo); } catch (e) { message(e.message, true); } };
      row.append(b);
    }
    return row;
  }) : [text("p", "Nothing yet.")]));
}

async function load() {
  let me = null;
  try { me = await api("me"); } catch (e) { if (e.status !== 401) message(e.message, true); }
  account = me && me.account;
  const active = !!account && account.status === "ACTIVE";
  const officer = active && account.accountType !== "COUPLE";
  $("signed-out").hidden = !!account;
  $("who").hidden = !account;
  $("pending").hidden = !account || active;
  $("mine").hidden = $("apply").hidden = !active;
  $("ceremony").hidden = !officer;
  if (!account) return;
  $("who-name").textContent = account.fullName;
  showApplications(me.applications);
  for (const el of document.querySelectorAll(".officer-only")) el.hidden = !officer;
  $("apply-form").contactEmail.required = officer;
  $("apply-form").contactEmail.value = officer ? "" : account.email;
  $("apply-help").textContent = officer
    ? "Tap each person's NID card, or check their document yourself if they have no digital ID."
    : "Each of you taps your NID card. Someone without a TCI digital ID needs a marriage officer or registrar to apply. The card reader is simulated: type in the two numbers.";
  for (const root of partyForms) { if (!officer) root.querySelector("[name=method]").value = "DIGITAL_ID"; showMethod(root); }
}

$("account-form").accountType.onchange = (ev) => {
  const officer = ev.target.value !== "COUPLE";
  $("authorisation").hidden = !officer;
  $("account-form").authorisationNo.required = officer;
};
onSubmit("account-form", async (form) => {
  const details = { ...read(form), password: form.password.value };
  await api("accounts", details);
  await api("login", { email: details.email, password: details.password });
  form.reset();
  $("authorisation").hidden = true;
  await load();
  return "Account created";
});
onSubmit("login-form", async (form) => {
  await api("login", { email: form.email.value, password: form.password.value });
  form.reset();
  await load();
  return "";
});
$("logout").onclick = async () => { await api("logout", {}); $("ceremony-form").hidden = true; message(""); await load(); };

onSubmit("apply-form", async (form) => {
  const parties = partyForms.map((root) => {
    const details = read(root);
    return { ...details, method: details.method === "DIGITAL_ID" ? "DIGITAL_ID" : "MANUAL" };
  });
  const out = await api("marriage-applications", { parties, contactEmail: form.contactEmail.value || null });
  form.reset();
  await load();
  return "Applied for " + out.parties.join(" and ") + ". Your application number is " + out.applicationNo;
});

let licenceNo = null;
onSubmit("licence-form", async (form) => {
  $("ceremony-form").hidden = true;
  const found = await api("licences/" + encodeURIComponent(form.licenceNo.value.trim()));
  if (found.status !== "LICENSED") throw new Error("This licence has already been used");
  licenceNo = found.licenceNo;
  $("licence-found").textContent = found.parties.join(" and ") + ". Licence valid until " + found.validUntil;
  $("ceremony-form").hidden = false;
  return "";
});
onSubmit("ceremony-form", async (form) => {
  await api("licences/" + encodeURIComponent(licenceNo) + "/marriage-record", read(form));
  form.reset(); form.hidden = true; $("licence-form").reset();
  await load();
  return "Marriage record sent to the Civil Registry";
});
onSubmit("download-form", async (form) => {
  const { certificateNo, code } = read(form);
  await save(await request("certificates/download", { certificateNo, code }), certificateNo);
  form.reset();
  return "Certificate downloaded";
});
load();
</script>
</body>
</html>`;
