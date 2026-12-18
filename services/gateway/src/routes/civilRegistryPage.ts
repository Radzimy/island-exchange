import { agencyPage } from "./agencyPage.js";
import { columnWidths } from "./pageStyles.js";

export const civilRegistryPage = agencyPage({
  title: "Registrar General — Civil Registry",
  flow: "Marriage, divorce and adoption → certificates → National Population Registry",
  apiBase: "/api/v1/civil-registry/",
  layout: "quarters",
  styles: `${columnWidths("marriages", [22, 30, 28])}
${columnWidths("divorces", [26, 30, 22])}
${columnWidths("adoptions", [25, 23, 30])}
${columnWidths("accounts", [42, 34])}
${columnWidths("certificates", [34, 24, 20])}
${columnWidths("emails", [30])}
.top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.top h2 { margin: 0; }
.scroll h3 { margin: 14px 0 4px; font-size: 13px; }
.scroll h3:first-child { margin-top: 0; }
#alerts { padding: 8px 12px; border-radius: 8px; background: #fef3c7; color: #78350f; font-size: 13px; font-weight: 600; }
fieldset { display: contents; }
dialog h3 { margin: 6px 0 0; font-size: 13px; }
dialog ul { margin: 0; padding-left: 18px; font-size: 13px; }
#decide-details { margin: 0; white-space: pre-line; font-size: 13px; }`,
  notice: `<div id="alerts" role="status" hidden></div>`,
  body: `<div class="card"><h2>Marriages</h2><div class="scroll"><table id="marriages"></table></div></div>
<div class="card">
  <div class="top"><h2>Divorce Registration</h2><button id="new-divorce">Capture a decree</button></div>
  <div class="scroll"><table id="divorces"></table></div>
</div>
<div class="card">
  <div class="top"><h2>Adoption Register</h2><button id="new-adoption">Register an adoption</button></div>
  <div class="scroll"><table id="adoptions"></table></div>
</div>
<div class="card">
  <h2>Portal accounts, certificates and emails</h2>
  <div class="scroll">
    <h3>Marriage officer and registrar accounts</h3><table id="accounts"></table>
    <h3>Certificates</h3><table id="certificates"></table>
    <h3>Emails (simulated, nothing is sent)</h3><table id="emails"></table>
  </div>
</div>`,
  dialogs: `<dialog id="decide-dialog">
  <h2 id="decide-title"></h2>
  <form id="decide-form">
    <p id="decide-details" class="full"></p>
    <ul id="decide-problems" class="warn full" hidden></ul>
    <label id="decide-officer">Officer ID<input name="officerId" required /></label>
    <label id="decide-reason">Reason<input name="reason" /></label>
    <label id="decide-email">Email for once-off codes<input name="email" type="email" /></label>
    <p id="decide-error" class="warn full" hidden></p>
    <div class="full" id="decide-buttons"></div>
  </form>
</dialog>

<dialog id="divorce-dialog">
  <h2>Capture a divorce decree</h2>
  <form id="divorce-form">
    <label>Decree number<input name="decreeNo" required /></label>
    <label>Court<input name="court" required /></label>
    <label>Date of decree<input name="decreeDate" data-date required /></label>
    <label>The marriage took place<select id="married-where"><option value="TCI">in the TCI</option><option value="ABROAD">abroad</option></select></label>
    <fieldset id="married-here"><label>Marriage certificate no.<input name="marriageCertificateNo" required /></label></fieldset>
    <fieldset id="married-abroad" hidden disabled>
      <label>Place of marriage<input name="marriagePlace" required /></label>
      <label>First party's UIN<input name="partyOneUin" required /></label>
      <label>Second party's UIN<input name="partyTwoUin" /></label>
      <label>Or their name, if no UIN<input name="partyTwoName" /></label>
    </fieldset>
    <label>Officer ID<input name="officerId" required /></label>
    <p class="full warn" id="divorce-error" hidden></p>
    <div class="full"><button>Capture</button><button type="button" class="secondary" data-close>Cancel</button></div>
  </form>
</dialog>

<dialog id="adoption-dialog">
  <h2>Register an adoption</h2>
  <form id="adoption-form">
    <label>Decree number<input name="decreeNo" required /></label>
    <label>Court<input name="court" required /></label>
    <label>Date of decree<input name="decreeDate" data-date required /></label>
    <h3 class="full">Child</h3>
    <label>Birth record<select id="born-where"><option value="TCI">In the TCI Civil Register</option><option value="ABROAD">None: born outside the TCI</option></select></label>
    <label>Date of birth<input name="dateOfBirth" data-date required /></label>
    <fieldset id="born-here"><label>UIN<input name="uin" required /></label></fieldset>
    <fieldset id="born-abroad" hidden disabled>
      <label>Full name before adoption<input name="previousName" required /></label>
      <label>Sex<select name="sex"><option>F</option><option>M</option><option>U</option></select></label>
      <label>Place and country of birth<input name="placeOfBirth" required /></label>
      <label>Citizenship<input name="citizenship" /></label>
      <label>ABIS search reference<input name="abisSearchRef" placeholder="Required from age 12" /></label>
      <label>Existing UIN (if matched)<input name="matchedUin" /></label>
    </fieldset>
    <h3 class="full">Name after adoption</h3>
    <label>First name<input name="firstName" required /></label>
    <label>Middle name<input name="middleName" /></label>
    <label>Surname<input name="surname" required /></label>
    <h3 class="full">Parents after adoption (include a birth parent who stays a parent)</h3>
    <label>First parent's UIN<input name="parentOneUin" required /></label>
    <label>NID card or passport checked<input name="parentOneDoc" required /></label>
    <label>This person is<select name="parentOneRole"><option value="ADOPTING">adopting the child</option><option value="STAYING">a birth parent who stays</option></select></label>
    <label>Second parent's UIN<input name="parentTwoUin" /></label>
    <label>NID card or passport checked<input name="parentTwoDoc" /></label>
    <label>This person is<select name="parentTwoRole"><option value="ADOPTING">adopting the child</option><option value="STAYING">a birth parent who stays</option></select></label>
    <label>Email for once-off codes<input name="email" type="email" placeholder="Blank if handed over on paper" /></label>
    <label>Officer ID<input name="officerId" required /></label>
    <div id="adoption-candidates" class="full" hidden></div>
    <p class="full warn" id="adoption-error" hidden></p>
    <div class="full"><button>Register</button><button type="button" class="secondary" data-close>Cancel</button></div>
  </form>
</dialog>`,
  script: `const enc = encodeURIComponent;
const showError = (id, message) => { $(id).textContent = message || ""; $(id).hidden = !message; };
const STAGES = { SUBMITTED: "Licence requested", REJECTED: "Licence refused", LICENSED: "Licence issued", SOLEMNIZED: "Marriage record received", REGISTERED: "Registered" };
const KINDS = { MARRIAGE: "Marriage", DIVORCE: "Divorce", NO_IMPEDIMENT: "No impediment", ADOPTION: "Adoption", REVISED_BIRTH: "Revised birth" };
const viewCertificate = (no) => window.open(API + "certificates/" + enc(no), "_blank", "noopener");

// One pop-up for every decision. Each choice is { label, secondary, needsReason, run(values) }.
function decide({ title, details, problems = [], reason, email, officer = true, choices }) {
  const form = $("decide-form");
  form.reset();
  $("decide-title").textContent = title;
  $("decide-details").textContent = details || "";
  $("decide-problems").replaceChildren(...problems.map((text) => { const li = document.createElement("li"); li.textContent = text; return li; }));
  $("decide-problems").hidden = problems.length === 0;
  $("decide-reason").hidden = !reason;
  $("decide-email").hidden = !email;
  form.email.required = email === "required";
  $("decide-officer").hidden = !officer;
  form.officerId.required = officer;
  showError("decide-error");
  const buttons = choices.map((choice) => {
    const b = button(choice.label, null, choice.secondary);
    b.disabled = !!choice.disabled;
    b.onclick = () => { form.reason.required = !!choice.needsReason; form.onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const message = await choice.run(values(form));
        $("decide-dialog").close();
        banner(message);
        await load();
      } catch (e) { showError("decide-error", e.message); }
    }; };
    return b;
  });
  const cancel = button("Cancel", () => $("decide-dialog").close(), true);
  cancel.type = "button";
  $("decide-buttons").replaceChildren(...buttons, cancel);
  $("decide-dialog").showModal();
}

const describeParty = (p) => p.name + ", born " + p.dateOfBirth + (p.uin ? ", " + p.uin : ", " + p.nationality + ", no UIN") + ". " +
  (p.identityMethod === "DIGITAL_ID" ? "Digital ID, card " + p.identityDocumentNo : "Document " + p.identityDocumentNo + " checked by " + p.identityCheckedBy) +
  (p.freeToMarryDocNo ? ". Free to marry: " + p.freeToMarryDocNo : "");

async function reviewLicence(m) {
  try {
    const { problems, warnings } = await api("marriage-applications/" + enc(m.application_no) + "/review");
    decide({
      title: "Licence request " + m.application_no,
      details: m.parties.map(describeParty).join("\\n"),
      problems: [...problems, ...warnings.map((w) => "Check: " + w)],
      reason: true,
      choices: [
        { label: "Issue licence", disabled: problems.length > 0, run: async (v) => "Issued licence " + (await api("marriage-applications/" + enc(m.application_no) + "/issue-licence", v)).licenceNo },
        { label: "Refuse", secondary: true, needsReason: true, run: async (v) => { await api("marriage-applications/" + enc(m.application_no) + "/reject", v); return "Refused " + m.application_no; } },
      ],
    });
  } catch (e) { banner(e.message, true); }
}
function checkRecord(m) {
  decide({
    title: "Marriage record " + m.application_no,
    details: [...m.parties.map(describeParty), "Married on " + m.marriage_date + " at " + m.marriage_place,
      "Solemnized by " + m.officer_name + " (" + m.officer_authorisation_no + ")", "Witnesses: " + m.witness_one + ", " + m.witness_two,
      "Licence " + m.licence_no + ", " + m.licence_issued_on + " to " + m.licence_valid_until].join("\\n"),
    reason: true,
    choices: [
      { label: "Register marriage", run: async (v) => "Registered. Certificate " + (await api("marriage-applications/" + enc(m.application_no) + "/register", v)).certificateNo + ", once-off code sent to " + m.contact_email },
      { label: "Return to marriage officer", secondary: true, needsReason: true, run: async (v) => { await api("marriage-applications/" + enc(m.application_no) + "/return", v); return "Returned " + m.application_no; } },
    ],
  });
}
function confirmDivorce(d) {
  decide({
    title: "Confirm divorce " + d.divorce_reg_no,
    details: d.party_one_name + " and " + d.party_two_name + "\\nDecree " + d.decree_no + " of " + d.decree_date + ", " + d.court + "\\nCaptured by " + d.captured_by + ". Someone else has to confirm it.",
    email: true,
    choices: [
      { label: "Confirm registration", run: async (v) => { const out = await api("divorces/" + enc(d.divorce_reg_no) + "/confirm", v); return "Registered. Certificate " + out.certificateNo + (out.noImpediment.length ? "; no impediment: " + out.noImpediment.map((c) => c.name + " " + c.certificateNo).join(", ") : ""); } },
      { label: "Cancel this entry", secondary: true, run: async (v) => { await api("divorces/" + enc(d.divorce_reg_no) + "/cancel", v); return "Cancelled " + d.divorce_reg_no; } },
    ],
  });
}
function decideAccount(a) {
  decide({
    title: "Account of " + a.fullName,
    details: a.accountType.replace("_", " ").toLowerCase() + ", authorisation " + a.authorisationNo + ", " + a.email,
    choices: [
      { label: "Approve", run: async (v) => { await api("accounts/" + a.id + "/approve", v); return "Approved " + a.fullName; } },
      { label: "Reject", secondary: true, run: async (v) => { await api("accounts/" + a.id + "/reject", v); return "Rejected " + a.fullName; } },
    ],
  });
}
function sendCode(c) {
  decide({
    title: "Send a once-off code for " + c.certificate_no,
    details: "An earlier unused code stops working.",
    officer: false, email: "required",
    choices: [{ label: "Send code", run: async (v) => "Code sent to " + (await api("certificates/" + enc(c.certificate_no) + "/send-code", { email: v.email })).email }],
  });
}

async function load() {
  try {
    const s = await api("state");
    const count = (list, test) => list.filter(test).length;
    const plural = (n, one, many) => n ? n + " " + (n === 1 ? one : many) : "";
    const waiting = [
      plural(count(s.marriages, (m) => m.status === "SUBMITTED"), "marriage licence request", "marriage licence requests"),
      plural(count(s.marriages, (m) => m.status === "SOLEMNIZED"), "marriage to register", "marriages to register"),
      plural(count(s.divorces, (d) => d.status === "CAPTURED"), "divorce to confirm", "divorces to confirm"),
      plural(count(s.accounts, (a) => a.status === "PENDING"), "account to approve", "accounts to approve"),
    ].filter(Boolean);
    $("alerts").textContent = "Action needed: " + waiting.join(", ");
    $("alerts").hidden = waiting.length === 0;

    table("marriages", ["Application", "Couple", "Stage", ""], s.marriages.map((m) => [
      lines(m.application_no, m.licence_no), lines(...m.parties.map((p) => p.name)),
      lines(m.marriage_status === "DIVORCED" ? "Divorced" : m.marriage_status === "ENDED_BY_DEATH" ? "Ended by death" : STAGES[m.status], m.certificate_no || (m.marriage_date && m.status === "SOLEMNIZED" && "Married " + m.marriage_date) || m.decision_reason),
      m.status === "SUBMITTED" ? [button("Review", () => reviewLicence(m))]
        : m.status === "SOLEMNIZED" ? [button("Check and register", () => checkRecord(m))]
        : m.certificate_no ? [button("Certificate", () => viewCertificate(m.certificate_no), true)] : [],
    ]));
    table("divorces", ["Registration, decree", "Couple", "Decree date", ""], s.divorces.map((d) => [
      lines(d.divorce_reg_no, d.decree_no), lines(d.party_one_name, d.party_two_name), lines(d.decree_date, d.status),
      d.status === "CAPTURED" ? [button("Confirm", () => confirmDivorce(d))]
        : d.certificate_no ? [button("Certificate", () => viewCertificate(d.certificate_no), true)] : [],
    ]));
    table("adoptions", ["Registration, decree", "Child", "Parents", ""], s.adoptions.map((a) => [
      lines(a.adoption_reg_no, a.decree_no), lines(a.name, a.child_uin), lines(...a.parents.map((p) => p.name)),
      [button("Adoption certificate", () => viewCertificate(a.certificate_no), true), button("Birth certificate", () => viewCertificate(a.revised_birth_cert_no), true)],
    ]));
    table("certificates", ["Certificate", "Kind", "Issued", ""], s.certificates.map((c) => [
      c.certificate_no, KINDS[c.kind], new Date(c.issued_at).toLocaleDateString("en-CA", { timeZone: "America/Grand_Turk" }), [button("View", () => viewCertificate(c.certificate_no), true), button("Send code", () => sendCode(c), true)],
    ]));
    table("accounts", ["Name, email", "Role, authorisation", "Status"], s.accounts.map((a) => [
      lines(a.fullName, a.email), lines(a.accountType, a.authorisationNo), a.status === "PENDING" ? [button("Decide", () => decideAccount(a))] : a.status,
    ]));
    table("emails", ["To", "Message"], s.emails.map((e) => [e.to_email, lines(e.subject, e.body)]));
  } catch (e) { banner("Could not load: " + e.message, true); }
}

// Shows one of two groups of fields, and leaves the other out of the form.
function choose(select, here, abroad) {
  const show = () => {
    const isHere = $(select).value === "TCI";
    $(here).hidden = $(here).disabled = !isHere;
    $(abroad).hidden = $(abroad).disabled = isHere;
  };
  $(select).onchange = show;
  return show;
}
const showMarriagePlace = choose("married-where", "married-here", "married-abroad");
const showBirthPlace = choose("born-where", "born-here", "born-abroad");

$("new-divorce").onclick = () => { $("divorce-form").reset(); showMarriagePlace(); showError("divorce-error"); $("divorce-dialog").showModal(); };
$("divorce-form").onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    const out = await api("divorces", values(ev.target));
    $("divorce-dialog").close();
    banner("Captured " + out.divorceRegNo + " for " + out.parties.join(" and ") + ". The Registrar General has to confirm it");
    await load();
  } catch (e) { showError("divorce-error", e.message); }
};

$("new-adoption").onclick = () => {
  $("adoption-form").reset(); showBirthPlace(); showError("adoption-error");
  $("adoption-candidates").replaceChildren(); $("adoption-candidates").hidden = true;
  $("adoption-dialog").showModal();
};
$("adoption-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const v = values(ev.target);
  const notDuplicateOf = new FormData(ev.target).getAll("cleared");
  const bornInTci = $("born-where").value === "TCI";
  const { decreeNo, court, decreeDate, officerId, email, firstName, middleName, surname } = v;
  const parents = [{ uin: v.parentOneUin, identityDocumentNo: v.parentOneDoc, adopting: v.parentOneRole === "ADOPTING" }];
  if (v.parentTwoUin || v.parentTwoDoc) parents.push({ uin: v.parentTwoUin || "", identityDocumentNo: v.parentTwoDoc || "", adopting: v.parentTwoRole === "ADOPTING" });
  const child = bornInTci ? { bornInTci, uin: v.uin, dateOfBirth: v.dateOfBirth } : {
    bornInTci, previousName: v.previousName, dateOfBirth: v.dateOfBirth, sex: v.sex, placeOfBirth: v.placeOfBirth,
    citizenship: v.citizenship, abisSearchRef: v.abisSearchRef, matchedUin: v.matchedUin, notDuplicateOf,
  };
  try {
    const out = await api("adoptions", { decreeNo, court, decreeDate, officerId, email, firstName, middleName, surname, parents, child });
    $("adoption-dialog").close();
    banner("Registered " + out.adoptionRegNo + " for " + out.uin + ". Adoption certificate " + out.certificateNo + ", birth certificate " + out.birthCertificateNo
      + (out.islanderCardNo ? ". Islander Status card " + out.islanderCardNo : ". Not an Islander"));
    await load();
  } catch (e) {
    showError("adoption-error", e.candidates
      ? "This child may already be registered. Enter the existing UIN above, or tick each one you have confirmed is a different person."
      : e.message);
    if (e.candidates) showCandidates(e.candidates, "adoption-candidates");
  }
};`,
});
