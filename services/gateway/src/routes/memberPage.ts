import { agencyPage } from "./agencyPage.js";
import { columnWidths } from "./pageStyles.js";

/**
 * The page of an agency that makes people members and then gets their changes from the
 * NPR (NIB and NHIP): find a person by UIN, see their NID photo, make them a member;
 * below, the members, and the updates waiting to be pushed and already received.
 */
export function memberPage(page: {
  title: string;
  agency: "NIB" | "NHIP";
  apiBase: string;
  /** What the button that makes someone a member says, and its past tense. */
  join: { label: string; done: string };
  /** Page script that defines memberStatus(m), and loadExtra(state) when there is extraBody. */
  script: string;
  /** Shown above the updates. */
  extraBody?: string;
  styles?: string;
}): string {
  return agencyPage({
    title: page.title,
    flow: "Person found in the National Population Registry → photo from their NID card → member → changes pushed from the NPR",
    apiBase: page.apiBase,
    layout: "stacked",
    styles: `${columnWidths("members", [21, 26, 31])}
${columnWidths("waiting", [33])}
${columnWidths("received", [19, 29])}
.find { display: grid; grid-template-columns: 1fr 78px 1.9fr 0.9fr; gap: 18px; align-items: start; min-height: 128px; }
.find form { grid-template-columns: minmax(0, 1fr); gap: 8px; }
.find h3, .updates h3 { margin: 0 0 8px; font-size: 13px; }
.updates .scroll h3 { margin: 14px 0 4px; }
.note { margin: 0 0 8px; font-size: 12px; color: #475569; }
fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
fieldset:disabled button, fieldset:disabled label { opacity: 0.45; }
dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 0; }
dt { font-size: 11px; color: #475569; }
dd { margin: 0; font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.address { grid-column: span 2; }
.frame { width: 78px; height: 98px; display: grid; place-items: center; text-align: center; overflow: hidden; border: 1px solid #cbd5e1; border-radius: 6px; background: #f1f5f9; color: #475569; font-size: 11px; }
.frame img { width: 100%; height: 100%; object-fit: cover; }
.pair { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); gap: 12px; min-height: 0; }
.updates form { grid-template-columns: 1.2fr 0.8fr 1.2fr auto; gap: 8px; margin-bottom: 6px; }
${page.styles ?? ""}
@media (max-width: 1099px) { .find, .pair { grid-template-columns: minmax(0, 1fr); } .pair { grid-auto-rows: 400px; } main.stacked { grid-template-rows: auto auto; } }`,
    body: `<div class="card">
  <div class="find">
    <section>
      <h3>1. Find the person</h3>
      <form id="find-form">
        <label>UIN<input name="uin" required autocomplete="off" placeholder="UIN-000000000000" /></label>
        <button>Find in the NPR</button>
      </form>
    </section>
    <div class="frame" id="photo"></div>
    <dl id="person"></dl>
    <fieldset id="join-step" disabled>
      <h3>2. ${page.join.label}</h3>
      <p class="note" id="join-note"></p>
      <form id="join-form">
        <label>Officer ID<input name="officerId" required /></label>
        <button>${page.join.label}</button>
      </form>
    </fieldset>
  </div>
</div>

<div class="pair">
  <div class="card">
    <h2>Members</h2>
    <div class="scroll"><table id="members"></table></div>
  </div>
  <div class="card updates">
    <h2>Updates from the NPR</h2>
    <form id="change-form">
      <label>Simulate a change for<select name="uin" required></select></label>
      <label>What changes<select name="field"><option value="ADDRESS">Address</option><option value="SURNAME">Surname</option></select></label>
      <label>New value<input name="value" required /></label>
      <button>Change in the NPR</button>
    </form>
    <p class="note">Deaths, permits and Islander Status change on their own screens, and wait here too.</p>
    <div class="scroll">
      ${page.extraBody ?? ""}
      <h3 style="margin-top:0">Waiting in the NPR</h3>
      <p class="note"><button id="push">Push to the ${page.agency}</button> <span id="waiting-note"></span></p>
      <table id="waiting"></table>
      <h3>Received by the ${page.agency}</h3>
      <p class="note" id="received-note">Nothing yet.</p>
      <table id="received"></table>
    </div>
  </div>
</div>`,
    script: `const BASIS = { ISLANDER: "TCI Islander", WORK: "Work permit", ENDORSEE: "Endorsee permit", HOME_OWNER: "Home Owner permit" };
const inWords = (value) => value === null ? "blank" : BASIS[value] ?? value.replaceAll("_", " ").replace(/([0-9]{4})-([0-9]{2})-([0-9]{2})/g, "$3/$2/$1");
const changeLines = (changes) => lines(...changes.map((c) => c.field + ": " + (c.from === null ? "" : inWords(c.from) + " → ") + inWords(c.to)));
${page.script}
async function load() {
  try {
    const s = await api("state");
    table("members", ["Member", "Name", "Entitled by", "Status"], s.members.map((m) => [
      lines(m.member_no, m.uin), lines(m.full_name, "Born " + formatDate(m.date_of_birth)),
      lines(BASIS[m.residency_basis], m.citizenship, m.address), memberStatus(m),
    ]));
    const select = $("change-form").uin, chosen = select.value;
    select.replaceChildren(...s.members.map((m) => new Option(m.full_name + " (" + m.uin + ")", m.uin)));
    if (s.members.some((m) => m.uin === chosen)) select.value = chosen;
    $("change-form").querySelector("button").disabled = !s.members.length;

    $("push").disabled = !s.waiting.length;
    $("waiting-note").textContent = s.waiting.length ? "Then the ${page.agency} has the same details as the NPR." : "Nothing is waiting: the ${page.agency} has the same details as the NPR.";
    $("waiting").hidden = !s.waiting.length;
    table("waiting", ["Person", "What changed"], s.waiting.map((u) => [lines(u.fullName, u.uin), changeLines(u.changes)]));
    $("received-note").hidden = s.received.length > 0;
    $("received").hidden = !s.received.length;
    table("received", ["When", "Person", "What changed"], s.received.map((u) => [
      new Date(u.receivedAt).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short", timeZone: "America/Grand_Turk" }),
      lines(u.fullName, u.uin), changeLines(u.changes),
    ]));
    window.loadExtra?.(s);
  } catch (e) { banner("Could not load: " + e.message, true); }
}

let person = null;
function showPerson(found) {
  person = found;
  const img = document.createElement("img");
  if (found?.card?.hasPhoto) {
    img.alt = "Photo on the person's NID card";
    img.onerror = () => $("photo").replaceChildren("No photo");
    img.src = API + "cards/" + encodeURIComponent(found.card.cardNo) + "/photo";
  }
  $("photo").replaceChildren(found?.card?.hasPhoto ? img : found ? "No photo" : "Photo");
  $("person").replaceChildren(...(found ? [
    ["First name", found.firstName], ["Surname", found.surname], ["Date of birth", formatDate(found.dateOfBirth)],
    ["Sex", found.sex], ["Citizenship", found.citizenship], ["Entitled by", BASIS[found.residencyBasis]],
    ["NID card", found.card && found.card.cardNo], ["Address", found.address],
  ] : []).map(([name, value]) => {
    const group = document.createElement("div");
    if (name === "Address") group.className = "address";
    const dt = document.createElement("dt"); dt.textContent = name;
    const dd = document.createElement("dd"); dd.textContent = value || "-";
    group.append(dt, dd);
    return group;
  }));
  $("join-form").reset();
  $("join-step").disabled = !found || Boolean(found.memberNo) || !found.card;
  $("join-note").textContent = !found ? "Find the person first."
    : found.memberNo ? "Already member " + found.memberNo + "."
    : !found.card ? "No valid NID card. The RISD must issue one first."
    : "Check that the photo and details match the person.";
}
const findForm = $("find-form");
findForm.uin.oninput = () => { if (person) showPerson(null); };
findForm.onsubmit = async (ev) => {
  ev.preventDefault();
  const typed = findForm.uin.value.trim().toUpperCase();
  const uin = /^[0-9]+$/.test(typed) ? "UIN-" + typed : typed;
  findForm.uin.value = uin;
  showPerson(null);
  try {
    const found = await api("lookup", { uin });
    // Ignore an answer for a UIN that has been changed since.
    if (findForm.uin.value !== uin) return;
    showPerson(found);
    $("banner").hidden = true;
  } catch (e) { banner(e.message, true); }
};
$("join-form").onsubmit = (ev) => {
  ev.preventDefault();
  act(async () => {
    const out = await api("members", { ...values(ev.target), uin: person.uin });
    findForm.reset();
    showPerson(null);
    return "${page.join.done} " + out.uin + " as " + out.memberNo;
  });
};
$("change-form").onsubmit = (ev) => {
  ev.preventDefault();
  act(async () => {
    const change = values(ev.target);
    await api("/api/v1/npr/simulate-change", change);
    ev.target.value.value = "";
    return "Changed in the NPR. Push the change to the ${page.agency} when you are ready.";
  });
};
$("push").onclick = () => act(async () => {
  await api("refresh", {});
  return "The ${page.agency} has received the changes from the NPR";
});
showPerson(null);`,
  });
}
