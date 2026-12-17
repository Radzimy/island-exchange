import { agencyPage } from "./agencyPage.js";
import { columnWidths } from "./pageStyles.js";

export const islanderStatusPage = agencyPage({
  title: "Citizenship and Naturalisation — Islander Status",
  flow: "Application → Islander Status card → National Population Registry",
  apiBase: "/api/v1/islander-status/",
  layout: "quarters",
  styles: [
    columnWidths("applications", [15, 15, 16.5, 12.5, 12.5, 16.5]),
    columnWidths("events", [17, 20, 5.5, 14, 14, 17]),
  ].join("\n"),
  body: `<div class="card">
  <h2>Apply by Grant: a permit holder and their family</h2>
  <div class="scroll"><form id="grant-form">
    <label class="wide">Work or Home Owner permit no.<input name="permitNo" required /></label>
    <button class="wide">Submit for the whole family</button>
  </form></div>
</div>

<div class="card">
  <h2>Apply by birth or descent</h2>
  <div class="scroll"><form id="new-form">
    <label class="wide">Qualifies by<select name="qualifyingRoute"><option value="BORN_IN_TCI">Born in the TCI to an Islander parent</option><option value="DESCENT">Born abroad, TCI-born ancestor</option></select></label>
    <label>First name<input name="firstName" required /></label>
    <label>Middle name<input name="middleName" /></label>
    <label>Surname<input name="surname" required /></label>
    <label>Sex<select name="sex"><option>F</option><option>M</option><option>U</option></select></label>
    <label>Date of birth<input name="dateOfBirth" data-date required /></label>
    <label>Address<input name="address" required /></label>
    <label>Mother's UIN (if known)<input name="motherUin" /></label>
    <label>Father's UIN (if known)<input name="fatherUin" /></label>
    <label><span id="relative-label"></span><input name="relativeName" required /></label>
    <label id="relation-field">Relation to applicant<select name="relativeRelation"><option value="PARENT">Parent</option><option value="GRANDPARENT">Grandparent</option><option value="GREAT_GRANDPARENT">Great-grandparent</option></select></label>
    <label><span id="certificate-label"></span><input name="birthCertificateNo" required /></label>
    <button>Submit application</button>
  </form></div>
</div>

<div class="card"><h2>Applications and cards</h2><div class="scroll"><table id="applications"></table></div></div>
<div class="card"><h2>Sent to the NPR</h2><div class="scroll"><table id="events"></table></div></div>

<dialog id="end-dialog">
  <h2 id="end-title"></h2>
  <form id="end-form">
    <label>What happened<select name="ending"><option value="REVOKED">Revoked by the department</option><option value="RENOUNCED">Given up by the holder</option></select></label>
    <label>Officer ID<input name="officerId" required /></label>
    <label>Reason<input name="reason" required /></label>
    <p id="end-family" class="warn full">Revoking the main applicant also revokes the family's status.</p>
    <p id="end-error" class="warn full" hidden></p>
    <div class="full"><button>End status</button><button type="button" class="secondary" data-close>Cancel</button></div>
  </form>
</dialog>`,
  script: `async function load() {
  try {
    const s = await api("state");
    table("applications", ["Application, route", "Name, birth date", "Through, birth certificate", "Status", "Card", "UIN", ""], s.applications.map((a) => [
      lines(a.application_no, a.qualifying_route), lines(nameOf(a), a.date_of_birth),
      lines(a.family_ref ? "Family " + a.family_ref : a.relative_name + " (" + a.relative_relation + ")", a.birth_certificate_no),
      a.status, lines(a.card_no, a.card_status), a.uin,
      [
        // A family is decided on the permit holder's row.
        ...(a.status === "SUBMITTED" && (!a.family_ref || a.family_ref === a.application_no)
          ? [button("Approve", () => openApprove(a)), button("Reject", () => reject(a), true)] : []),
        ...(a.card_status === "ACTIVE" ? [button("End status", () => openEnd(a), true)] : []),
      ],
    ]));
    table("events", ["UIN", "Name", "Sex", "Islander status", "Citizenship", "Address", "Effective"], s.nprEvents.map((e) => [
      e.uin, [e.payload.firstName, e.payload.middleName, e.payload.surname].filter(Boolean).join(" "), e.payload.sex, e.payload.islanderStatus, e.payload.citizenship, e.payload.address, e.effective_date,
    ]));
  } catch (e) { banner("Could not load: " + e.message, true); }
}

$("grant-form").onsubmit = (ev) => {
  ev.preventDefault();
  act(async () => {
    const out = await api("grants", values($("grant-form")));
    $("grant-form").reset();
    return "Submitted " + out.applicationNo + " for " + out.people + (out.people === 1 ? " person" : " people");
  });
};

let ending;
function showFamilyWarning() {
  $("end-family").hidden = ending.family_ref !== ending.application_no || $("end-form").ending.value !== "REVOKED";
}
$("end-form").ending.onchange = showFamilyWarning;
function openEnd(a) {
  ending = a;
  $("end-title").textContent = "End Islander Status " + a.card_no + " — " + nameOf(a);
  $("end-form").reset();
  $("end-error").hidden = true;
  showFamilyWarning();
  $("end-dialog").showModal();
}
$("end-form").onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    const out = await api("cards/" + encodeURIComponent(ending.card_no) + "/end", values(ev.target));
    $("end-dialog").close();
    banner("Ended " + [out.cardNo, ...out.familyCardsEnded].join(", "));
    await load();
  } catch (e) { $("end-error").textContent = e.message; $("end-error").hidden = false; }
};

const newForm = $("new-form");
function showRoute() {
  const born = newForm.qualifyingRoute.value === "BORN_IN_TCI";
  $("relative-label").textContent = born ? "Islander parent's name" : "TCI-born ancestor's name";
  $("certificate-label").textContent = born ? "Applicant's TCI birth certificate no." : "Ancestor's TCI birth certificate no.";
  $("relation-field").hidden = born;
  if (born) newForm.relativeRelation.value = "PARENT";
}
newForm.qualifyingRoute.onchange = showRoute;
showRoute();
newForm.onsubmit = (ev) => {
  ev.preventDefault();
  act(async () => {
    const out = await api("applications", values(newForm));
    newForm.reset();
    showRoute();
    return "Submitted " + out.applicationNo;
  });
};`,
});
